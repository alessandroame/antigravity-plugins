# [2026-12-06] ADR: Eliminazione Oscillazione Crea-Rimuovi-Ricrea in `mapek` (`0208b84`)

## Contesto & Motivazione
L'analisi dei log reali (`process-ledger.json` e `mapek-pending-decisions.json`) ha confermato che `mapek` riproponeva ciclicamente gli stessi componenti (`pre-edit-scope-lock/SKILL.md`, `autonomous-verification-runner.md`, `mandatory-exit-oracle-check.mjs`), prima suggerendone la creazione, poi la rimozione e infine la ricreazione entro pochi minuti.

Tre cause radice in `plugins/mapek/core/mastery-ledger.mjs`:
1. `reconcilePendingDecisions` filtrava solo `status === 'ACTIVE'` e `status === 'REJECTED'`, ignorando `status === 'PRUNED'`: subito dopo la rimozione il pattern veniva ri-rilevato sulle stesse 45 sessioni e rimesso in coda.
2. `reconcilePendingDecisions` copiava tutte le proposte già presenti in `existingPending` senza ritirarle quando non erano più supportate da `newProposals`, lasciando bloccate in coda proposte `PRUNE` anche dopo che il componente era diventato `VALIDATED` (`+37%`–`+57%`).
3. `evaluatePostAdoptionRoi` con `postAdoptionEvalSessions: 10` marcava `STALE_CANDIDATE` un pattern a bassa baseline (`6.7%`) già al primo episodio isolato (`1/10 = 10%`).

## Decisioni Architetturali
- Introdotto `pruneCooldownDays: 60` in `DEFAULT_LEDGER_CONFIG` e blocco `recentlyPrunedKeys` (basato su `prunedAtMs`) in `reconcilePendingDecisions`.
- Cambiato il comportamento di `existingPending` in `reconcilePendingDecisions`: usato esclusivamente come lookup metadati (`decisionId`, `snoozedUntilMs`, `lastNotifiedAtMs`) per le sole proposte ancora presenti in `newProposals`, ritirando automaticamente le proposte obsolete.
- Introdotto `minPostAdoptionFrictionSessions: 2` in `evaluatePostAdoptionRoi` per mantenere in `MONITORING` i casi con `< 2` episodi post-adozione invece di emettere `STALE_CANDIDATE` su singolo episodio rumoroso.

## Impatto e Conseguenze
- File modificati: `plugins/mapek/core/mastery-ledger.mjs`, `plugins/mapek/tests/mapek.test.mjs` (commit `0208b84`).
- Test eseguiti: `npm test` (`184/184` verdi, `17/17` plugin validati), `session-miner.mjs --verify-and-sync` (`ok: true`), `diff-triage.mjs` (`PASS`, `0` righe critiche).
- Rilanciata la scansione `mapek.mjs --analyze --quiet`: la coda locale `mapek-pending-decisions.json` è stata ripulita (`decisions: []`).
