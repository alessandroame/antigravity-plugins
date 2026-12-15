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
- **`Antigravity -> Claude Desktop` (Pull intenzionale via GUI)**: poiché il plugin opera esclusivamente tramite proxy MCP verso **Claude Desktop GUI** senza avviare sottoprocessi CLI (`claude -p`), Claude Desktop non rimane in ascolto passivo in background. Gli incarichi accodati da Antigravity restano persistenti su SQLite e vanno prelevati in Claude Desktop avviando `/bridge-inbox` su richiesta (oppure durante una finestra `/bridge-worker` attiva di ~90 s).

## Comandi Principali

```bash
# 1. Diagnostica workstation e percorso Claude Desktop (MSIX / Win32 / macOS / Linux)
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --doctor

# 2. Autorizza uno o più repository nell'allowlist multi-progetto
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --allow-workspace "<percorso-repo>" --label "<nome>"

# 3. Anteprima e registrazione sicura in claude_desktop_config.json (con backup automatico)
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --install-claude-desktop --dry-run
node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --install-claude-desktop --confirm
```

## Prompt MCP in Claude Desktop

- `/bridge-worker`: ciclo reattivo a blocchi da `45 s` per prelevare ed eseguire incarichi inviati da Antigravity (`0` token a riposo alla chiusura).
- `/bridge-inbox`: scarica una sola volta gli incarichi pendenti senza restare in ascolto.
- `/bridge-ask-agy`: invia una richiesta mirata verso Antigravity (es. `browser_ui_probe`, `repo_scan_1m`) attendendo il verdetto strutturato.
