---
name: model-router
description: >-
  Use this skill when the user invokes /model-router or asks to inspect, simulate,
  or calibrate the 6-archetype Prompt-to-Model LUT (LOW, MEDIUM, HIGH), Gemini/Orchestrator/Claude models, and cross-provider quota fallback.
---

# Adaptive Model, Mode & Multi-Provider LUT Router Runbook (`/model-router`)

## Step 1 — Operational Goal

Classify every user prompt in `< 0.5 ms` across the 6-archetype LUT (`R1_MECHANICAL_OPS` .. `R6_DEEP_ARCH_TRADEOFF`), maintain the multi-provider Gemini/Orchestrator/Claude capability and quota registry (`~/.gemini/antigravity/analytics/model-capabilities.json`), automatically fail over across independent quota pools (`Gemini <-> Claude`) when tokens run out, and perform one-time official-documentation calibration whenever the available model roster changes. Always reply to the user in plain Italian.

---

## Step 2 — CLI Execution Modes

When the user invokes `/model-router` (or when `[ADAPTIVE-ROUTER: CALIBRATE_MODEL_ROSTER_ONCE]` triggers), run [`model-router.mjs`](../../scripts/model-router.mjs):

1. **Inspect the 6-Archetype Multi-Provider LUT (`/model-router --lut` or `/model-router`)**:
   ```bash
   node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --lut
   ```
   Renders live quota pools (`gemini` vs `claude`), calibrated roles across Gemini 4, Orchestrator, and Claude (`Claude Opus 5.5`, `Claude Sonnet 5.5`), and the `R1..R6` Prompt-to-Model+Fallback matrix.

2. **Inspect Empirical Registry, Quota Pools & Harness Watchdog (`/model-router --status`)**:
   ```bash
   node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --status
   ```
   Displays registered model variants, explicit mode locks, live quota pool states (`OK`, `LOW_WARNING`, `EXHAUSTED`), sample counts, and `PreInvocation` contract hash status (`NOTE-004`).

3. **Sync Live Runtime Roster & Apply Official-Docs Calibration (`una tantum`)**:
   - Call `swarm{action:"models"}` to obtain `{ models, display_names, quotas }` across both Gemini and Claude pools.
   - Sync the unified multi-provider roster (`providerFilter: 'all'`):
     ```bash
     node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --sync-swarm-models <swarm-json-file>
     ```
   - If `uncalibratedFamilies` is non-empty, consult official documentation (`gemini_search_docs` MCP and `search_web` on `antigravity.google`, `blog.google`, or `anthropic.com`) once to determine each new family's architectural role (`FAST_EXECUTION`, `EFFICIENT_CODING`, `FRONTIER_HEAVYWEIGHT`, `DYNAMIC_ORCHESTRATOR`), then persist:
     ```bash
     node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --apply-calibration <calibration-json-file>
     ```

4. **Simulate Prompt Routing, Session Snooze & Quota Failover Override**:
   ```bash
   node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --prompt "<prompt text>" --ui-model "<active-model>"
   node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --snooze-session "<conversationId>"
   node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --mark-quota-exhausted <gemini|claude>
   node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --clear-quota-exhausted [gemini|claude|all]
   ```

---

## Step 3 — 6-Archetype Multi-Provider LUT & Cross-Provider Fallback (`Gemini <-> Claude`)

1. **`R1_MECHANICAL_OPS` (`LOW`)**: Git, test runners, `/memory-sync`, `"sì"`, `"procedi"` -> Primary `Gemini 4 Hydrogen (Low)` · Fallback Claude `Claude Sonnet 5.5 (Low)` (`claude-sonnet-5-5-low`).
2. **`R2_QUICK_LOOKUP_MICROEDIT` (`LOW`)**: File lookups, typos, renames -> Primary `Gemini 4 Hydrogen (Low)` · Fallback Claude `Claude Sonnet 5.5 (Low)` (`claude-sonnet-5-5-low`).
3. **`R3_CODE_INSPECTION` (`MEDIUM`)**: `/how-its-made`, read-only flow explanations -> Primary `Gemini 4 Neon (Medium)` · Fallback Claude `Claude Sonnet 5.5 (Medium)` (`claude-sonnet-5-5-medium`).
4. **`R4_SINGLE_MODULE_DEV` (`MEDIUM`)**: Feature, bugfix, or unit test in `1–2` files -> Primary `Gemini 4 Neon (Medium)` (alt `Orchestrator (Neon)`) · Fallback Claude `Claude Sonnet 5.5 (Medium)` (`claude-sonnet-5-5-medium`, alt `Claude Opus 5.5 (Medium)`).
5. **`R5_MULTI_FILE_REFACTOR` (`HIGH`)**: Multi-file refactoring (`>= 3` files) -> Primary `Orchestrator (Carbon)` (alt `Orchestrator (Neon)`) · Fallback Claude `Claude Opus 5.5 (High)` (`claude-opus-5-5-high`, alt `Claude Sonnet 5.5 (High)`).
6. **`R6_DEEP_ARCH_TRADEOFF` (`HIGH`)**: Audits, architectural plans, multi-domain trade-offs -> Primary `Gemini 4 Carbon (High)` (alt `Gemini 4 Neon (High)`) · Fallback Claude `Claude Opus 5.5 (High)` (`claude-opus-5-5-high`).

---

## Step 4 — Quota Exhaustion Failover Policies & Orchestrator Guidance

1. **Automatic Quota Failover (`gemini` <-> `claude`)**:
   - **Preventive Warning (`<= 10%`)**: `router-pre-hook.mjs` emits a debounced `0-token` inline `user_markdown` banner naming the exact `Claude` (or `Gemini`) fallback for the active archetype before tokens hit `0%`.
   - **Hard Exhaustion (`0%` or `Stop` Hook `MAX_TOKEN_BUDGET_EXCEEDED` / `429`)**: `router-stop-hook.mjs` marks the exhausted provider pool until `quota_resets`; `resolveLutRoute` promotes the opposite provider's model as `recommendedUiModel`, forces `Model: 'inherit'` on `invoke_subagent` when `gemini` is exhausted, and triggers `swarm{action:"model", model:"<fallbackModelSlug>"}` in active `/swarm` sessions.
2. **Orchestrator Zero-Noise Invariant & `PreToolUse` Dispatch**: When `Orchestrator (Carbon/Neon/Argon)` (or `Plan -> Execute` via `exit_plan_mode`) is active and the `gemini` pool has remaining quota (`> 0%`), ALWAYS emit `switchAction: 'NONE'` across `R1..R6` while `router-pre-tool-hook.mjs` (`PreToolUse`) dynamically routes `invoke_subagent` (`flash_lite`/`flash`/`pro`) and `swarm` workers via the calibrated `R1..R6` LUT; if the `gemini` pool hits `0%` or `Claude` is active, it rewrites `invoke_subagent` to `Model: 'inherit'` and fails over `swarm` targets to `Claude`.

---

## Step 5 — Semantic Drill-Down Presentation (`L0 -> L1`)

Present `/model-router` output in plain Italian starting at `L0` with calibration status, live quota pools, and active model alignment, placing the full `R1..R6` LUT matrix and empirical telemetry inside closed `<details>` drawers (`L1`/`L2`) with a mandatory blank line after `</summary>`.
