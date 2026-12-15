# Matrice di Stato delle Funzionalità (DESIDERATA)

Matrice di stato delle funzionalità, dei plugin e dei tool interni dell'ecosistema `antigravity-plugins`.
> **Governance anti-bloat**: tetto massimo **150 righe**; mantenere ogni cella `Note` entro **160 caratteri** (i dettagli risiedono in [WORKLOG.md](./WORKLOG.md) e `.agents/worklog.d/`).

---

## 1. Backlog Attivo & Funzionalità Pianificate

| Modulo / Funzionalità | Ambito | Stato | Note / Specifica di Riferimento (<= 160 char) |
| :--- | :---: | :---: | :--- |
| `claude-bridge`: Risveglio Claude Write Opt-In in Worktree (`--claude-wakeup-write`) | Plugin (`claude-bridge`) | `🔴 Prioritario` | Fase A: modifiche autonome di Claude solo in Git Worktree dedicato, blocco `git push` e review cieca ([roadmap](./.agents/plans/claude-bridge-roadmap.md)). |
| `claude-bridge`: Controlli No-Terminale, Multi-Worktree & Multi-Progetto | Plugin (`claude-bridge`) | `⚪ Pianificato` | Fasi B–D: gestione guidata wakeup/sessioni, task paralleli su worktree distinti e switch progetto fluido ([roadmap](./.agents/plans/claude-bridge-roadmap.md)). |
| Laboratorio Metodologico Notturno (`interaction-lab`) | Plugin (`mapek`) | `🔴 Prioritario` | `mapek` v1.2.0: slot `02:30`/`08:30`, replay `<= 6 KB`, SSOT padronanza e `0 B` inline ([piano](./.agents/plans/nightly-interaction-lab.md)). |
| Verifica Deriva `Piano <-> Diff` (`diff-triage --plan`) | Plugin (`engineering-workflow`) | `⚪ Pianificato` | Fase 1: confronto `0`-token tra percorsi in `.agents/plans/*.md` e `git diff` ([piano](./.agents/plans/sdlc-three-grafts.md)). |
| Regressione Automatica Trigger Skill (`skill-trigger-eval`) | Plugin (`skill-governance`) | `⚪ Pianificato` | Fase 2: ranking deterministico `BM25` su `SKILL.md` per bloccare skill mute post-refactor ([piano](./.agents/plans/sdlc-three-grafts.md)). |
| Bande di Controllo `1σ/2σ/3σ` (`metric-band-guard`) | Plugin (`execution-guard`) | `⚪ Pianificato` | Fase 3: guardia `0`-token a riposo, diagnosi `2σ` read-only e alert `3σ` su `gh-board-sync` ([piano](./.agents/plans/sdlc-three-grafts.md)). |

---

## 2. Funzionalità Completate & Consolidate

