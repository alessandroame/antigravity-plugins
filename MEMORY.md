# Vincoli Stabili & Lezioni Apprese (MEMORY)

Registro distillato per dominio dei vincoli architetturali e delle particolarità del runtime di Google Antigravity per `antigravity-plugins`.
> **Governance anti-bloat**: tetto massimo **200 righe** e **16 KB**. Vietato l'append cronologico numerato: aggiornare le sezioni *in-place* sostituendo le regole superate. Le regole verificabili via codice risiedono in [`scripts/validate.mjs`](./scripts/validate.mjs).

---

## 1. Architettura Plugin, Regole & Skill Loader

- **Purezza Markdown delle Regole (`rules/AGENTS.md <= 6.000 B`), Tetto Aggregato `48 KB` (`defaultRulesBudget`), Standard Ibrido `EN/IT` e Skill Pure**:
  - *Insidia*: Inserire frontmatter YAML (`---`) in `plugins/*/rules/AGENTS.md` impedisce l'iniezione inline; mantenere `rules/AGENTS.md` su plugin dormienti/slash-only (`ab-bench`, `code-inspector`) o superare `~48 KB` complessivi tra plugin attivi e `~/.gemini/GEMINI.md` satura il `defaultRulesBudget` nativo (`20.000` token, `~2.8–3.0 B/token`), causando l'espulsione di `GEMINI.md` o delle regole di progetto.
  - *Regola*: Mantenere `plugins/*/rules/AGENTS.md` solo sui protocolli realmente `Always-On` (`<= 6.000 B` ciascuno e `<= 48.000 B` aggregati inclusa `GEMINI.md` in `MAX_AGGREGATE_INLINE_RULES_BYTES`), lasciare i comandi su richiesta nei soli `SKILL.md`, applicare lo **Standard Ibrido `EN/IT`** e delegare a `engineering-sobriety` l'igiene `<details>` senza duplicarla.
- **Frontmatter Obbligatorio delle Skill (`skills/<name>/SKILL.md`) e Igiene Catalogo Globale**:
  - *Insidia*: Skill prive di `name`/`description` non vengono indicizzate; lasciare skill inutilizzate in `~/.gemini/config/skills/` o `description > 250` char brucia migliaia di token ad ogni turno.
  - *Regola*: Includere sempre `name` (`kebab-case`) e `description` (`80–250` char con `Use this skill when...`), e archiviare fuori da `~/.gemini/config/skills/` le skill di domini non attivi.
- **Vincoli Manifest (`plugin.json`), Supervisore `mapek` (`Human-Gated` & Anti-Oscillazione), `[Plugin: <nome>]` in `ask_question` e Subagent `L2c`**:
  - *Insidia*: Auto-applicare regole dedotte dai log bypassa il consenso; `ask_question` appare prima del testo, quindi omettere plugin/file genera domande anonime; senza cooldown su `PRUNED`, ritiro di `existingPending` obsoleti e `minPostAdoptionFrictionSessions: 2`, `mapek` oscilla tra creazione e rimozione (`PRUNE` bloccati anche su artefatti `VALIDATED`). In `validate.mjs` liste YAML senza array diventano `""` e `*/` chiude i JSDoc.
  - *Regola*: Usare versione `X.Y.Z`, consenso `--confirm-user-approval` in `mapek.mjs`, `pruneCooldownDays: 60` + ritiro proposte non confermate + `>= 2` episodi post-adozione in [`mastery-ledger.mjs`](./plugins/mapek/core/mastery-ledger.mjs), aprire ogni `ask_question` di plugin con `[Plugin: <nome>]` citando il file esatto (`userFacingQuestionIt`) e validare `plugins/*/agents/*.md` in `scripts/validate.mjs`.
