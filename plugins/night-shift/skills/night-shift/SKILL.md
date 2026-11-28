---
name: night-shift
description: >-
  Use this skill when the user invokes /night-shift or asks for long overnight
  autonomous runs combining /skizzo design arbitration and /review-diff blind
  audits on isolated worktrees.
---

# Night Shift: Overnight Autonomous Runbook (`/night-shift`)

## 1. Purpose, Composition & Zero-Inline Footprint

Runs long or unattended multi-lot work safely overnight by combining **`skizzo --mediator`** (architectural alignment and tradeoff arbitration) with **`review-diff`** (`diff-triage.mjs` + read-only **`Blind Diff Critic`**) inside an isolated Git worktree. Always reply to the user in plain Italian.

- Compose naturally with `/goal` (recommended launch: `/goal /night-shift <obiettivo>`) for long multi-turn persistence; carries `0 B` of always-on rules.
- Delegate Git worktree isolation to `worktree-lifecycle`, domain arbitration to `skizzo`, blind audit to `review-diff`, and stall/circuit-breaker protection to `execution-guard`.

---

## 2. Step 1: Scoping, Lot DAG & Interactive Pre-Flight Gate

1. **Read-Only Discovery**: Inspect target files and tests first. Split the request into `2..8` atomic lots (`id`, `title`, `scopeFiles`, `dependsOn`, `verifyCommands`, `rejectionCriteria`) so each lot produces a tight, auditable diff.
2. **Isolated Worktree Setup**: Create a dedicated branch `night/<YYYY-MM-DD>-<slug>` and isolated worktree (`worktree-lifecycle`). **NEVER** run Night Shift directly on `main`, `master`, or `HEAD`.
3. **Initialize Session State**: Persist the session plan via CLI:
   ```bash
   node ~/.gemini/config/plugins/night-shift/scripts/night-shift.mjs --init --state "<scratch>/night-shift-state.json" --spec "<scratch>/night-shift-spec.json"
   ```
   (Pass `--no-preflight` only if the user explicitly requested `--no-preflight` or `--auto`.)
4. **Single Pre-Flight Gate (`preflightMode === "required"`)**: Before the user leaves, show the brief Pre-Flight summary (branch, lots, verify commands, rejection criteria, `maxFixRounds = 2`) and call `ask_question` **once**:
   - `(Recommended) Conferma e avvia la sessione notturna autonoma` -> run `--approve-preflight`.
   - `Modifica prima l'elenco lotti o i criteri di bocciatura` -> adjust spec and re-confirm.
   - `Annulla e resta in modalità interattiva normale` -> abort cleanly.

---

## 3. Step 2: Unattended Contract & Git Safety Invariants

Once `unattended === true` (after `--approve-preflight` or `--no-preflight`):
- **Zero Blocking Questions**: Calling `ask_question` is **FORBIDDEN**. Defer non-critical advisories (`mapek`, `pattern-harvester`) to the morning summary.
- **Arbitrate vs Defer**:
  - For non-destructive architectural or design tradeoffs, resolve via `Subagent Gamma` (`skizzo --mediator`) and record with `night-shift.mjs --record-decision`.
  - For irreversible, destructive, or high-risk forks (schema drops, public API deletion, security boundaries), **skip the risky branch**, log it with `night-shift.mjs --defer-risk`, and continue safely.
- **Protected Git Boundaries**: Work exclusively in the isolated worktree. **NEVER** modify `main`, **NEVER** run `git push`, and **NEVER** run `git add .` or `git add -A`.

---

## 4. Step 3: Skizzo Architecture Lock & Per-Lot 3-Gate Audit Loop

1. **Initial Architecture Lock**: Run `skizzo --mediator` (`2..4` domain tracks + `Subagent Gamma`) once at session start to freeze cross-module invariants before writing code (re-invoke only on lots with genuine multi-domain conflict).
2. **Per-Lot Execution Loop (`--next-lot`)**: Repeat until `done === true` (`DONE` or `STOP_TIME_BUDGET`):
   - **Implement**: Write failing invariant tests first (Red-Green), then edit only `lot.scopeFiles`.
   - **Gate A (Tests)**: Run the full project verification suite (`npm test` / `verifyCommands`, `WaitMsBeforeAsync: 10000`) after the final edit.
   - **Gate B (Deterministic Diff Triage)**: Run `node ~/.gemini/config/plugins/engineering-workflow/scripts/diff-triage.mjs --repo "<worktree>" --json` (automatically inspects both modified tracked files and new untracked files before staging). Any `testTamperAlerts` or `fauxTestAlerts` (`> 0`) immediately fails the gate.
   - **Gate C (Isolated Blind Diff Critic)**: Invoke a fresh `research` subagent (`Role: "Blind Diff Critic"`) passing **only** the lot requirement, `rejectionCriteria`, and `diff-triage.mjs` output (never author rationales). Instruct the critic to report **only** `P0`/`P1` blocking defects with `file#Lxx-Lyy` + concrete failure scenario, or reply `APPROVATO`.
3. **Commit or 2-Round Circuit Breaker (`--record-gate` -> `--commit-lot`)**:
   - Record gate results with `night-shift.mjs --record-gate` (without `--commit-sha`).
   - If `decision === "READY_TO_COMMIT"`: stage touched files by explicit path (`git add <file1> <file2>`), commit with an English Conventional Commit, then run `night-shift.mjs --commit-lot --state "<scratch>/night-shift-state.json" --lot "<id>" --commit-sha "<sha>"` to mark the lot `COMPLETED` without duplicating `gateHistory`.
   - If `decision === "RETRY_FIX"`: fix only the cited `P0`/`P1` defects (max `2` fix rounds per lot) and re-run Gates A–C.
   - If `decision === "ROLLBACK_AND_CONTINUE"`: **inside the isolated worktree only**, run `git reset --hard HEAD` and then as a separate command `git clean -fd -e node_modules -e .env` (Windows PowerShell-safe, preserving local untracked caches), mark the lot rolled back via `night-shift.mjs --rollback-lot` (automatically skipping dependent lots while preserving independent ones), and move on.

---

## 5. Step 4: Morning Report Delivery (`~600px` Italian Drill-Down)

When `--next-lot` returns `done: true`, write the report to `<scratch>` (outside the worktree so `git worktree remove` never fails on untracked files or deletes the report):

```bash
node ~/.gemini/config/plugins/night-shift/scripts/night-shift.mjs --render-report --state "<scratch>/night-shift-state.json" --out "<scratch>/NIGHT_REPORT_<YYYY-MM-DD>_<slug>.md"
```

Deliver the generated `chatSummary` directly in plain Italian (`L0 <= 12` lines + `<details>` drawer with per-lot status, mediator decisions, deferred risks, and morning `git log` / `git diff` / `git merge` commands). Keep `main` untouched and wait for morning confirmation before merging or pushing.
