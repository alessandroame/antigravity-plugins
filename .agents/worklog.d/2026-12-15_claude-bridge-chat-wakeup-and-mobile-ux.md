# [2026-12-15] ADR: Evoluzione `claude-bridge` — Chat Web v2, QR, Risveglio Claude Read-Only, Anti-Scrolling Mobile e Sessioni Persistenti

## Contesto & Motivazione
Dopo il rilascio iniziale `v1.0.0` di `claude-bridge`, l'uso reale su PC e smartphone ha evidenziato 5 attriti concreti:
1. Mancava un modo immediato per aprire la dashboard dallo smartphone (QR code) e inviare richieste di analisi direttamente dal browser.
2. L'interfaccia mostrava termini tecnici interni e su chat lunghe richiedeva scrolling continuo (soprattutto su `360x800`, dove il contenitore non era vincolato a `100dvh`).
3. Claude Desktop doveva essere sollecitato manualmente per prendere in carico nuovi task.
4. Dopo un riavvio di Antigravity o del demone, `ls-lease.json` diventava stantio e lo smartphone perdeva la sessione.
5. I rilievi inviati da Claude con chiavi `file`/`area`/`note`/`text` comparivano come riquadri vuoti `"Nota"` nella modale Dettagli.

## Decisioni Architetturali
1. **QR Code & Chat Web v2 (`core/qr-svg.mjs`, `ui/dashboard.html`, `scripts/bridge-daemon.mjs`)**:
   - Introdotto encoder ISO-18004 zero-dipendenze ed endpoint autenticato `GET /api/dashboard/share`.
   - Aggiunta chat web in sola analisi (`POST /api/dashboard/chat`) con CSRF, IP-pin, rate-limit (10/min per sessione, 30/h globale) e kill switch `POST /admin/web-chat`.
   - Semplificata la UI in italiano semplice con 2 viste (`Chat`/`Attività`), `Dettagli tecnici` chiuso, `Osservazioni` Postel-compliant (`title`/`area`/`file` + `detail`/`note`/`text`/`message`/`description`).
2. **Stabilità Proxy & Risveglio Automatico Claude (`scripts/mcp-stdio-proxy.mjs`, `scripts/bridge-daemon.mjs`, `scripts/claude-bridge.mjs`)**:
   - Auto-reinit trasparente su HTTP 400 `Mcp-Session-Id` nel proxy stdio.
   - Persistenza dello stato LAN in SQLite (`session_meta`) e guardia idle che mantiene attivo il demone mentre LAN o client SSE sono attivi.
   - Risveglio opt-in `wakeClaudeViaCli` tramite `claude.exe` embedded (`--permission-mode default`, allowlist rigorosamente read-only, `--strict-mcp-config`, default OFF all'avvio, max 1 processo, 6/ora).
3. **Anti-Scrolling, Hook `ls-lease` e Sessioni `sha256(sid)` (`core/bridge-store.mjs`, `scripts/ls-lease-hook.mjs`, `hooks/hooks.json`, `ui/dashboard.html`)**:
   - Chat limitata agli ultimi 8 scambi (`Mostra precedenti`), bolle > 260 char / > 4 righe compattate (`Mostra tutto / Riduci`), layout vincolato a `100dvh` su tutti i viewport con scroll interno su `#chatList` e pulsante `Vai agli ultimi` (`>= 44px`).
   - Hook `PreInvocation` `ls-lease-hook.mjs` fail-safe (`1500ms` timeout, sempre `{}\n`) con skip no-op in `syncLsLeaseFromEnvIfAvailable` se `lsAddress`/`csrfToken`/`projectId` sono invariati.
   - Sessioni dashboard salvate in SQLite `dashboard_sessions` come `sha256(sid)` (TTL 8h, IP-pin, re-idratazione con nuovo `csrfToken` in memoria) + revoca loopback-only (`POST /admin/revoke-dashboard-sessions`, `--revoke-sessions`, auto-revoca su `--lan-off`).

## Impatto e Conseguenze
- **Moduli aggiornati**: `core/bridge-store.mjs`, `core/qr-svg.mjs`, `scripts/bridge-daemon.mjs`, `scripts/claude-bridge.mjs`, `scripts/mcp-stdio-proxy.mjs`, `scripts/ls-lease-hook.mjs`, `hooks/hooks.json`, `ui/dashboard.html`, `ui/board.html`, `tests/claude-bridge.test.mjs`.
- **Verifiche eseguite**: `20/20` test unitari verdi (`node --test plugins/claude-bridge/tests/claude-bridge.test.mjs`), `18/18` plugin validati (`npm run validate`), sync globale eseguito, revisione cieca autonoma di Claude + audit interno entrambi `APPROVATO`, verifica browser `1280x800` e `360x800` superata con `0` errori console.
- **Prossimi passi formalizzati**: roadmap multi-fase salvata in [`.agents/plans/claude-bridge-roadmap.md`](../plans/claude-bridge-roadmap.md) e sincronizzata in `DESIDERATA.md`.
