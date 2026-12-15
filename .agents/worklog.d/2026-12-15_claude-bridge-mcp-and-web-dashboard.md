# [2026-12-15] ADR: Rilascio `claude-bridge` v1.0.0 (Broker MCP `node:sqlite`, Proxy Claude Desktop MSIX e Dashboard Web v1 + LAN)

## Contesto & Motivazione
Serviva un canale di coordinamento locale, deterministico e a zero dipendenze esterne tra gli agenti **Antigravity 2.0** e **Claude Desktop GUI** per combinare i punti di forza complementari (scansione repo `1M` e sonde browser lato Antigravity; revisione cieca `Author != Auditor`, stress test piani e coding mirato lato Claude Desktop) senza spawnare sottoprocessi LLM (`claude -p`), affiancato da una dashboard web locale (anche da smartphone in LAN) per monitorare in tempo reale comunicazioni, incarichi e lock.

## Decisioni Architetturali
- **Broker Streamable HTTP + `node:sqlite` WAL (`plugins/claude-bridge/`)**:
  - `workspace-fence.mjs`: allowlist multi-progetto configurabile con `realpathSync.native`, riconoscimento Linked Git Worktrees (`--git-common-dir`) e denylist credenziali/segreti.
  - `capability-router.mjs` & `bridge-store.mjs`: routing per capacità con `Author != Auditor`, lock `Single-Writer`, lease scaduti con requeue/abbandono (`F3`), tabella `audit_events` + `listTimelineEvents` / `getDashboardFeed` / `getTaskDetailForDashboard` sanitizzati e rispettosi di `blindMode`.
  - `mcp-protocol.mjs` & `mcp-stdio-proxy.mjs`: identità peer vincolata alla sessione autenticata (`F1`), controllo claimant/stato (`F2`), idempotenza mutazioni (`F5`), ping locale non bloccante (`F4`) e risveglio Antigravity tramite `ConversationService/CreateConversation` alimentato da `ls-lease.json` (`V1`).
  - `claude-bridge.mjs`: auto-discovery di Claude Desktop 19.x Windows Store (`%LOCALAPPDATA%\Claude-Data\claude_*`) + registrazione doppia (**Chat** `claude_desktop_config.json` e **Code** `claude.exe mcp add-json --scope user`), flag `--dashboard [--lan|--lan-off]` e watcher SSE `--wait-task <taskId>` per risveglio reattivo autonomo.
- **Dashboard Web v1 Read-Only & Isolamento LAN (`bridge-daemon.mjs`, `ui/dashboard.html`)**:
  - Progettata e implementata in collaborazione reale con Claude Desktop (`task-38465a13-78a` `plan_stress_test`, `task-4444ada3-ac0` `surgical_worktree_code`): controllo `Host` anti-DNS rebinding (`421`) su tutte le rotte, terzo token `bridge.dashboard.token` isolato da `/mcp`, auth via `#token` -> `POST /api/dashboard/auth` -> cookie `HttpOnly; SameSite=Strict` (8h, rate limit `429`), CSP con nonce per risposta, SSE live (`/api/dashboard/events`, max 8 client, chiusura 30 min) e listener LAN opt-in separato (`0.0.0.0:<lanPort>`, solo client RFC1918, `/mcp` e `/admin/*` ritornano `404`).

## Impatto e Conseguenze
- Tutti i rilievi della review indipendente di Claude (`.agents/reviews/claude-bridge-review.md`, `F1..F7`, `D1..D2`, `V1..V2`) chiusi e documentati in fondo al file senza alterare il testo di Claude.
- Verifiche live completate in entrambe le direzioni (`Antigravity -> Claude Desktop` e `Claude Desktop -> Antigravity` con risveglio automatico `ConversationService`), dashboard verificata su browser `1280x800` e `360x800` (`0` violazioni, `0` errori console) e su LAN `192.168.1.13:8765` (`dashboardStatus: 200`, `mcpOnLanStatus: 404`).
- Suite completa: `18/18` plugin validati (`0` errori, `38.4 KB` regole inline), `207/207` test passati (`11/11` in `claude-bridge.test.mjs`), `Blind Diff Critic` `APPROVATO` e `sync-to-global.mjs` aggiornato.
