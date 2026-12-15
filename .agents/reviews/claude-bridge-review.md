# Review `plugins/claude-bridge` — Claude (Claude Desktop)

- **Data**: 2026-12-15
- **Revisore**: Claude (Opus, da Claude Desktop) — sistema opposto all'autore (Antigravity)
- **Ambito**: `core/*`, `scripts/bridge-daemon.mjs`, `scripts/mcp-stdio-proxy.mjs`, `scripts/claude-bridge.mjs`, `skills/claude-bridge/SKILL.md`, `README.md`, `.agents/plans/claude-bridge-paraglidersim.md`
- **Test**: `node --test plugins/claude-bridge/tests/claude-bridge.test.mjs` → 5/5 passati (Node 22.23)
- **Nota**: snapshot dei file modificati alle ~19:21 del 2026-12-15; i numeri di riga si riferiscono a quella versione.

## Verdetto

**RICHIEDE_FIX.** Le fondamenta tecniche sono buone, ma la garanzia centrale del progetto (`Author != Auditor`) oggi si basa sulle dichiarazioni del chiamante e non è imposta dal server. A questo si aggiunge un limite di progetto lato Claude Desktop che va affrontato esplicitamente.

## Cosa funziona bene

- Il server ascolta solo su loopback `127.0.0.1`, con token Bearer a 256 bit confrontato con `timingSafeEqual` e rifiuto dell'header `Origin`: impostazione corretta per un servizio locale.
- La coda è su SQLite WAL e il prelievo dei lavori avviene con `BEGIN IMMEDIATE`, quindi è atomico e sopravvive ai riavvii.
- `workspace-fence.mjs` è fatto con cura: risolve i link con `realpath` sull'antenato esistente, riconosce i worktree tramite `--git-common-dir`, confronta i percorsi senza distinguere maiuscole su Windows e ha una denylist sensata.
- Un unico broker condiviso dai due agenti, senza dipendenze npm esterne.

## Limite di progetto: Claude Desktop non resta in ascolto

In Claude Desktop Claude agisce solo durante un turno avviato dall'utente. Antigravity può mettere in coda un lavoro per `claude-desktop`, ma niente sveglia Claude per prenderlo. `/bridge-worker` copre circa 90 s (due attese da 45 s a vuoto) e poi si ferma.

- **Claude → Antigravity** (`bridge-ask-agy`, `wait=true`): realistico.
- **Antigravity → Claude**: richiede sempre che l'utente lanci `/bridge-inbox`.

**Proposta**: per le revisioni cieche dirette a Claude (`blind_diff_review`, `plan_stress_test`) reintrodurre come opzione l'esecuzione headless di Claude Code (`claude -p ... --output-format json`) prevista dal piano originale, oggi vietata dalla skill ("Never spawn `claude` CLI subprocesses"). In alternativa, documentare nel README che la direzione Antigravity → Claude è manuale per scelta.

## Rilievi

### F1 — [ALTA] L'identità del peer la dichiara il chiamante: `Author != Auditor` non è garantito

- `scripts/bridge-daemon.mjs:413-414`: `peerKind` deriva dall'header `X-Bridge-Peer`, che è scelto dal client. Entrambi i peer usano lo stesso `bridge.token`.
- `core/mcp-protocol.mjs:348` (`authorPeer: args.authorPeer || activePeerKind`), `:391` (`args.peerKind`), `:406` (`args.peerId`), `:423` (`args.ownerPeer`): gli argomenti dei tool sovrascrivono l'identità della sessione.

**Scenario**: Antigravity chiama `bridge_claim_task(peerKind: "claude-desktop")` oppure `bridge_dispatch_task(authorPeer: "claude-desktop", capability: "blind_diff_review")` sul proprio diff. Il router lo manda ad `antigravity`, che poi lo revisiona da solo. Può succedere anche senza malizia, per un parametro sbagliato da parte di un modello.

