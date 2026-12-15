# Piano Esecutivo: Ponte a Ruoli Incrociati Antigravity <-> Claude Code (`plugins/claude-bridge`)

> [!NOTE]
> **Documento Superato da `plugins/claude-bridge` `v1.0.0` (2026-12-15)** — Questa bozza dell'11 dicembre resta in archivio come riferimento storico. L'implementazione reale ha introdotto 3 evoluzioni approvate:
> 1. **Proxy MCP per Claude Desktop GUI (`claude_desktop_config.json`) anziché `.mcp.json` + CLI `claude -p`**: Claude Desktop GUI ignora `.mcp.json` (specifico di Claude Code CLI) e usa `claude_desktop_config.json` (MSIX/Win32/macOS/Linux); il bridge non lancia sottoprocessi `claude`.
> 2. **Allowlist multi-progetto configurabile (`--allow-workspace`)**: sostituisce il vincolo statico al solo `paraglidersim` mantenendo `workspace-fence.mjs` (`realpathSync` + `--git-common-dir`) e blocco path sensibili.
> 3. **Mappatura moduli reali v1.0.0**: `handoff-contract.mjs`, `claude-runner.mjs` e `agy-review-mcp.mjs` sono stati unificati in `core/bridge-store.mjs` (`node:sqlite` WAL), `core/capability-router.mjs`, `core/mcp-protocol.mjs`, `scripts/bridge-daemon.mjs`, `scripts/mcp-stdio-proxy.mjs`, `scripts/claude-bridge.mjs` e `ui/board.html`.

> **Istruzione per l'Agente (Sessione Locale o Cloud)**: esegui questo piano sequenzialmente dal **Lotto 1** al **Lotto 4**. Usa esclusivamente percorsi relativi al repository o `~` (zero percorsi assoluti di macchina) e mantieni l'isolamento ermetico al solo workspace `paraglidersim`.

---

## 1. Obiettivo e Confine Ermetico di Sicurezza

Realizzare il plugin pure-skill `plugins/claude-bridge` (`0 B` di regole inline) per far cooperare **Antigravity 2.0** (Orchestratore e Revisore) e **Claude Code / Claude Desktop** (`claude` CLI `>= 2.1`, Sviluppatore e Revisore) sul progetto **`paraglidersim`**, imponendo che **il Revisore risieda sempre nel sistema opposto a quello che ha generato il lavoro**.

> [!IMPORTANT]
> **Vincoli Invarianti Non Negoziabili**:
> 1. **Confine Ermetico di Workspace (`Strict Workspace Fence`)**: è vietato leggere `~/.claude/projects`, `~/.claude/sessions`, `~/.claude/history.jsonl` o invocare `claude agents` senza filtro di cartella. Ogni operazione valida `git rev-parse --git-common-dir` e accetta esclusivamente file e worktree appartenenti a `paraglidersim`.
> 2. **Zero Impatto sul Budget Inline (`0 B` in `rules/AGENTS.md`)**: nessuna regola `Always-On` viene aggiunta, lasciando intatto il tetto aggregato di `48 KB` verificato da [`scripts/validate.mjs`](../../scripts/validate.mjs) e documentato in [`MEMORY.md`](../../MEMORY.md).
> 3. **Isolamento Lato Claude Desktop (`.mcp.json` Locale)**: il server MCP di dialogo verso Antigravity va registrato unicamente nel file `.mcp.json` della root di `paraglidersim` (mai nella configurazione globale utente di Claude), così resta invisibile e inattivo su qualunque altro repository presente sulla macchina.

---

## 2. Architettura a Ruoli Incrociati su `paraglidersim`

```mermaid
flowchart TD
    subgraph F1["Flusso 1: Fisica, Solver e Core Headless"]
        A1["Antigravity: Orchestratore (1M + anti-ricettoni PRE)"] --> H1[".agents/handoff/task.json su Worktree"]
        H1 --> C1["Claude Desktop: Sviluppatore sul Worktree"]
        C1 --> R1["Antigravity: Revisore Cieco (POST-EDIT + Browser 3D)"]
    end
    subgraph F2["Flusso 2: UI 3D, Telemetria, Camera e Grafici"]
        A2["Antigravity: Sviluppatore (+ ui-geometry-probe)"] --> D2["git diff confinato a paraglidersim"]
        D2 --> C2["Claude Code: Revisore Cieco (--restricted)"]
        C2 --> V2["Verdetto JSON in Antigravity (max 2 cicli)"]
    end
```

### Matrice Operativa dei Flussi

| Ambito in `paraglidersim` | Orchestratore | Sviluppatore (scrive sul Worktree) | Revisore Cieco (Sistema Opposto) | Visibilità nelle due interfacce |
| :--- | :--- | :--- | :--- | :--- |
| Fisica di volo, dinamica vela, solver numerico, core headless | Antigravity (`1M` token + `/skizzo` + `anti-ricettoni` `PRE-EDIT`) | Claude (`Opus/Sonnet` su worktree `paraglidersim`) | Antigravity (`npm test` + `anti-ricettoni` `POST-EDIT` + prova 3D live) | Sviluppo in Claude Desktop · Piano e Review in Antigravity |
| Interfaccia 3D/WebGL, telemetria, meteogrammi, HUD `360x800` / `1280x800` | Antigravity | Antigravity (+ [`ui-geometry-probe.js`](../../plugins/engineering-workflow/skills/shift-left-governance/scripts/ui-geometry-probe.js)) | Claude Code (`claude -p --restricted` su `paraglidersim`) | Tutto in Antigravity con scheda rilievi strutturata di Claude |
| Piani architetturali complessi pre-codice | Antigravity | — (pre-codice) | Claude Code (critica cieca del piano in sola lettura) | Antigravity |