- **Divieto di Directory Junctions, Guardia Anti-Self-Mirroring (`isCanonicalCatalogRepoRoot`) & Pulizia Skill Disabilitate**:
  - *Insidia*: Il Language Server su Windows ignora le NTFS Junctions (`d----l`), i path utente cablati non sono portabili, e copiare `scripts/` in `~/.gemini/config/scripts/` faceva sì che `resolve(scriptDir, '..', '..', '..')` scambiasse `~/.gemini/config` per il repo canonico, riversando `127` skill di plugin disabilitati (`science`, `data-agent-kit-plugin`, `flutter`, `firebase`) in `~/.gemini/skills/` e gonfiando `GEMINI.md` a `12,9 KB`.
  - *Regola*: [`scripts/sync-to-global.mjs`](./scripts/sync-to-global.mjs), [`eta-injector.mjs`](./plugins/telemetry-analytics/scripts/eta-injector.mjs) e [`session-miner.mjs`](./plugins/proactive-mentorship/scripts/session-miner.mjs) verificano `package.json` (`antigravity-plugins`) rifiutando ogni percorso sotto `/.gemini/config`, potano da `~/.gemini/skills/` le skill dei plugin disabilitati preservando quelle standalone e vietano `HARDCODED_USER_PATH` in `validate.mjs`.
- **Modalità `Auto-Skizzo Silente` (`AUTO`), Orchestrazione Multi-Dominio (`2..4` Agenti) e `Anti-Example Hardcoding`**:
  - *Insidia*: Cablare solo 2 ruoli fissi o trasformare in regex gli esempi dell'utente (*overfitting*) irrigidisce `/skizzo`; mettere `3–4` agenti sulle colonne in chat (`~600px`) genera tabelle illeggibili.
  - *Regola*: Partire in `SKIZZO = AUTO` (`triage.mjs`: `silentFastPass: true` sui turni diretti, escalation su `score >= 4`), delegare all'LLM scoperta e ranking dei domini (`rankAndCapDomains`, cap `2..4`) esponendo la matrice in `<details>` a **4 colonne fisse con i domini sulle righe**, e vietare il cablaggio degli esempi utente (`skill-governance/rules/AGENTS.md`).
- **Routing LUT `adaptive-router` (`v1.4.0`), Dispatch `PreToolUse` (`{"decision":"allow"}`), Guardiano `.checksum` & Parser JSONC (`validate.mjs`)**:
  - *Insidia*: In `PreToolUse` (`hooks.md`) restituire `{}` equivale a `deny` e blocca `invoke_subagent`; `flash_lite`/`flash`/`pro` usano il pool Gemini anche su UI Claude; `Plan -> Execute` scrive nei log i leg interni anziché `Orchestrator`; in `validate.mjs` rimuovere `//.*$` senza ignorare le stringhe JSON tronca `"sidecar://"` in `builtin-baseline.json` silenziando gli avvisi post-update.
  - *Regola*: Emettere sempre `{"decision":"allow"}` sui passthrough di `router-pre-tool-hook.mjs` (`invoke_subagent|swarm`, `detectOrchestratorContext` nel turno attivo, `Model: 'inherit'` su Gemini `0%` o Claude), armare `pendingBuiltinCollisionCheck` (`POST_UPDATE_COLLISION_CHECK`) in `router-pre-hook.mjs` quando `.checksum` diverge da `builtin-baseline.json` e usare lo scanner JSONC string-aware in `scripts/validate.mjs`.
- **Orchestrazione `/discovery-loop` (`ab-bench` v1.1.0, `0 B` Inline), Uscita Composita & Template `run_workflow`**:
  - *Insidia*: Usare il solo tempo di orologio (`>= 60m`) spreca token quando gli oracoli convergono prima; un errore di un singolo `agent(...)` dentro `parallel()` cancella gli altri worktree; `ast.parse()` rifiuta `await` top-level nei template `run_workflow`.
  - *Regola*: Governare l'uscita con la politica composita a 5 condizioni `OR` (`evaluateStopCondition` in `core/discovery-engine.mjs`: `WALL_CLOCK_CAP`, `RESOURCE_BUDGET_REACHED`, `TARGET_SATISFICED`, `YIELD_COLLAPSE`, `PARETO_CONVERGED`), avvolgere ogni `agent(...)` in `parallel()` con `try/except` (`safe_run_agent`), e verificare la sintassi Python con `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT`.

---

