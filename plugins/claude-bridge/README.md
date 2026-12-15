# Claude Bridge (`plugins/claude-bridge`)

Plugin pure-skill + MCP (`0 B` di regole inline) per la collaborazione bidirezionale tra **Antigravity 2.0** e **Claude Desktop GUI** tramite un Broker locale unico basato su `node:sqlite` (modalità WAL, `0` dipendenze npm esterne).

## Architettura

- **Broker Locale (`scripts/bridge-daemon.mjs`)**: server HTTP su `127.0.0.1` con autenticazione Bearer a `256` bit, rifiuto header `Origin` e chiusura automatica a inattività. Espone l'endpoint Streamable HTTP `/mcp` e risveglia Antigravity tramite `ConversationService` locale.
- **Proxy `stdio` (`scripts/mcp-stdio-proxy.mjs`)**: avvia automaticamente il Broker alla prima connessione e inoltra JSON-RPC 2.0 e notifiche SSE sia per Antigravity (`mcp_config.json`) sia per Claude Desktop (`claude_desktop_config.json`).
- **Allowlist Multi-Progetto (`core/workspace-fence.mjs`)**: valida ogni operazione con `realpathSync` e `git rev-parse --git-common-dir` (supportando worktree collegati), bloccando sempre `~/.claude`, `~/.gemini/config/config.json`, chiavi SSH e file `.env`.
- **Ruoli Incrociati (`core/capability-router.mjs`)**: applica `Author != Auditor`, profondità massima `2`, tetto `2` cicli di revisione cieca e lock **Single-Writer** per worktree.
- **Pannello Laterale MCP App (`ui/board.html`)**: vista auto-contenuta (`ui://claude-bridge/board.html`, entrypoint `aux_pane`) per monitorare coda, peer, revisioni cieche e lock worktree in Antigravity.

## Modello Asimmetrico di Attivazione (Push vs Pull)

- **`Claude Desktop -> Antigravity` (Push attivo)**: quando Claude Desktop invia `/bridge-ask-agy` (`bridge_dispatch_task`), il Broker tenta il risveglio automatico di Antigravity tramite `ConversationService` usando `~/.gemini/antigravity/bridge/ls-lease.json` (aggiornato automaticamente da `claude-bridge.mjs --doctor` / `--refresh-ls-lease`). Se il lease è assente o scaduto, il risultato include un campo `warning` esplicito e l'incarico resta salvato in coda su SQLite.
- **`Antigravity -> Claude Desktop` (Pull di default + Risveglio `opt-in` sola analisi)**: di default Claude Desktop opera in modalità pull (`claude_wakeup_enabled = OFF` ad ogni avvio del demone). Su scelta esplicita dell'utente (`--claude-wakeup-on`, kill switch `--claude-wakeup-off` solo da loopback), il Broker può avviare il binario `claude.exe` embedded di Claude Desktop **esclusivamente per capability di sola lettura** (`plan_stress_test`, `blind_diff_review`) con `--permission-mode default`, `--allowedTools` ristretto a lettura + MCP `claude-bridge`, `--disallowedTools Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch`, `--strict-mcp-config`, max `1` processo attivo, tetto `6/ora` e mai per incarichi `human-web` o scrittura (`surgical_worktree_code`).

## Comandi Principali

```bash
# 1. Diagnostica workstation e percorso Claude Desktop (MSIX / Win32 / macOS / Linux)
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --doctor

# 2. Autorizza uno o più repository nell'allowlist multi-progetto
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --allow-workspace "<percorso-repo>" --label "<nome>"

# 3. Anteprima e registrazione sicura in claude_desktop_config.json (con backup automatico)
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --install-claude-desktop --dry-run
# 4. Dashboard Web e Chat v2 (locale e LAN) + Risveglio opt-in Claude (solo analisi)
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --dashboard --lan
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --claude-wakeup-on
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --claude-wakeup-off
```

## Prompt MCP in Claude Desktop

- `/bridge-worker`: ciclo reattivo a blocchi da `45 s` per prelevare ed eseguire incarichi inviati da Antigravity (`0` token a riposo alla chiusura).
- `/bridge-inbox`: scarica una sola volta gli incarichi pendenti senza restare in ascolto.
- `/bridge-ask-agy`: invia una richiesta mirata verso Antigravity (es. `browser_ui_probe`, `repo_scan_1m`) attendendo il verdetto strutturato.