---

## 3. Regole Meccaniche del Contratto tra i Due Sistemi

1. **Cecità Garantita del Revisore (`Zero Author Bias`)**: il pacchetto inviato al sistema revisore contiene **esclusivamente** requisiti/equazioni approvate (`.agents/handoff/<id>.json`), `git diff` pulito e percorsi dei test, omettendo sempre la cronologia conversazionale e i tentativi intermedi dell'autore.
2. **Scrittore Unico per Worktree (`Single-Writer Lock`)**:
   - Quando revisiona Claude Code: esecuzione forzata con `-p --restricted --strict-mcp-config --permission-prompts none --no-session-persistence --output-format json --json-schema <verdictSchema>`.
   - Quando revisiona Antigravity: subagent o turno in sola lettura sul worktree di `paraglidersim`, seguito dai controlli deterministici (`npm test` e [`anti-ricettoni-diff.mjs`](../../plugins/engineering-sobriety/scripts/anti-ricettoni-diff.mjs)).
3. **Guardia Anti-Ricorsione e Tetto `2` Cicli**:
   - Ogni processo figlio riceve `AGY_CLAUDE_BRIDGE_DEPTH=1` e `--strict-mcp-config`, bloccando sul nascere invocazioni circolari `Antigravity -> Claude -> Antigravity`.
   - Massimo **2 cicli** `Sviluppatore -> Revisore Opposto -> Correzione`: se al secondo ciclo permane un conflitto (o scatta `Stop-on-Test-Conflict` sulle soglie numeriche della fisica), l'orchestratore ferma i tentativi ed espone il confronto all'utente.

---

## 4. Lotti di Implementazione

### Lotto 1 — Headless Core, Workspace Fence e Contratto Handoff (`100%` Node.js, `0` Dipendenze)
1. `plugins/claude-bridge/plugin.json`: manifest `1.0.0` conforme a [`scripts/validate.mjs`](../../scripts/validate.mjs).
2. `plugins/claude-bridge/core/workspace-fence.mjs`:
   - Risolve `realpathSync` e verifica l'appartenenza allo stesso repository Git (`--git-common-dir`) del progetto target.
   - Rifiuta con errore bloccante qualsiasi percorso sotto `~/.claude` o esterno all'albero consentito.
3. `plugins/claude-bridge/core/handoff-contract.mjs`:
   - Valida e serializza `.agents/handoff/<task-id>.json` (`taskId`, `goal`, `approvedEquations`, `allowedFiles`, `testCommand`, `authorSystem`, `reviewerSystem`, `round` `1..2`, `verdict`, `findings[]`).
4. `plugins/claude-bridge/core/claude-runner.mjs`:
   - Costruisce gli argomenti CLI per `review-diff` (`--restricted`, `--permission-prompts none`, `--strict-mcp-config`, `--json-schema`) e per `spawn-dev` (preparazione worktree tramite [`worktree-lifecycle`](../../plugins/engineering-workflow/skills/worktree-lifecycle/SKILL.md) + avvio opzionale `--remote-control` per visibilità in Claude Desktop).
   - Accetta `execAdapter` iniettabile per test unitari offline `< 1s`.

### Lotto 2 — CLI Operativa e Skill On-Demand `/claude-bridge`
1. `plugins/claude-bridge/scripts/claude-bridge.mjs` (timeout `45s` `.unref()` sui comandi sincroni, zero path utente cablati):
   - `--doctor --cwd <path>`: verifica presenza eseguibile `claude` nel `PATH` o `~/.local/bin`, versione `>= 2.1`, stato autenticazione OAuth/API (evitando `--bare` per preservare il login OAuth) e validità del fence su `paraglidersim`.
   - `--prepare-handoff --cwd <path> --task <id>`: genera worktree e scheda mandato per Claude Desktop.
   - `--review-diff --cwd <path> [--task <id>]`: esegue la revisione cieca in sola lettura da parte di Claude Code sul diff prodotto da Antigravity.
2. `plugins/claude-bridge/skills/claude-bridge/SKILL.md` (`<= 160` righe, Standard Ibrido `EN/IT`, `description` `80-250` caratteri) + `plugins/claude-bridge/README.md`.

### Lotto 3 — Micro-Server MCP Project-Scoped (`Claude Desktop -> Antigravity`)
1. `plugins/claude-bridge/scripts/agy-review-mcp.mjs`:
   - Server MCP `stdio` minimale in puro Node.js (`JSON-RPC 2.0`), pensato per essere registrato solo in `paraglidersim/.mcp.json`.
   - Espone `agy_submit_for_blind_review(taskId, worktreePath)` e `agy_read_handoff_status(taskId)`: aggiorna lo stato della scheda `.agents/handoff/<taskId>.json` e, quando `ConversationService` locale è raggiungibile, apre/notifica la sessione di revisione cieca in Antigravity 2.0 restituendo il verdetto strutturato a Claude Desktop.

### Lotto 4 — Suite di Test Automatici e Collaudo End-to-End
1. `plugins/claude-bridge/tests/claude-bridge.test.mjs` (`0` chiamate live):
   - Test invarianti su `workspace-fence.mjs` (blocco traversamento `..`, blocco `~/.claude/`, accettazione worktree valido), cecità del payload inviato al revisore, guardia `AGY_CLAUDE_BRIDGE_DEPTH=1`, timeout e tetto `round <= 2`.
2. Verifica di catalogo: `npm run validate`, `npm test`, `npm run sync` e prova reale in sola lettura (`--doctor` + `--review-diff` su diff minimo) confinata al repository `paraglidersim`.
