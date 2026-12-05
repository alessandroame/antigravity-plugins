# [2026-12-05] ADR: Separazione Author != Auditor (L2a/L2b/L2c/L3) nei Plugin di Audit e Delivery Gate

## Contesto & Motivazione
Un benchmark cieco `/ab-bench` su prompt *"scrivi una calcolatrice in html"* ha mostrato un divario netto tra auto-audit (`2/5` su usabilità, robustezza ed estetica) e revisione indipendente eseguita da un secondo agente (`5/5`). Il censimento delle `12` procedure di audit nei plugin attivi ha confermato che `review-diff`, `tone-audit`, `laws-of-ux-audit`, `skill-audit`, `review-notes` e `market-moat-audit` non imponevano meccanicamente la separazione `Author != Auditor`.

## Decisioni Architetturali
1. **Lotto 1 (`L2b`/`L2c`) — Skill e Agenti di Audit**: aggiunti gate espliciti di delega a subagent `research` fresco (con `Model: "inherit"`, divieto di riuso via `send_message` e contratto su riga 1 `BLIND_AUDIT_VERDICT: APPROVATO | RICHIEDE_FIX | SCOPE: ...`) in `laws-of-ux-audit`, `ux-telemetry-and-decision-charts`, `telemetry-chart-critic.md`, `tone-audit`, `skill-audit`, `skill-collision-check`, `review-notes` e nella skill globale standalone `market-moat-audit`.
2. **Lotto 2 (`L2a`/`L2b`) — Governance Flusso di Revisione**: aggiornati `review-diff/SKILL.md`, `shift-left-governance/SKILL.md`, `engineering-workflow/rules/AGENTS.md` e `laws-of-ux/rules/AGENTS.md` introducendo il collegamento agli stadi `STAGE_2B` e `STAGE_2C` dell'hook `Stop`.
3. **Lotto 3 (`L3`) — Enforcement Meccanico Headless e Hook**:
   - Esteso `SCOPED_SOURCE_EXT_RX` in `diff-triage.mjs` a `.html?`, `.css`, `.scss`, `.sass`, `.less`, `.vue`, `.svelte`.
   - Aggiunti in `review-guard-engine.mjs` `computeReviewDiffHash8`, `evaluateIndependentAuditNeed` (attivo solo su patch `>= 3` file prod/UI, `>= 80` righe modificate o `UNSAFE_SINK`), `lastNonTestCommandStep` per edit da shell, `extractChildAssistantReplyText` esteso a `send_message` su trascrittomi troncati, isolamento dei UUID su `tool_calls` misti e `verifyIndependentAuditInTranscript` con correlazione 3-step `invoke_subagent -> conversationId -> sender=<uuid>` e `RICHIEDE_FIX` sticky.
   - Integrati in `delivery-gate-hook.mjs` `STAGE_2B_BLIND_DIFF_CRITIC`, `STAGE_2C_UNRESOLVED_AUDIT_FIX`, attesa silenziosa `pending` ed esclusione di doppio blocco quando `anti-ricettoni` copre già tutti i file modificati.

## Impatto e Conseguenze
- `15` file aggiornati in `antigravity-plugins` (`1028` righe cambiate), più `market-moat-audit/SKILL.md` globale.
- Suite `review-guard.test.mjs` estesa a `25/25` subtest; intera suite `npm test` verde (`183/183` test su `21` suite), `validate.mjs --all` verde (`17/17` plugin, `0` errori) e audit cieco `Blind Diff Critic` approvato senza anomalie bloccanti.
