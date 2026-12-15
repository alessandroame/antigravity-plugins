# Piano e Roadmap — `claude-bridge`

Documento operativo che formalizza tutto ciò che è stato realizzato finora su `claude-bridge` e le prossime fasi pianificate per rendere la collaborazione autonoma tra Antigravity e Claude semplice, affidabile e controllabile da PC e smartphone.

---

## 1. Obiettivo del Progetto

Consentire ad Antigravity e Claude di collaborare in autonomia su uno o più repository autorizzati (analisi, piani condivisi, implementazione e revisioni cieche incrociate), offrendo all'utente una pagina web accessibile da PC e smartphone:
- senza dover ricordare comandi da terminale;
- scritta in italiano semplice, priva di gergo interno;
- resistente ai riavvii del PC, di Antigravity o del server locale;
- protetta da confini netti (allowlist workspace, isolamento rete LAN, sola lettura di default per il risveglio automatico).

---

## 2. Lavoro Completato

### 2.1 Nucleo MCP, Sicurezza e Configurazione (`v1.0.0`)
- **Broker locale `node:sqlite` WAL**: gestione coda incarichi, claim atomici, rinnovo lease, invio risultati, lock esclusivi sui worktree e diario eventi (`core/bridge-store.mjs`, `scripts/bridge-daemon.mjs`, `core/mcp-protocol.mjs`).
- **Workspace Fence e Router**: allowlist multi-progetto configurabile, supporto automatico ai Git Worktree collegati, blocco directory sensibili e separazione `Author != Auditor` in modalità cieca (`core/workspace-fence.mjs`, `core/capability-router.mjs`).
- **Proxy Claude Desktop MSIX e CLI**: rilevamento automatico profilo `Claude-Data` MSIX, registrazione MCP sia per Chat sia per Code, auto-avvio demone e recupero trasparente di `Mcp-Session-Id` dopo riavvio (`scripts/mcp-stdio-proxy.mjs`, `scripts/claude-bridge.mjs`).
- **Hardening completo (`F1..F7`, `V1..V2`)**: identità peer legata alla sessione, controlli di stato e idempotenza, recupero automatico claim scaduti, ping non bloccante durante long-poll.

### 2.2 Dashboard Web PC/Smartphone e Chat (`v1.0.0 -> v1.1.0`)
- **Accesso LAN isolato + QR Code**: listener dedicato su rete Wi-Fi separato da `/mcp` e `/admin/*`, generatore QR integrato zero-dipendenze (`core/qr-svg.mjs`), accesso rapido con link o codice.
- **Chat Web in sola analisi**: invio richieste da PC e smartphone con CSRF, IP-pin, rate-limit per sessione e globale, kill switch `/admin/web-chat`.
- **Interfaccia semplificata in italiano**: due viste chiare (`Chat` e `Attività`), nessun selettore tecnico esposto, `Dettagli tecnici` chiuso per default, `Osservazioni` leggibili con file e note complete.
- **Anti-scrolling PC e Smartphone (`360x800` / `1280x800`)**: ultimi `8` scambi di default con `Mostra precedenti`, messaggi lunghi compattati (`Mostra tutto / Riduci`), layout bloccato a `100dvh` con scroll interno, casella di invio sempre visibile in basso e pulsante `Vai agli ultimi`.
- **Feedback live**: distinzione tra `In attesa` e `<Agente> ci sta lavorando...`, avvisi chiari in caso di mancato risveglio (`WAKEUP_FAILED`) e rinnovo trasparente del token CSRF dopo riavvio.

### 2.3 Continuità ai Riavvii e Risveglio Automatico
- **Risveglio automatico Claude in sola lettura**: attivabile con `--claude-wakeup-on` (spento di default all'avvio per sicurezza), usa `claude.exe` locale con `--permission-mode default`, tool allowlist rigorosamente read-only e `--strict-mcp-config`.
- **Rinnovo automatico collegamento Antigravity**: hook `PreInvocation` (`scripts/ls-lease-hook.mjs` + `hooks/hooks.json`) con skip a zero traffico se il collegamento è invariato.
- **Sessioni smartphone persistenti**: salvate come hash `sha256(sid)` in SQLite (TTL 8h, IP-pin, massimo 32 sessioni), sopravvivono ai riavvii del demone e sono revocabili con `--revoke-sessions` o `--lan-off`.

---

## 3. Lavoro Da Fare (Roadmap Pianificata)

| Fase | Obiettivo | Priorità | Criterio di Completamento |
| :--- | :--- | :---: | :--- |
| **Fase A** | **Risveglio Claude con scrittura opt-in in worktree isolato (`--claude-wakeup-write`)** | `🔴 Prioritario` | Claude modifica file solo in un Git Worktree dedicato (mai su `main`), con `--permission-mode acceptEdits`, blocco comandi distruttivi e `git push`, revisione cieca prima del merge e test automatici dedicati. |
| **Fase B** | **Controlli operativi senza terminale** | `⚪ Pianificato` | Gestione guidata di stato risveglio Claude, stato collegamento Antigravity e revoca sessioni smartphone senza ricordare flag CLI, mantenendo la separazione di sicurezza tra LAN e loopback. |
| **Fase C** | **Parallelizzazione multi-incarico su worktree distinti** | `⚪ Pianificato` | Esecuzione parallela di 2+ incarichi su worktree isolati con `bridge_lock_worktree`, tracciamento chiaro nella vista `Attività` e gestione conflitti senza sovrascritture. |
| **Fase D** | **Collaborazione multi-progetto fluida dalla dashboard** | `⚪ Pianificato` | Cambio rapido di progetto tra tutti i repository in allowlist, storico filtrabile per progetto e stato di salute per workspace. |

---

## 4. Vincoli Permanenti di Sicurezza e Qualità

1. `/mcp` e `/admin/*` devono restare **esclusivamente** su `127.0.0.1` (`404` sulla porta LAN).
2. Nessun `innerHTML`, `eval` o script inline non protetto da CSP nonce in `ui/dashboard.html` e `ui/board.html`.
3. Il risveglio automatico di Claude (sia read-only sia eventuale scrittura in worktree) resta **opt-in** e disattivato di default all'avvio del demone.
4. Ogni ciclo di modifica passa da `node --test`, `npm run validate`, `node scripts/sync-to-global.mjs`, revisione cieca (`Author != Auditor`) e verifica browser su `1280x800` e `360x800`.
