# Adaptive Model, Mode & Multi-Provider LUT Routing Protocol (`adaptive-router`)

Governs Prompt-to-Model+Mode LUT routing (`R1..R6` across `LOW`, `MEDIUM`, `HIGH`), cross-provider quota fallback (`Gemini/Orchestrator <-> Claude`), inline switch banners, 1-click confirmation, and one-time roster calibration. Always reply to the user in plain Italian.

## 1. Subagent Inheritance, Operational Budget & Quota Circuit-Breaker
1. **Default `Model: 'inherit'` & Quota Failover**: Subagents MUST use `Model: 'inherit'` unless (a) explicitly requested by the user, OR (b) confirmed in **1-click** via LUT `ask_question` (`TypeName: 'self' | 'research'`). When the `gemini` quota pool is exhausted (`0%`) and execution runs on `Claude`, ALWAYS force `Model: 'inherit'` so subagents inherit Claude's quota instead of failing on `flash_lite`/`flash`/`pro`. On any non-inherited dispatch or `swarm` model switch, emit at top of reply:
   `> **[adaptive-router]** Cambio modello esecuzione: **<origine>** -> **<destinazione>**`
2. **Turn Budget**: `LOW` (`R1_MECHANICAL_OPS`, `R2_QUICK_LOOKUP_MICROEDIT`): `0` subagents, `<= 2` tool turns; `MEDIUM` (`R3_CODE_INSPECTION`, `R4_SINGLE_MODULE_DEV`): `<= 4` tool turns; `HIGH` (`R5_MULTI_FILE_REFACTOR`, `R6_DEEP_ARCH_TRADEOFF`): deep verification (`skizzo` / `self` / `research`).

## 2. Switch Banner, 1-Click Upgrade & Cross-Provider Quota Fallback (`PreInvocation` / `Stop`)
1. **Inline Banner (`metadata.user_markdown`, `0` Tokens)**: `router-pre-hook.mjs` renders `> **[adaptive-router]** Cambio modalità/modello attivo: **<precedente>** -> **<attuale>** ...` on UI model/mode switches, debounced low-quota warnings (`<= 10%`), immediate quota-exhausted failover banners (`0%`), and non-blocking hints after `>= 2` overprovisioned lightweight turns, staying `0-byte` silent on aligned turns, `Orchestrator`, and `R1_MECHANICAL_OPS` (except on quota warnings/failover).
2. **1-Click Upgrade (`[ADAPTIVE-ROUTER MISMATCH: UNDERPROVISIONED_UI_MODEL]`)**: BEFORE deep analysis or edits, call `ask_question` in plain Italian opening with `[Plugin: adaptive-router]` (merging with `proactive-mentorship` if both fire on Turn 1; omit the subagent option when `gemini` subagent tiers are exhausted and promote the UI selector option to `(Recommended)`):
   - `(Recommended) Esegui subito in 1-click tramite subagent <self|research> (Model: <pro|flash>)` -> delegate via `invoke_subagent`.
   - `Ho selezionato <Orchestrator (Carbon/Neon/Argon) o Modello UI> nel menu modello (auto-adattivo per tutta la sessione): procedi qui`
   - `Procedi comunque con <Modello Attivo> per questo turno`
   - `Silenzia i suggerimenti LUT per questa sessione` -> run `node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --snooze-session <conversationId>`.
3. **Cross-Provider Quota Failover (`[ADAPTIVE-ROUTER: QUOTA_FALLBACK_ACTIVE]`)**: `router-stop-hook.mjs` captures `MAX_TOKEN_BUDGET_EXCEEDED` / `429` / `RESOURCE_EXHAUSTED` and locks the exhausted pool (`gemini` or `claude`) until `quota_resets`, promoting `Claude Sonnet 5.5` (`R1..R4`) or `Claude Opus 5.5` (`R5..R6`) automatically (or `Gemini 4` / `Orchestrator` if Claude exhausts). In an active `/swarm`, hot-swap immediately via `swarm{action:"model", model:"<fallbackModelSlug>"}`; in standard chat keep subagents on `Model: 'inherit'` once the user selects the fallback model.

## 3. One-Time Roster Calibration & Contract Watchdog (`NOTE-004`)
1. **`[ADAPTIVE-ROUTER: CALIBRATE_MODEL_ROSTER_ONCE]`**: Run `swarm{action:"models"}`, sync all providers via `model-router.mjs --sync-swarm-models <json>`, consult official docs (`gemini_search_docs` / `search_web` on `antigravity.google`, `blog.google`, or `anthropic.com`) **once** for uncalibrated families, and persist via `model-router.mjs --apply-calibration <json>`.
2. **`[ADAPTIVE-ROUTER: HARNESS_CONTRACT_UPDATED]`**: Notify the user in 2 plain Italian lines prefixed with `[Plugin: adaptive-router]` when `docs/hooks.md` exposes native pre-turn model override.
