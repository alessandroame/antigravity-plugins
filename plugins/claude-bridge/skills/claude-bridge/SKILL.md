---
name: claude-bridge
description: >-
  Use this skill when the user invokes /claude-bridge or asks to connect
  Antigravity with Claude Desktop via MCP, authorize workspaces, run
  cross-system blind reviews, or open the bridge board.
---

# Claude Bridge Cross-Agent MCP Broker (`/claude-bridge`)

## Step 1 — Diagnostics & Multi-Project Workspace Allowlist

1. Keep `0 B` in `rules/AGENTS.md` (pure-skill + MCP plugin) and rely exclusively on the local Broker (`node:sqlite` WAL + Streamable HTTP / `stdio` proxy). Never spawn `claude` CLI subprocesses.
2. Always run `--doctor` first when inspecting or bootstrapping a workstation:
   ```bash
   node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --doctor
   ```
3. Manage the explicit multi-project repository allowlist (never register sensitive directories such as `~/.claude`, `~/.gemini/config/config.json`, `.ssh`, or `.env` files):
   ```bash
   node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --allow-workspace "<repo-path>" --label "<name>"
   node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --list-workspaces
   node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --remove-workspace "<repo-path>"
   ```

---

## Step 2 — Claude Desktop GUI Setup (MSIX & Win32)

1. Detect the active Claude Desktop configuration path automatically (Windows Store MSIX under `%LOCALAPPDATA%/Packages/Claude_*/LocalCache/Roaming/Claude/claude_desktop_config.json`, Win32 `%APPDATA%/Claude/claude_desktop_config.json`, macOS, or Linux).
2. Preview changes with `--dry-run` first, and obtain explicit user confirmation before writing with `--confirm` (which preserves existing `mcpServers` entries and writes a timestamped `.bak` copy):
   ```bash
   node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --install-claude-desktop --dry-run
   node ~/.gemini/config/plugins/claude-bridge/scripts/claude-bridge.mjs --install-claude-desktop --confirm
   ```

---

## Step 3 — Capability Routing & Cross-System Blind Review

1. Route each task to the optimal agent while enforcing `Author != Auditor`, `correlationDepth <= 2`, and `round <= 2`:
   - **Antigravity**: full-repo `1M` scans (`repo_scan_1m` producing a `<= 12 KB` Context Pack), live browser & DOM/SVG probes (`browser_ui_probe`), parallel `/skizzo` arbitration (`multi_agent_arbitration`), and algebraic first-principles checks (`algebraic_math_audit`).
   - **Claude Desktop**: focused algorithm/solver/parser changes inside an isolated worktree (`surgical_worktree_code`) and independent blind code/plan reviews (`blind_diff_review`, `plan_stress_test`).
2. Before modifying files in a shared repository, acquire an exclusive Single-Writer lock via `bridge_lock_worktree(action: "acquire", ...)` (peer identity is bound automatically to the authenticated Bearer token and `Mcp-Session-Id` — never pass manual identity overrides).
3. When dispatching a blind review via `bridge_dispatch_task`, keep `blindMode: true` so author conversation history and intermediate attempt logs are omitted; inspect clean artifacts via `bridge://tasks/<taskId>/contract` and `bridge://tasks/<taskId>/diff`.
4. Note the asymmetric activation contract: `Claude Desktop -> Antigravity` uses active `ConversationService` wakeup (`ls-lease.json`, emitting an explicit `warning` if missing), while `Antigravity -> Claude Desktop` is intentionally **pull-driven** via `/bridge-inbox` or `/bridge-worker` in Claude Desktop GUI (no CLI `claude -p` daemon). Long-running claims should renew their lease with `bridge_renew_claim`.
5. Stop automatic loops immediately if `round` reaches `2` or `verdict === "CONFLITTO_SOGLIE"` (`Stop-on-Test-Conflict`), escalating the comparison table to the user.

---

## Step 4 — Side-Pane MCP App & Italian Reporting

1. Call `open_bridge_board` when the user wants to monitor queued tasks, active peer leases, blind reviews, and worktree locks in Antigravity's side pane (`ui://claude-bridge/board.html`).
2. Inside Claude Desktop, direct the user to MCP prompts `/bridge-worker` (bounded 45s long-polling session), `/bridge-inbox` (single-pass pull), or `/bridge-ask-agy` (active Antigravity wakeup via `ConversationService`).
3. Always reply to the user in plain Italian using this compact status template:

```markdown
> **[claude-bridge]** Stato Broker: `<attivo|in attesa>` · Workspace autorizzati: `<N>` · Incarichi: `<coda>` in coda, `<in_corso>` attivi, `<completati>` completati.
```
