# Night Shift (`night-shift`)

Plugin **pure-skill** (`0 B` di regole always-on inline) pensato per sessioni lunghe o notturne autonome: combina la progettazione dialettica di **`skizzo --mediator`** con la verifica cieca pre-commit di **`/review-diff`** su un worktree Git isolato.

---

## Come si usa

- **Lancio consigliato (sessioni lunghe/notturne)**:
  `/goal /night-shift <obiettivo multi-lotto>`
- **Lancio diretto**:
  `/night-shift <obiettivo>`
- **Lancio senza conferma Pre-Flight iniziale**:
  `/night-shift --no-preflight <obiettivo>`

---

## Flusso di lavoro in 4 fasi

1. **Pre-Flight iniziale (1 sola conferma prima di andare a dormire)**:
   - Scompone il lavoro in un DAG di lotti atomici (`2..8` lotti con file consentiti, comandi di verifica e criteri di bocciatura).
   - Apre un worktree isolato su branch `night/<YYYY-MM-DD>-<slug>` (`main` resta sempre intatto).
   - Chiede conferma una volta sola tramite `ask_question`, poi entra in modalità 100% autonoma (`UNATTENDED`).
2. **Allineamento architetturale (`skizzo --mediator`)**:
   - Prima di scrivere codice, `2..4` domini di competenza fissano gli invarianti e `Subagent Gamma` arbitra i compromessi non distruttivi.
   - Le scelte ad alto rischio o irreversibili non vengono indovinate: il lotto viene rinviato e annotato nel report mattutino (`--defer-risk`).
3. **Ciclo per singolo lotto (`Costruisci -> 3 Gate -> Commit o Rollback`)**:
   - **Gate A**: suite completa dei test automatici (`verifyCommands` / `npm test`).
   - **Gate B**: `diff-triage.mjs` (su file tracciati modificati e file nuovi non ancora tracciati) con `0` test manomessi (`testTamperAlerts`) e `0` faux-test (`fauxTestAlerts`).
   - **Gate C**: `Blind Diff Critic` in sola lettura, senza le giustificazioni dell'autore, vincolato a segnalare solo difetti bloccanti `P0/P1` con prova riproducibile oppure `APPROVATO`.
   - Se tutti e 3 i gate passano: commit locale atomico sul branch `night/...` registrato tramite `--commit-lot`. Se falliscono per `2` cicli di correzione consecutivi: `rollback` pulito del solo lotto (`git reset --hard HEAD` + `git clean -fd -e node_modules -e .env`), salto automatico dei lotti dipendenti e prosecuzione sui lotti indipendenti.
4. **Report Mattutino**:
   - Genera `NIGHT_REPORT_<YYYY-MM-DD>_<slug>.md` nella cartella scratch della sessione (fuori dal worktree, per non bloccare `git worktree remove`) e mostra un riepilogo compatto in chat con lo stato di ogni lotto, le decisioni arbitrate e i comandi `git log`, `git diff`, `git merge --no-ff` pronti per la revisione del mattino.

---

## CLI `scripts/night-shift.mjs`

Lo script `plugins/night-shift/scripts/night-shift.mjs` gestisce in modo deterministico lo stato della sessione:

- `--init --state <file> --spec <json>` (`--no-preflight` opzionale)
- `--approve-preflight --state <file>`
- `--next-lot --state <file>`
- `--record-gate --state <file> --lot <id> --tests-passed <bool> --triage-passed <bool> --critic-verdict <APPROVATO|RICHIEDE_FIX>`
- `--commit-lot --state <file> --lot <id> --commit-sha <sha>`
- `--rollback-lot --state <file> --lot <id> --reason <testo>`
- `--defer-risk --state <file> --title <testo> --reason <testo>`
- `--record-decision --state <file> --conflict <testo> --resolution <testo>`
- `--render-report --state <file> [--out <file.md>] [--json]`