## 2. Parsing Transcript, Cloud VM Symlinks, Windows NTFS & Connect-RPC

- **Bootstrap Cloud Permanente (`~/.gemini/GEMINI.md`), Fast-Path FUSE (`size+mtimeMs`), Taglio Round-Trip `LOW` e Discovery Sessioni**:
  - *Insidia*: Sulle VM Cloud (`jetski`) il runtime inietta solo `~/.gemini/GEMINI.md`; rileggere tutti i file su FUSE `/shared/user/.gemini` manda in timeout il sync; lanciare `triage.mjs` + `model-router.mjs` separati sui turni `LOW` raddoppia i token; iniettare fallback sintetici (`task:task-N.log` o `token_usage: 18000`) avvelena `pattern-harvester` e `adaptive-router`.
  - *Regola*: [`sync-to-global.mjs`](./scripts/sync-to-global.mjs) salta la lettura FUSE se `size + mtimeMs` combaciano e compila `~/.gemini/GEMINI.md` con `0` round-trip extra sui turni `LOW`; [`session-miner.mjs`](./plugins/proactive-mentorship/scripts/session-miner.mjs) e [`harvester-engine.mjs`](./plugins/pattern-harvester/core/harvester-engine.mjs) registrano solo comandi e token reali (filtrando `task:*.log`).
- **Normalizzazione Percorsi e Argomenti Doppiamente Quotati in `transcript.jsonl` (`pattern-harvester`, `telemetry-analytics`)**:
  - *Insidia*: Gli argomenti tool su Windows contengono backslash raddoppiati e valori stringa doppiamente quotati (`"\"node ...\""`), per cui sostituire `"[^"]*"` prima dell'unwrapping collassa il comando in `"<str>"`.
  - *Regola*: Usare `unwrapTranscriptString` prima di `normalizeCommandSkeleton`, richiedere almeno un token operativo strutturato negli n-grammi RLE (`extractToolChainNgrams`) e assegnare `scriptBonus = 0.75` (`ALREADY_COVERED`) agli script già censiti nel catalogo (`evaluateCatalogOverlap`).
- **Rilevamento Conversazione Attiva su NTFS (`transcript.jsonl` mtime) e Ridenominazione `ConversationService` / Connect-RPC (`set-chat-title.mjs`)**:
  - *Insidia*: Su NTFS l'`mtime` di `brain/<id>` non segue `transcript.jsonl`, e Antigravity Desktop inietta ora `ANTIGRAVITY_CONVERSATION_ID` insieme a `ANTIGRAVITY_LS_ADDRESS` (per cui testare `ANTIGRAVITY_CONVERSATION_ID` come proxy Cloud creava falsi `.chat-title.json` sotto `~/.gemini/jetski/brain` in caso di errore HTTP).
  - *Regola*: Invocare in via primaria `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/UpdateConversation` (`x-antigravity-csrf-token`, validando rigorosamente `host:port` e `[ipv6]:port`) con fallback su `UpdateConversationAnnotations`, confinando lo stub Cloud a `!officialLsAddr && existsSync(cloudBrainDir)`.
- **Broker `claude-bridge` (`Claude-Data` MSIX 19.x, `ls-lease.json` & LAN Isolata)**:
  - *Insidia*: Claude Desktop 19.x MSIX usa `%LOCALAPPDATA%\Claude-Data\claude_*` e `claude.exe` embedded per Code; lo spawner MCP non eredita `ANTIGRAVITY_LS_ADDRESS`; esporre `/mcp` su `0.0.0.0` espone gli agenti alla LAN.
  - *Regola*: Preferire `Claude-Data` (saltando tombstone `.user-data-left*`), registrare Chat + `claude.exe mcp add-json --scope user`, persistere `ls-lease.json` (`0600`) e isolare la LAN su un listener solo-dashboard RFC1918 con `Host` check `421` (`bridge-daemon.mjs`).

---

## 3. Ergonomia Chat (~600px), Collaudo Visivo UI & Flussi

