# 2026-12-05 — Sistema Globale Anti-Ricettoni (`engineering-sobriety` v1.1.0) & Pipeline `Stop` a 2 Stadi Multi-Linguaggio (`engineering-workflow`)

## Contesto e Motivazione
Nelle sessioni di sviluppo su motori fisici e algoritmici (41% degli ADR in `ParagliderSim`), le sole blacklist di nomi variabili venivano aggirate dal modello spostando le euristiche nella forma algebrica (prodotti di finestre su più righe, funzioni di Hill/Hermite, costanti frazionarie) o allargando le tolleranze dei test C#/Python. In parallelo, `delivery-gate-hook.mjs` su `Stop` non raccoglieva il `git diff` su disco e `review-guard-engine.mjs` ignorava `.cs`, xUnit `Assert.*` e `dotnet test`.

## Scelte Architetturali (Versione Snella Post-Audit a 2 Cicli)
1. **Eliminazione della Burocrazia `PreToolUse`**: scartato il blocco sincrono preventivo con ticket di sessione a favore di un promemoria `PreInvocation` senza stato (`sobriety-pre-hook.mjs`, `< 3 ms`, attivo solo ad inizio turno sui prompt fisici/algoritmici e `0 B` altrove).
2. **Motore Algebrico `L3` (`anti-ricettoni-engine.mjs`) e Subagent Cieco (`agents/anti-ricettoni.md`)**:
   - Analisi di 7 famiglie strutturali sul diff sanitizzato da stringhe/commenti (`BOUNDED_GATE`, `SUBTRACTION_PRINCIPLE_VIOLATION`, `CROSS_LANG_TEST_TOLERANCE_CREEP`, `OBFUSCATED_MAGIC_SCALES`, `HIDDEN_STATE_AND_ACAUSAL_LOOKAHEAD`, `CAUSAL_SKIP_AND_SHADOW_MODEL`, `JARGON_CAMOUFLAGE_ALERT`) con 4 esenzioni matematiche intrinseche e parser `parseJsoncSafe` immune alla corruzione dei glob `/**/`.
   - Doppio regime di innesco: `algebraicMutationLines >= 1` sui moduli `strict_first_principles` e `smellCount >= 1` sul codice generale (`0` token quando pulito), con verifica anti-spoofing a 3 passi (`sender=<spawnedUuid>`) sulla Riga 1 `ANTI_RICETTONI_VERDICT: PASS | BLOCK`.
3. **Pipeline `Stop` a 2 Stadi, Diff `< 80 ms` e Agent Pruning**:
   - `collectScopedTurnGitDiff` in `diff-triage.mjs` (`git status -z`, tetto `128 KB / 512 KB`, filtro file toccati nel turno) evita timeout > `5s` su repo 3D e falsi positivi su file sporchi di vecchie sessioni.
   - `delivery-gate-hook.mjs` separa `STAGE_1_VERIFY` (test/UI/integrità asserzioni) da `STAGE_2_ANTI_RICETTONI` con caricamento dinamico condizionato a `config.json` e guardia `isSessionPredatingAgentInstall`.
   - `sync-to-global.mjs` traccia `managedAgentFiles` e rimuove da `~/.gemini/agents/` gli agenti disabilitati o rimossi.

## Verifica
- `node scripts/validate.mjs --all`: `17/17` plugin validi, `0` errori, regole inline `35.7 KB / 48.0 KB`.
- `node scripts/run-all-tests.mjs`: `167/167` test superati su `21` suite (`0` falliti).
