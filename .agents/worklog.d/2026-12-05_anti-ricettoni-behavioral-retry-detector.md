# 2026-12-05 — Rilevatore Comportamentale Cicli Retry `anti-ricettoni`, Risoluzione Test Asincroni & Regola Anti-Calchi

## Contesto e Motivazione
L'analisi empirica su `255` sessioni umane locali (`507` turni con test, `200` turni con almeno un fallimento seguito da retry) ha mostrato che il solo conteggio dei retry genera troppi falsi positivi (piani multi-lotto ed errori di compilazione), mentre misurare le **finestre continue senza `PASS` con fallimenti non di compilazione e ritocchi sullo stesso dominio** isola al `97%` (`35/36` sopra `3` cicli consecutivi) i tentativi empirici ("ricettoni" / parameter hunting). Inoltre sono emersi due punti ciechi in `review-guard-engine.mjs`: i test in background (`task-<id>`) venivano marcati falsamente `PASS` su `status: "DONE"` e gli edit multi-blocco `args.Edits` venivano ignorati.

## Decisioni Architetturali
1. **Risoluzione Parallelismi, Task Asincroni e Multi-Blocco (`plugins/engineering-workflow/core/review-guard-engine.mjs`)**:
   - Introdotti `extractEditOperations` (`Target`/`Replacement`, `Edits[]`, `ReplacementChunks[]`) e `resolveTurnCommandOutcomes` con matching posizionale resiliente (`usedResultIndices`), guardia `awaiting_task_wakeup` ed export di `buildDeliveryGateReasonIt` e `resolvedCommandRuns`.
   - Priorità all'header autorevole `Command exited with code (-?\d+)` rispetto allo stdout e filtro stretto dei marcatori terminali `task-<id>` (ignorando notifiche `still running` o timer intermedi).
2. **Motore Comportamentale `analyzeTranscriptRetryLoops` & Hardening `anti-ricettoni` (`plugins/engineering-sobriety/core/anti-ricettoni-engine.mjs`)**:
   - Finestre continue senza `PASS` con errori `compile_or_build` trasparenti, filtro per layer (`strict_first_principles` / `general_code`, escludendo `exempt` e `boundary_io_and_config`), delta numerici (float, soglie intere e notazione scientifica `1e-5`), conteggio netto gate non esenti, allentamenti di asserzioni preesistenti (`windowCycles >= 2`), digest JSON comment-stripped `retryDigestJson` (`<= 600` char) e `behavioralHash8`.
   - Corretti `unwrapArgString` su stringhe JSON troncate, `verifyAntiRicettoniTranscriptAudit` fail-closed (`verdict || null`), ancoraggio al turno attivo (`lastUserStepIdx`), filtro `requiredMode: 'POST-EDIT'` e attesa di subagent multipli in volo (`spawnedIds.size > 0`).
3. **Integrazione `Stop` & CLI (`delivery-gate-hook.mjs`, `anti-ricettoni-diff.mjs`) + Regola Generica Anti-Calchi (`AGENTS.md`, `anti-ricettoni.md`)**:
   - Eliminata la doppia scansione del transcript su `Stop`, esteso Stage 2 ai loop comportamentali anche con `scopedDiff` pulito/vuoto, integrata `buildDeliveryGateReasonIt` nel merge Stage 1 e aggiunto `--transcript <path>` in `anti-ricettoni-diff.mjs`.
   - Inserita in `engineering-sobriety/rules/AGENTS.md` (`5.020 B <= 6.000 B`) la regola `No Literal English Calques` (sostituiti anche `Drawers`/`cassetti` con `Collapsible Sections`/`sezioni espandibili`).

## Impatto e Conseguenze
- Commit applicativo principale su `main`: `9b31d01` (`8` file modificati, nessuna regressione).
- Verifiche eseguite: `node scripts/validate.mjs --all` (`17/17` plugin validi, `0` errori), `node scripts/run-all-tests.mjs` (`174/174` test superati su `21` suite), `diff-triage.mjs` (`PASS`) e `session-miner.mjs --verify-and-sync` (`ok: true`).