- **Piramide `Semantic Drill-Down` (`L0 -> L1 -> L2`), Riga Vuota dopo `</summary>` e Igiene CommonMark/LaTeX**:
  - *Insidia*: Incollare codice subito dopo `</summary>` disattiva il parser Markdown; annidare backtick escapati, asterischi nei code span o formule LaTeX (`$\le ...$`) rompe il rendering in chat.
  - *Regola*: Sopra le 8 righe usare `L0` auto-sufficiente (zero sigle opache) + `2..4` sezioni espandibili `L1` + eventuale prova `L2` (max profondità `2`, `0..2` spazi prima di `<details>`, riga vuota dopo `</summary>` e prima di `<details>` `L2`), testo Unicode (`<=`, `>=`, `->`) e backtick singoli puliti (`validateMarkdownHygiene`).
- **Divieto di `flowchart LR` e Selettore Dual-Tab (`code-inspector`)**:
  - *Insidia*: Nella colonna di chat (~600px), i grafi `flowchart LR` con >= 4 nodi scalano il testo a dimensioni illeggibili.
  - *Regola*: Usare il widget `<agent-embed>` dual-tab (`Albero Testuale` a spina verticale max 65 char + `Grafico a Blocchi`) o `flowchart TD` con etichette <= 28 char.
- **Collaudo Browser Gate 4 (`ui-geometry-probe.js`), Sonda SVG Anti-Collisione e Ricevuta a 4 Misure**:
  - *Insidia*: I test Node.js non verificano il layout CSS né le collisioni `<text>`/cursore negli SVG; guardare uno screenshot "a occhio" porta a bias di autoconferma, mentre non sincronizzare `plugins/*/agents/*.md` in `~/.gemini/agents/` rende invisibili i subagenti `L2c` globali.
  - *Regola*: Per ogni modifica UI/grafici eseguire su `360x800` e `1280x800` [`ui-geometry-probe.js`](./plugins/engineering-workflow/skills/shift-left-governance/scripts/ui-geometry-probe.js) (inclusi `SVG_TEXT_OVERLAP`, `SVG_CURSOR_COLLISION` `< 18px` e `CHART_OVER_BOXING`), sincronizzare `agents/*.md` tramite [`sync-to-global.mjs`](./scripts/sync-to-global.mjs) e riportare la **Ricevuta a 4 Misure**, applicando **0 modifiche** se già conforme.
- **Test Discovery, Guardia Tampering, `anti-ricettoni` & Tetto `2`-Round `Blind Diff Critic` (`engineering-workflow` `v1.3.1`, `engineering-sobriety`)**:
  - *Insidia*: `git diff` multi-repo o argomenti troncati ingannano il gate `Stop`; dopo `RICHIEDE_FIX`, `stageKey` cambia ad ogni edit causando loop infiniti di `Blind Diff Critic`, mentre `manage_subagents` `kill`/`kill_all` lasciava `pendingSubagentIds` sporco e silenzioso al secondo `Stop`.
  - *Regola*: Usare `resolveTurnCommandOutcomes`, `extractEditOperations`, `analyzeTranscriptRetryLoops` e `verifyIndependentAuditInTranscript` con `MAX_BLIND_AUDIT_ROUNDS_PER_TURN = 2` (solo round separati da reali mutazioni via `isTurnMutationStep`, ignorando critic pre-edit), ripulire `extractKilledSubagentUuids` (`:kN` in `stageKey`) mantenendo Stage 1 obbligatorio dopo il Round 2.
- **Sobrietà Lessicale e Bando Calchi Inglesi (`engineering-sobriety`)**:
  - *Insidia*: Calchi letterali (`cassetti`, `ondate`, `oracoli deterministici`) degradano la prosa IT.
  - *Regola*: Usare termini italiani o tecnici naturali (`sezioni espandibili`, `cicli di prova`, `test automatici`) come da [`AGENTS.md`](./plugins/engineering-sobriety/rules/AGENTS.md).

---

## 4. Telemetria Ibrida, Session Backfill & Visibilità Stime ETA (`telemetry-analytics`)