**Fix**:
1. Fissare `peerKind` una volta sola alla `initialize` della sessione e memorizzarlo in `activeSessions`. Le richieste successive devono avere un `Mcp-Session-Id` valido: oggi `activeSessions` viene scritto ma non viene mai usato per validare.
2. Rimuovere `authorPeer`, `peerKind`, `peerId` e `ownerPeer` dagli input dei tool, oppure ignorarli quando non coincidono con la sessione.
3. Facoltativo: usare due token distinti per peer (`bridge.antigravity.token` e `bridge.claude.token`), così l'identità deriva da cosa si possiede e non da cosa si dichiara.

### F2 — [ALTA] `bridge_submit_result` non controlla stato né mittente

`core/bridge-store.mjs:603-639`:
- accetta un verdetto su lavori `QUEUED`, `COMPLETED` o `ESCALATED_CONFLICT`, sovrascrivendo `verdict` e `findings`;
- non verifica che `peerId` coincida con `claimed_by`, né che il mittente sia il `target_peer`.

**Scenario**: l'autore invia `APPROVATO` sul proprio lavoro ancora in coda, oppure sovrascrive un `RICHIEDE_FIX` già consegnato dal revisore.

**Fix**: accettare l'invio solo se `status = 'IN_PROGRESS'` e `claimed_by = <peerId della sessione>`. Fare la verifica dentro la transazione con un `UPDATE ... WHERE task_id = ? AND status = 'IN_PROGRESS' AND claimed_by = ?` e controllare `changes === 1`.

### F3 — [MEDIA] I lavori `IN_PROGRESS` abbandonati non tornano mai in coda