| Modulo / Funzionalità | Ambito | Stato | Note di Rilascio (<= 160 char) |
| :--- | :---: | :---: | :--- |
| `claude-bridge` (v1.0.0 + Chat v2, Wakeup & Mobile UX) | Plugin | `🟢 Completato` | Broker MCP, proxy MSIX, Dashboard LAN+QR, Chat v2, wakeup Claude, anti-scroll `100dvh`, sessioni `sha256` ([roadmap](./.agents/plans/claude-bridge-roadmap.md)). |
| Separazione `Author != Auditor` (`L2a`/`L2b`/`L2c`/`L3`) | Catalogo | `🟢 Completato` | Delega obbligatoria a revisore cieco nelle skill di audit e gate meccanico Stage 2B/2C con correlazione UUID 3-step ([ADR](./WORKLOG.md)). |
| `ab-bench` (v1.1.0) & `/discovery-loop` | Plugin | `🟢 Completato` | Pure-skill (`0 B` inline), core Pareto headless, 4 oracoli, uscita composita 5-condizioni, template `run_workflow` e pilota reale ([ADR](./WORKLOG.md)). |
| Snellimento Budget Inline (`48 KB`) & Anti-Mirroring | Catalogo | `🟢 Completato` | Ridotto peso inline del 32,7% (61,8->41,6 KB), tetto L3 48 KB, skill pure ab-bench/code-inspector e blocco self-mirroring ([ADR](./WORKLOG.md)). |
| Standard Ibrido `EN/IT` & Benchmark `/ab-bench` | Catalogo | `🟢 Completato` | Verdetto `GO` (`-21,6%` B, `+1` dito `S2`), 56 file migrati in `EN` logico + `IT` utente ([piano](./.agents/plans/hybrid-en-it-migration.md)). |
| `engineering-sobriety` (v1.1.0) | Plugin | `🟢 Completato` | Anti-hype, zero calchi, `anti-ricettoni` algebrico/comportamentale (`L3`), `L2c` e pre-hook ([README](./plugins/engineering-sobriety/README.md)). |
| `laws-of-ux` (v1.1.0) | Plugin | `🟢 Completato` | 30 leggi UX, Budget 60/40, Gerarchia 3s, Ricevuta Visiva a 4 Misure e `ux-outdoor-and-field-ergonomics` ([README](./plugins/laws-of-ux/README.md)). |
| `execution-guard` | Plugin | `🟢 Completato` | Watchdog anti-freeze, circuit breaker, timeout script e guardia mock API ([README](./plugins/execution-guard/README.md)). |
| `engineering-workflow` (v1.3.1) | Plugin | `🟢 Completato` | Git chirurgico, C#/xUnit, diff < 80ms, gate `Stop` 2 stadi e tetto 2-round `Blind Diff Critic` ([README](./plugins/engineering-workflow/README.md)). |
| `cognitive-persistence` (v1.6.0) | Plugin | `🟢 Completato` | Architettura 3+1, Kanban remoto, auto-distillazione skill `L1..L3` in `/memory-sync` e kit vocale ([README](./plugins/cognitive-persistence/README.md)). |
| `proactive-mentorship` (v1.3.0) | Plugin | `🟢 Completato` | Revisione preventiva prompt (`NOTE-003`), zero telemetria fittizia Cloud e discovery (`session-miner.mjs`). |
| `skill-governance` | Plugin | `🟢 Completato` | Two-phase token model, audit A-F e `skill-collision-check` automatico su `.checksum` ([README](./plugins/skill-governance/README.md)). |
| `telemetry-analytics` (v2.1.0) | Plugin | `🟢 Completato` | Backfill Desktop/Cloud (`39` sessioni), token per prompt (footer 3 valori con Contesto + dashboard) ed ETA ([README](./plugins/telemetry-analytics/README.md)). |
| `code-inspector` | Plugin | `🟢 Completato` | Modello IPO Esteso, `/how-its-made`, widget `<agent-embed>` dual-tab e sezioni `<details>` ([README](./plugins/code-inspector/README.md)). |
| `skizzo` (v1.7.0) | Plugin | `🟢 Completato` | Orchestrazione `2..4` domini via LLM, `Auto-Skizzo Silente` e regex universali anti-hardcoding ([README](./plugins/skizzo/README.md)). |
| `ab-bench` (v1.0.0) | Plugin | `🟢 Completato` | Sfida cieca A/B su 5 Dita (`/ab-bench`, `--skill`, `--stats`), sanitizer anti-bias, Rasoio di Occam e storico 5 MB ([README](./plugins/ab-bench/README.md)). |
| `human-governor` (v1.0.0) | Plugin | `🟢 Completato` | Guardia WIP (max 2), anti-thrashing, coprifuoco 22:30-07:00, hook `PreInvocation` e `/focus-audit` ([README](./plugins/human-governor/README.md)). |
| `pattern-harvester` (v1.1.0) | Plugin | `🟢 Completato` | Mining periodico multi-brain Desktop/Cloud con filtro anti-placeholder `task:*.log` ([README](./plugins/pattern-harvester/README.md)). |
| `mapek` (v1.1.0) | Plugin | `🟢 Completato` | Supervisore Desktop/Cloud, Agenti `L2c`, Mastery EMA e riconciliazione anti-oscillazione (`pruneCooldownDays: 60`) ([README](./plugins/mapek/README.md)). |
| `adaptive-router` (v1.4.0) | Plugin | `🟢 Completato` | LUT 6 archetipi Gemini/Claude 5.5, routing `PreToolUse` subagent/swarm e fallback quote `0%` ([README](./plugins/adaptive-router/README.md)). |
| `starter-plugin` | Template | `🟢 Completato` | Blueprint standard per nuovi plugin con manifest SemVer valido ([README](./templates/starter-plugin/README.md)). |
| Validatore statico (`scripts/validate.mjs`) | Tooling | `🟢 Completato` | Parser JSONC URI-safe, drift su `27` file built-in, subagent `browser`, igiene Markdown e tetti dei 4 file cognitivi. |
| Sync fisico globale (`scripts/sync-to-global.mjs`) | Tooling | `🟢 Completato` | Sincronizza plugin/skill, `config.json` e bootstrap Cloud permanente `~/.gemini/GEMINI.md` su `/shared/user/.gemini`. |
| Meta-skill `install-plugin` & `validate-plugins` | Tooling | `🟢 Completato` | Installazione guidata con audit collisioni e validazione interattiva (`.agents/skills/`). |
| Posizionamento Agentic Harness (`README.md`) | Docs | `🟢 Completato` | Documentazione ecosistema, bonifica zero-emoji e allineamento triade cognitiva. |

---

Legenda Stati: `🟢 Completato` | `🟡 In Lavorazione` | `🔴 Prioritario` | `⚪ Pianificato`