- **Silenzio `PreInvocation` (`eta-injector.mjs`), Footer Token a 3 Valori e Calcolo Contesto**:
  - *Insidia*: Restituire `ephemeralMessage` in `PreInvocation` genera rumore UI; calcolare `Elapsed` da `lastUserInputMs` include le pause utente su `ask_question`; nei `PLANNER_RESPONSE` `input_tokens` esclude la cache.
  - *Regola*: `eta-injector.mjs` emette `{}\n` sottraendo le pause `ask_question` in `.eta_<id>.json`; `session-backfill.mjs` calcola il picco contesto come `max(input_tokens + cache_read_tokens)` (`promptsBreakdown[]`, schema `v3`). A fine risposta emettere solo `> Prompt #<N>: <in> in / <out> out · Contesto: <ctxPct>% (<ctx>)` (su `1M`).
- **Classificazione Chat Umane vs Subagent e Supporto `read_file` (`session-backfill.mjs`, `collector.mjs`)**:
  - *Insidia*: I messaggi di ritorno dei subagent inseriscono marker `Skill Attive (Alpha...)` negli step `> 0` della chat padre; inoltre il runtime moderno usa `read_file` (`args.Path`) anziché `view_file`.
  - *Regola*: Determinare `isSubagent` esclusivamente sul primo step (`step 0` / `userPromptsCount === 1`) ed estrarre i path skill sia da `read_file` sia da `view_file`.
- **Visibilità Persistente dell'ETA (`【🟢/🟡/🔴 ETA tot ~Ns】`), Finalizzazione `Stop` e Rotazione Storage**:
  - *Insidia*: `toolAction` dura < 1s, i `read_file` collassano in `Explored N files >`, su `Stop` (`--finalize`) `newSteps.length` è `0` e in `analytics/` si accumulano `.cursor_*` ed `events.ndjson`.
  - *Regola*: Emettere `【🟢/🟡/🔴 ETA tot ~Ns】` entro il 2° turno in `toolSummary` del primo tool operativo visibile (`edit_file`, `write_file`, `run_command`); in `collector.mjs` processare `etaOutcome` su `isFinalize`, eliminare `.cursor_*`/`.eta_*` > 7gg e ruotare `events.ndjson` oltre `5 MB`.

---

## 5. Continuità Cognitiva, Kanban Remoto & Governance Anti-Bloat (`cognitive-persistence`)

- **Isolamento In-Flight (`/take-note`) vs Analisi Differita (`/review-notes`)**:
  - *Insidia*: Ispezionare il codice durante `/take-note` inquina il contesto del task attivo e analizza file in mutazione.
  - *Regola*: Durante `/take-note` toccare solo `NOTES.md` (e leggere `DESIDERATA.md`), rimandando l'ispezione del codice a `/review-notes`.
- **Tetti in Righe e Byte dei 4 File Canonici (`MEMORY <= 16 KB`, `WORKLOG <= 20 KB`, `DESIDERATA <= 150 righe`, `NOTES <= 120 righe`) e Filtro WIP**:
  - *Insidia*: Righe da 350+ char gonfiano `MEMORY.md` e `WORKLOG.md` oltre 16–20 KB pur restando sotto il limite righe; contare i subagent in `governor-hook.mjs` genera falsi positivi `WIP`.
  - *Regola*: Imporre i tetti in righe e byte (`validate.mjs --all`) e filtrare i subagent in `governor-hook.mjs` tramite `isHumanConversationTranscript(tPath)`.
- **Kanban Remoto Multi-Progetto, Sidecar `.agents/board-state.json` e Worktree Junctions (`board-engine.mjs`)**:
  - *Insidia*: Percorsi `@file` lunghi sforano i 160 char in `DESIDERATA.md`; `git worktree add` non copia `node_modules`/`.venv`; GitHub Mobile ignora `?title=`/`?body=` su `issues/new`.
  - *Regola*: Salvare `verifiedTouchSet` e lock in `.agents/board-state.json` (`mergeDesiderataWithSidecar`), collegare `node_modules`/`.venv` via junction (`linkWorktreeDependencies`) e usare su Gemini Live il blocco Copia 1-Tap o Function Calling API (`buildIssueFromVoicePayload`).