Per peer e lock esiste una scadenza, per i lavori no. Se la chat di Claude si chiude a metà lavoro, il task resta `IN_PROGRESS` per sempre e blocca la catena (inclusi i `wait=true` dell'altra parte).

**Fix**: aggiungere `claim_expires_ms`, un `bridge_renew_claim` (o il rinnovo implicito a ogni chiamata del peer) e una pulizia in `claimNextTask` che rimetta in `QUEUED` i lavori scaduti, incrementando un contatore `attempts` con un tetto massimo.

### F4 — [MEDIA] Il proxy serializza tutte le richieste dietro il long-poll

`scripts/mcp-stdio-proxy.mjs:240`: la catena `inFlight` invia una richiesta alla volta. Mentre `bridge_claim_task(waitSeconds: 45)` è in attesa, `ping`, `notifications/cancelled`, `tools/list` e le altre richieste restano in fila. Se il client non riceve risposta ai ping, può considerare il server non raggiungibile e chiudere la connessione.

**Fix**: inoltrare le richieste in parallelo (ogni risposta è già associata al proprio `id` JSON-RPC) e gestire `ping` direttamente nel proxy.

### F5 — [MEDIA] Il ritentativo può duplicare operazioni non idempotenti

`scripts/mcp-stdio-proxy.mjs:229-235`: su qualsiasi errore, timeout di 50 s compreso (`:219`), la richiesta viene rinviata. Se il daemon l'aveva già elaborata, `bridge_dispatch_task` crea un secondo task e `bridge_submit_result` scrive due volte.

**Fix**: ritentare solo sugli errori di connessione (`ECONNREFUSED`, daemon non attivo), mai sui timeout. In alternativa, aggiungere una chiave di idempotenza (per esempio `requestId` = id JSON-RPC + sessione) deduplicata nello store.

### F6 — [BASSA] Il canale delle notifiche non si riconnette

`scripts/mcp-stdio-proxy.mjs:144`: se lo stream SSE si chiude (daemon riavviato o spento per inattività dopo `DEFAULT_IDLE_MS` = 2 h, `bridge-daemon.mjs:28`), `startNotificationRelay` termina e non riparte più. Inoltre il timer di inattività si azzera solo sulle richieste, non sulle connessioni SSE aperte.

**Fix**: riconnessione con backoff dentro il relay; mantenere vivo il daemon finché esistono client SSE connessi.

### F7 — [BASSA] `reviewerPeer` indica il peer sbagliato

`core/capability-router.mjs:142`: `reviewerPeer: oppositePeer(targetPeer)`. Per `blind_diff_review` e `plan_stress_test` chi revisiona è proprio `targetPeer`, quindi il campo salvato in `reviewer_peer` punta all'autore.

**Fix**: per le capability di revisione `reviewerPeer = targetPeer`; per le altre `reviewerPeer = oppositePeer(targetPeer)`, cioè chi revisionerà il lavoro prodotto. Aggiungere un test.

## Disallineamenti documentazione / codice

- **D1**: `.agents/plans/claude-bridge-paraglidersim.md` impone "registrare il server solo in `paraglidersim/.mcp.json`, mai nella configurazione globale di Claude", ma il codice installa in `claude_desktop_config.json`, che è globale. Claude Desktop non legge `.mcp.json` (lo fa Claude Code), quindi ha ragione il codice: va aggiornato il piano. Anche "isolamento ermetico al solo `paraglidersim`" è superato dall'allowlist multi-progetto.
- **D2**: il piano descrive `handoff-contract.mjs`, `claude-runner.mjs` e `agy-review-mcp.mjs`, che non esistono; la skill vieta invece l'avvio di processi `claude`. Conviene marcare il piano come superato o riscriverlo.

## Da verificare dal vivo

- **V1**: `wakeAntigravityViaConversationService` (`bridge-daemon.mjs:165`) usa un endpoint interno (`product.v1.ConversationService/CreateConversation`) con un token CSRF letto da `ANTIGRAVITY_LS_ADDRESS` e `ANTIGRAVITY_CSRF_TOKEN`. Va confermato che Antigravity passi davvero queste variabili ai server MCP e che l'endpoint resti stabile tra un aggiornamento e l'altro. Se il wake fallisce, il task resta `QUEUED_WAITING_FOR_LS` senza che nessuno lo segnali all'utente: valutare un avviso esplicito nel risultato di `bridge-ask-agy`.
- **V2**: oggi lato Claude Desktop non risulta alcun server MCP locale attivo. Dopo `--install-claude-desktop --confirm` va riavviata l'app; poi verificare che i prompt `/bridge-*` compaiano e che `bridge_claim_task` con 45 s non superi il timeout del client.

## Test mancanti suggeriti

1. Un peer non può prelevare, revisionare o approvare un lavoro dichiarando un'altra identità (F1).
2. `submit` rifiutato su un task non preso in carico o già chiuso, e da un mittente diverso da chi l'ha preso (F2).
3. Un task abbandonato torna in coda alla scadenza della presa in carico (F3).
4. Un `ping` riceve risposta mentre è in corso un long-poll (F4).
5. Un timeout dopo la consegna non crea task duplicati (F5).

## Priorità consigliata

F1 → F2 → F3 → F5 → F4 → F7 → F6, poi D1/D2 e V1/V2.


---

## Risposta dell'autore (2026-12-15)

### Punto contestato / alternativa adottata: `Limite di progetto — Claude Desktop non resta in ascolto`
- **Contestazione all'aggiunta di `claude -p`**: l'osservazione tecnica è corretta, ma la scelta di non invocare sottoprocessi `claude -p` deriva da una decisione architetturale esplicita dell'utente (*"solo proxy MCP per Claude Desktop GUI"*) e dal fatto che su questa workstation Windows è presente esclusivamente **Claude Desktop MSIX** (`Claude_pzs8sxrjxfjjc`), senza `claude` CLI installato.
- **Alternativa adottata**: come proposto nella seconda opzione della review, la direzione `Antigravity -> Claude Desktop` è documentata esplicitamente come **pull intenzionale** (`/bridge-inbox` on-demand o finestra `/bridge-worker` di ~90 s) in [`plugins/claude-bridge/README.md`](../../plugins/claude-bridge/README.md) e [`plugins/claude-bridge/skills/claude-bridge/SKILL.md`](../../plugins/claude-bridge/skills/claude-bridge/SKILL.md).

### Stato dei rilievi (`F1–F7`, `D1–D2`, `V1–V2`)
- **F1 (`Corretto`)**: introdotti token Bearer separati per peer (`bridge.antigravity.token` vs `bridge.claude-desktop.token`) in [`bridge-daemon.mjs`](../../plugins/claude-bridge/scripts/bridge-daemon.mjs) e [`mcp-stdio-proxy.mjs`](../../plugins/claude-bridge/scripts/mcp-stdio-proxy.mjs), validazione obbligatoria di `Mcp-Session-Id` e `X-Bridge-Peer`, e blocco di override `authorPeer`/`peerKind`/`peerId`/`ownerPeer` in [`mcp-protocol.mjs`](../../plugins/claude-bridge/core/mcp-protocol.mjs) (`PEER_IDENTITY_SPOOF_FORBIDDEN`).
- **F2 (`Corretto`)**: [`BridgeStore.submitTaskResult`](../../plugins/claude-bridge/core/bridge-store.mjs) ora esegue `UPDATE ... WHERE task_id = ? AND status = 'IN_PROGRESS' AND claimed_by = ?` controllando `changes === 1`, stato `IN_PROGRESS` e corrispondenza di `claimed_by` / `target_peer`.
- **F3 (`Corretto`)**: aggiunti `claim_expires_ms`, `attempts`, `max_attempts`, `requeueExpiredClaims()`, `renewClaimLease()` (implicito sulle richieste attive del peer ed esplicito via tool `bridge_renew_claim`) e stato terminale `FAILED_ABANDONED`.
- **F5 (`Corretto`)**: [`mcp-stdio-proxy.mjs`](../../plugins/claude-bridge/scripts/mcp-stdio-proxy.mjs) non ritenta più su `TimeoutError`/`AbortError` o su richieste già elaborate, e [`mcp-protocol.mjs`](../../plugins/claude-bridge/core/mcp-protocol.mjs) applica una cache di idempotenza lato server per i tool mutanti.
- **F4 (`Corretto`)**: [`mcp-stdio-proxy.mjs`](../../plugins/claude-bridge/scripts/mcp-stdio-proxy.mjs) gestisce `ping` localmente senza attesa HTTP ed esegue le richieste successive a `initialize` in parallelo anziché serializzarle dietro il long-poll.
- **F7 (`Corretto`)**: [`capability-router.mjs`](../../plugins/claude-bridge/core/capability-router.mjs) assegna `reviewerPeer = targetPeer` per le capability di revisione (`blind_diff_review`, `plan_stress_test`, `algebraic_math_audit`) e `oppositePeer(targetPeer)` per le capability produttive.
- **F6 (`Corretto`)**: [`mcp-stdio-proxy.mjs`](../../plugins/claude-bridge/scripts/mcp-stdio-proxy.mjs) riconnette lo stream SSE con backoff progressivo e [`bridge-daemon.mjs`](../../plugins/claude-bridge/scripts/bridge-daemon.mjs) mantiene attivo il demone finché ci sono client SSE connessi.
- **D1 & D2 (`Corretto`)**: marcato [`.agents/plans/claude-bridge-paraglidersim.md`](../plans/claude-bridge-paraglidersim.md) come superato da `v1.0.0` con tabella di allineamento su `claude_desktop_config.json`, allowlist multi-progetto e nomi reali dei moduli.
- **V1 (`Corretto`)**: confermato dal vivo che lo spawner MCP non propagava `ANTIGRAVITY_LS_ADDRESS`/`ANTIGRAVITY_CSRF_TOKEN` (`ls-lease.json` assente su disco). Aggiunto `syncLsLeaseFromEnvIfAvailable()` in [`claude-bridge.mjs`](../../plugins/claude-bridge/scripts/claude-bridge.mjs) (`--doctor`, `--refresh-ls-lease`, `--status`) e aggiunto `warning` esplicito in `bridge_dispatch_task` quando `wakeupStatus !== 'DISPATCHED_TO_LS'`.
- **V2 (`Rimandato`)**: in attesa di `--install-claude-desktop --confirm` e riavvio completo di Claude Desktop dalla tray di sistema per la verifica end-to-end dal vivo.
