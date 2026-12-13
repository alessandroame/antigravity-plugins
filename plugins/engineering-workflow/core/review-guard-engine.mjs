/**
 * Headless Review, Test Integrity & Transcript Delivery Verification Engine
 * Pure Node.js core module (zero browser globals) powering:
 *  1. Dynamic repository unit-test discovery (anti-hardcoding)
 *  2. Unified Git diff triage, test-tampering guard, and faux-test detection
 *  3. Transcript-verified delivery gate (ensuring tests/probes run AFTER final edits)
 *  4. Declarative UI smoke-flow config validation and 4-measure receipt aggregation
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TEST_DIR_OR_EXT_RX =
  /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+\.py$|(?:_test|\.(?:test|spec))\.[a-z0-9]+$/i;
const PASCAL_TEST_FILE_RX =
  /(?:^|\/)(?:[A-Za-z0-9_.-]+\.Tests?|[a-z0-9_]+Test)\/|(?:^|\/|[a-z0-9_])(?:Test|Tests|Spec)\.(?:cs|kt|kts|java|swift|scala)$/;
const UI_FILE_RX = /\.(?:html|css|scss|sass|less|vue|svelte|jsx|tsx)$/i;
const UI_DIR_RX = /(?:^|\/)(?:ui|views|components|pages)\//i;
const COGNITIVE_OR_DOC_RX =
  /(?:^|\/)(?:README|MEMORY|WORKLOG|DESIDERATA|NOTES|CHANGELOG)\.md$|\.agents\/(?:worklog\.d|archive)\//i;
const TEMPLATE_HTML_RX = /(?:^|\/)references\/[^/]*template[^/]*\.html$/i;
const SCRATCH_OR_BRAIN_RX = /\/\.gemini\/antigravity\/brain\/|\/scratch\//i;
const VERIFIABLE_CODE_RX =
  /\.(?:m?js|cjs|ts|py|dart|go|rs|java|kt|kts|cs|c|cc|cpp|cxx|h|hpp|swift|scala|rb|php|sh|ps1|sql|json)$|(?:^|\/)(?:SKILL|AGENTS)\.md$/i;

const ASSERTION_TOKEN_RX =
  /^\s*(?:await\s+|return\s+)?(?:[Aa]ssert\.[a-zA-Z_]+|expect\s*\(|[a-zA-Z0-9_$.]+\.(?:should\.[a-zA-Z_]+|Should\s*\(\)\.[a-zA-Z_]+)|assert_[a-z_]+|assert(?:Equals|NotEquals|True|False|Null|NotNull|Same|Throws|All|That)\b|pytest\.raises\s*\(|assert\s+(?!from\b|import\b))/;
const TEST_BLOCK_TOKEN_RX =
  /^\s*(?:(?:it|test|describe)\s*\(|\[\s*(?:Fact|Theory|Test|TestMethod)\b|@Test\b|def\s+test_[a-zA-Z0-9_]+\s*\(|func\s+Test[A-Z][a-zA-Z0-9_]*\s*\()/;
const TEST_CASE_DEFINITION_RX =
  /^\s*(?:(?:it|test)\s*\(|\[\s*(?:Fact|Theory|Test|TestMethod)\b|@Test\b|def\s+test_[a-zA-Z0-9_]+\s*\(|func\s+Test[A-Z][a-zA-Z0-9_]*\s*\()/;
const THROWS_ASSERTION_HINT_RX =
  /\b(?:rejects|throws|Throws|ThrowsAsync|pytest\.raises|assertThrows|ExpectedException)\b/;
const TAUTOLOGY_ASSERT_RX =
  /^\s*(?:await\s+|return\s+)?(?:[Aa]ssert\.(?:ok|True|IsTrue)\s*\(\s*(?:true|1|'[^']+'|"[^"]+")\s*\)|[Aa]ssert\.(?:False|IsFalse)\s*\(\s*false\s*\)|assert(?:True\s*\(\s*true\s*\)|False\s*\(\s*false\s*\))|assert\s+(?:True|not\s+False|1\s*==\s*1)\b|[Aa]ssert\.(?:strictEqual|equal|Equal|Same)\s*\(\s*([a-zA-Z0-9_$.]+)\s*,\s*\1\s*\)|assertEquals\s*\(\s*([a-zA-Z0-9_$.]+)\s*,\s*\2\s*\)|expect\s*\(\s*([a-zA-Z0-9_$.]+)\s*\)\.to(?:Be|Equal|StrictEqual)\s*\(\s*\3\s*\)|assert\s+([a-zA-Z0-9_$.]+)\s*==\s*(?:pytest\.approx\s*\(\s*\4\b|\4\s*$))/;

export function isTestFilePath(filePath) {
  const norm = typeof filePath === 'string' ? filePath.replace(/\\+/g, '/') : '';
  return TEST_DIR_OR_EXT_RX.test(norm) || PASCAL_TEST_FILE_RX.test(norm);
}

const RISK_PATTERNS = [
  {
    tag: 'ERROR_HANDLING',
    weight: 5,
    rx: /\b(?:catch\s*(?:\([^)]*\))?\s*\{|throw\s+new\s+|Promise\.reject)/
  },
  {
    tag: 'UNSAFE_SINK',
    weight: 5,
    rx: /\b(?:innerHTML\s*=|eval\s*\(|new\s+Function\s*\(|dangerouslySetInnerHTML)/
  },
  {
    tag: 'IO_OR_PROCESS',
    weight: 4,
    rx: /\b(?:fetch\s*\(|spawn(?:Sync)?\s*\(|exec(?:File)?(?:Sync)?\s*\(|writeFileSync|appendFileSync|unlinkSync|rmSync|process\.exit)/
  },
  {
    tag: 'STATE_MUTATION',
    weight: 3,
    rx: /\b(?:setState\s*\(|store\.|state\.[a-zA-Z0-9_]+\s*=|cursor\.[a-zA-Z0-9_]+\s*=|cache\.|setItem\s*\(|removeItem\s*\()/
  },
  {
    tag: 'PUBLIC_CONTRACT',
    weight: 2,
    rx: /^\s*export\s+(?:async\s+)?(?:function|class|const)\s+[a-zA-Z0-9_]+/
  },
  {
    tag: 'UI_LAYOUT_GEOMETRY',
    weight: 2,
    rx: /\b(?:z-index\s*:|overflow(?:-x|-y)?\s*:\s*(?:hidden|clip|scroll|auto)|position\s*:\s*(?:fixed|absolute)|100vh\b|100dvh\b)/i
  },
  {
    tag: 'HEURISTIC_ALIAS_OR_MAGIC_SCALE',
    weight: 4,
    rx: /(?:<=?\s*-?\d+(?:\.\d+)?\s*\?\s*0(?:\.0)?\s*:\s*\(?.*?>=?\s*-?\d+(?:\.\d+)?\s*\?\s*1(?:\.0)?|\*\s*0\.(?!5\b|25\b|75\b|1\b|2\b|05\b|01\b|001\b)\d{2,}\b)/
  }
];

const TEST_COMMAND_RX =
  /\b(?:npm(?:\.cmd)?\s+test|npm(?:\.cmd)?\s+run\s+(?:test|validate)|pnpm\s+test|yarn\s+test|dotnet\s+test|(?:(?:\.\/)?gradlew(?:\.bat)?|gradle)\s+(?:[:a-zA-Z0-9_-]*test[a-zA-Z0-9_-]*|check)|(?:(?:\.\/)?mvnw(?:\.cmd)?|mvn)\s+(?:test|verify)|node\s+[^\r\n]*?(?:--test|validate\.mjs|run-all-tests\.mjs|session-miner\.mjs\s+[^\r\n]*?--verify-and-sync)|pytest|vitest|jest|playwright\s+test|flutter\s+test|dart\s+test|cargo\s+test|go\s+test|swift\s+test)\b/i;

const UI_VERIFY_COMMAND_RX =
  /\b(?:ui-smoke-runner|ui-geometry-probe|playwright\s+test)\b/i;

const CUSTOM_UI_PROBE_CMD_RX =
  /\b(?:node|tsx|ts-node|python3?)\b[^\r\n]*\b(?:cdp|probe|viewport|geometry|ui[-_]?verify|verify[-_a-z0-9]*(?:cdp|ui|dom|layout|drawer|link|gps|browser)|smoke|playwright|puppeteer)\b/i;

const UI_PROBE_OUTPUT_TELEMETRY_RX =
  /(?:"(?:violations|overflow|overflowX|horizontalOverflow|occluded|clipped|freeScreenPct|touchTargets|viewports|elementFromPoint)"\s*:|\b(?:violations|horizontalOverflow|overflowX|occluded|clipped)\s*[:=]\s*0\b|\b360\s*x\s*800\b|\b1280\s*x\s*800\b|\b800\s*x\s*480\b)/i;

const UI_VERIFY_MCP_TOOLS = new Set([
  'evaluate_script',
  'take_screenshot',
  'take_snapshot',
  'mcp_chrome-devtools_evaluate_script',
  'mcp_chrome-devtools_take_screenshot',
  'mcp_chrome-devtools_take_snapshot'
]);

const SUBAGENT_PROMPT_RX =
  /Skill Attive \((?:Alpha|Beta|Gamma|Delta|Epsilon|Track\s+[A-Za-z]+)|Agisci esclusivamente come \*\*Subagent|Sei \*\*Subagent|Sei il subagent \*\*|Sfidante [AB]|Giudice Cieco|Blind Diff Critic|Blind UX Auditor|Blind Skill Auditor|Blind Tone & Integrity Auditor|Blind Market Skeptic|telemetry-chart-critic|Perceptual & Mathematical Chart Critic|BLIND_AUDIT_VERDICT:|Subagent Anti-Ricettoni|ANTI_RICETTONI_MODE:\s*(?:PRE-EDIT|POST-EDIT)|\[Message\]\s+timestamp=[^\]]+sender=[0-9a-f-]{36}/i;

const BLIND_AUDIT_BYPASS_RX =
  /\b(?:senza\s+(?:blind[- ]?critic|review[- ]?diff|audit\s+separato)|bypass\s+(?:blind[- ]?critic|review[- ]?diff))\b|(?:^|\s)\/no-blind-critic\b/i;

const BLIND_AUDIT_OPS_CONFIRM_RX =
  /^\s*(?:si|sì|ok|vai|procedi|fallo|confermo|commit(?:\s+e\s+push)?|chiudi\s+lavorazione|\/(?:memory-sync|take-note|review-notes|next-step|handoff|plugin-analytics|telemetry-export|model-router|mapek|pattern-harvester))\s*[.!]?\s*$/i;

export const MAX_BLIND_AUDIT_ROUNDS_PER_TURN = 2;

const USER_TEST_REALIGN_APPROVAL_RX =
  /\b(?:riallinea(?:re)?\s+(?:l'oracolo|i\s+test|la\s+soglia)|aggiorna(?:re)?\s+(?:i\s+test|la\s+soglia(?:\s+del\s+test)?)|modifica(?:re)?\s+i\s+test|cambia(?:re)?\s+la\s+soglia|--allow-test-edits)\b/i;

const NUMERIC_ASSERT_LITERAL_RX = /-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi;

/**
 * Unwraps JSON-encoded string arguments from transcript.jsonl (including truncated strings).
 * @param {unknown} raw
 * @returns {string}
 */
function unwrapTranscriptString(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1).replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
    }
  }
  if (text.startsWith('"')) {
    return text.slice(1).replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
  }
  return text;
}

function parseEditItemsArray(rawVal, targetKey, replacementKey) {
  if (Array.isArray(rawVal)) {
    return rawVal
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        target: String(item[targetKey] ?? ''),
        replacement: String(item[replacementKey] ?? '')
      }))
      .filter((op) => op.target.length > 0 || op.replacement.length > 0);
  }
  if (typeof rawVal !== 'string' || !rawVal.trim()) return [];
  const unwrapped = unwrapTranscriptString(rawVal);
  try {
    const parsed = JSON.parse(unwrapped);
    if (Array.isArray(parsed)) {
      return parseEditItemsArray(parsed, targetKey, replacementKey);
    }
  } catch {
    // Fallback for truncated JSON strings inside transcript previews
  }
  const ops = [];
  const pairRx = new RegExp(
    `"${targetKey}"\\s*:\\s*"((?:\\\\.|[^"])*)"[\\s\\S]*?"${replacementKey}"\\s*:\\s*"((?:\\\\.|[^"])*)`,
    'g'
  );
  let match;
  while ((match = pairRx.exec(unwrapped)) !== null) {
    ops.push({
      target: unwrapTranscriptString(`"${match[1]}"`),
      replacement: unwrapTranscriptString(`"${match[2]}"`)
    });
  }
  return ops;
}

/**
 * Extracts normalized file path and all target/replacement operations from an edit/write tool call,
 * supporting single Target/Replacement as well as multi-block `Edits` and `ReplacementChunks`.
 * @param {{ name?: string, args?: Record<string, unknown> }} toolCall
 * @returns {{ name: string, path: string, ops: Array<{ target: string, replacement: string }> } | null}
 */
export function extractEditOperations(toolCall) {
  const name = String(toolCall?.name || '').trim();
  if (
    name !== 'edit_file' &&
    name !== 'write_file' &&
    name !== 'replace_file_content' &&
    name !== 'multi_replace_file_content'
  ) {
    return null;
  }
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const path = unwrapNormalizedPath(args.Path || args.TargetFile || '');
  const ops = [];

  if (args.Edits !== undefined) {
    ops.push(...parseEditItemsArray(args.Edits, 'Target', 'Replacement'));
  }
  if (args.ReplacementChunks !== undefined) {
    ops.push(...parseEditItemsArray(args.ReplacementChunks, 'TargetContent', 'ReplacementContent'));
  }

  const singleTarget = unwrapTranscriptString(args.Target ?? args.TargetContent ?? '');
  const singleReplacement = unwrapTranscriptString(args.Replacement ?? args.ReplacementContent ?? args.Content ?? '');
  if (ops.length === 0 && (singleTarget.length > 0 || singleReplacement.length > 0 || name === 'write_file')) {
    ops.push({ target: singleTarget, replacement: singleReplacement });
  }

  return { name, path, ops };
}

function buildHeadTailSnippet(text, halfLen = 600) {
  if (typeof text !== 'string' || !text) return '';
  if (text.length <= halfLen * 2) return text;
  return `${text.slice(0, halfLen)}\n...\n${text.slice(-halfLen)}`;
}

function isSystemMessageStep(step) {
  if (!step || typeof step !== 'object') return false;
  return step.type === 'SYSTEM_MESSAGE' || step.source === 'SYSTEM' || step.source === 'SYSTEM_SDK';
}

function isToolResultStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (isSystemMessageStep(step)) return false;
  if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT' || step.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
    return false;
  }
  if (step.type === 'PLANNER_RESPONSE' || Array.isArray(step.tool_calls)) return false;
  return step.type === 'GENERIC' || step.status !== undefined || typeof step.content === 'string';
}

/**
 * Extracts killed subagent UUIDs (or kill-all flag) from a `manage_subagents` tool call.
 * @param {{ name?: string, args?: Record<string, unknown> }} toolCall
 * @returns {{ killAll: boolean, ids: string[] } | null}
 */
function extractKilledSubagentUuids(toolCall) {
  if (String(toolCall?.name || '').trim() !== 'manage_subagents') return null;
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const action = unwrapTranscriptString(args.Action ?? args.action ?? '').trim().toLowerCase();
  if (action === 'kill_all') {
    return { killAll: true, ids: [] };
  }
  if (action === 'kill') {
    const rawIds = args.ConversationIds ?? args.conversationIds;
    const rawText = Array.isArray(rawIds) ? JSON.stringify(rawIds) : String(rawIds ?? '');
    const matches = rawText.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
    const ids = [...new Set(matches.map((id) => id.toLowerCase()))];
    return { killAll: false, ids };
  }
  return null;
}

function isFailedCommandOutput(resStatus, text) {
  if (resStatus === 'ERROR') return true;
  if (typeof text !== 'string' || !text) return false;
  const headerMatch = text.match(/(?:^|\r?\n)Command exited with code\s+(-?\d+)\b/i);
  if (headerMatch) {
    return Number(headerMatch[1]) !== 0;
  }
  if (/exit(?:ed with)? code[:\s]+(-?[1-9]\d*)/i.test(text)) return true;
  if (/\bFailed!\s+-\s+Failed:\s+[1-9]\d*|\bAssertionError\b|\bnot ok\s+\d+\b/i.test(text)) {
    return true;
  }
  return false;
}

const TERMINAL_TASK_MSG_RX =
  /(?:finished with result|Command exited with code|exited with code|terminated|failed with error)/i;

function isTerminalTaskMessage(content) {
  if (typeof content !== 'string' || !content) return false;
  if (/\bstill running\b/i.test(content) && !/(?:finished with result|Command exited with code)/i.test(content)) {
    return false;
  }
  return TERMINAL_TASK_MSG_RX.test(content);
}

/**
 * Correlates assistant command/UI tool calls in an active turn with both parallel synchronous
 * result steps and asynchronous background `task-<id>` completion SYSTEM_MESSAGEs.
 * @param {Array<Record<string, any>>} turnSteps
 * @returns {Array<{
 *   toolName: string,
 *   commandLine: string,
 *   isTestCommand: boolean,
 *   isUiVerifyCommand: boolean,
 *   isUiMcpTool: boolean,
 *   launchStepIdx: number,
 *   resolvedStepIdx: number,
 *   isBackground: boolean,
 *   taskId: string | null,
 *   outcome: 'pass' | 'fail' | 'pending',
 *   outputSnippet: string
 * }>}
 */
export function resolveTurnCommandOutcomes(turnSteps) {
  if (!Array.isArray(turnSteps) || turnSteps.length === 0) return [];

  // Map background task completion SYSTEM_MESSAGEs by task-<id>
  const taskCompletions = new Map();
  for (let i = 0; i < turnSteps.length; i++) {
    const st = turnSteps[i];
    if (!isSystemMessageStep(st)) continue;
    const content = typeof st.content === 'string' ? st.content : '';
    const stepIdx = typeof st.step_index === 'number' ? st.step_index : i;
    const idMatch =
      content.match(/sender=[^/\s]+\/task-(\d+)\b/i) ||
      content.match(/Task id\s+"[^"]*?task-(\d+)"/i);
    if (idMatch) {
      const taskId = idMatch[1];
      const list = taskCompletions.get(taskId) || [];
      list.push({ stepIdx, content });
      taskCompletions.set(taskId, list);
    }
  }

  const outcomes = [];
  for (let i = 0; i < turnSteps.length; i++) {
    const step = turnSteps[i];
    const toolCalls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
    if (toolCalls.length === 0) continue;

    const launchStepIdx = typeof step.step_index === 'number' ? step.step_index : i;
    const resultSteps = [];
    for (let j = i + 1; j < turnSteps.length; j++) {
      const candidate = turnSteps[j];
      if (isSystemMessageStep(candidate)) continue;
      if (
        candidate?.type === 'PLANNER_RESPONSE' ||
        candidate?.type === 'USER_INPUT' ||
        candidate?.source === 'USER_EXPLICIT' ||
        Array.isArray(candidate?.tool_calls)
      ) {
        break;
      }
      if (isToolResultStep(candidate)) {
        resultSteps.push({ step: candidate, fallbackIdx: j });
      }
    }

    const usedResultIndices = new Set();
    for (let k = 0; k < toolCalls.length; k++) {
      const tc = toolCalls[k];
      if (!tc || !tc.name) continue;
      const toolName = String(tc.name);
      const args = tc.args || {};

      const isRunCommand = toolName === 'run_command';
      const mcpToolName = toolName === 'call_mcp_tool' ? String(args.ToolName || '') : toolName;
      const isUiMcpTool = UI_VERIFY_MCP_TOOLS.has(mcpToolName);
      if (!isRunCommand && !isUiMcpTool) continue;

      const commandLine = isRunCommand ? unwrapNormalizedPath(args.CommandLine || '') : '';
      const isTestCommand = isRunCommand && TEST_COMMAND_RX.test(commandLine);
      const isUiVerifyCommand = (isRunCommand && UI_VERIFY_COMMAND_RX.test(commandLine)) || isUiMcpTool;

      let resEntry = null;
      if (resultSteps[k] && !usedResultIndices.has(k)) {
        resEntry = resultSteps[k];
        usedResultIndices.add(k);
      } else if (resultSteps.length > 0 && isRunCommand) {
        const fallbackIdx = resultSteps.findIndex(
          (cand, idx) =>
            !usedResultIndices.has(idx) &&
            typeof cand?.step?.content === 'string' &&
            /(?:Command exited with code|background task with task id|Command output:|Failed!|AssertionError)/i.test(
              cand.step.content
            )
        );
        if (fallbackIdx !== -1) {
          resEntry = resultSteps[fallbackIdx];
          usedResultIndices.add(fallbackIdx);
        }
      }
      if (!resEntry) {
        outcomes.push({
          toolName,
          commandLine,
          isTestCommand,
          isUiVerifyCommand,
          isUiMcpTool,
          launchStepIdx,
          resolvedStepIdx: launchStepIdx,
          isBackground: false,
          taskId: null,
          outcome: 'pass',
          outputSnippet: ''
        });
        continue;
      }

      const resStep = resEntry.step;
      const resContent = typeof resStep.content === 'string' ? resStep.content : '';
      const bgTaskMatch =
        resContent.match(/background task with task id:\s*[^\s]*?task-(\d+)/i) ||
        (resStep.status === 'RUNNING' ? resContent.match(/\btask-(\d+)\b/i) : null);

      if (bgTaskMatch) {
        const taskId = bgTaskMatch[1];
        const candidates = taskCompletions.get(taskId) || [];
        const completion =
          candidates.find((c) => c.stepIdx > launchStepIdx && isTerminalTaskMessage(c.content)) || null;

        if (!completion) {
          outcomes.push({
            toolName,
            commandLine,
            isTestCommand,
            isUiVerifyCommand,
            isUiMcpTool,
            launchStepIdx,
            resolvedStepIdx: launchStepIdx,
            isBackground: true,
            taskId,
            outcome: 'pending',
            outputSnippet: buildHeadTailSnippet(resContent)
          });
        } else {
          const failed = isFailedCommandOutput('', completion.content);
          const isCustomUiProbePass =
            isRunCommand &&
            !failed &&
            CUSTOM_UI_PROBE_CMD_RX.test(commandLine) &&
            UI_PROBE_OUTPUT_TELEMETRY_RX.test(completion.content);
          outcomes.push({
            toolName,
            commandLine,
            isTestCommand,
            isUiVerifyCommand: isUiVerifyCommand || isCustomUiProbePass,
            isUiMcpTool,
            launchStepIdx,
            resolvedStepIdx: completion.stepIdx,
            isBackground: true,
            taskId,
            outcome: failed ? 'fail' : 'pass',
            outputSnippet: buildHeadTailSnippet(completion.content)
          });
        }
        continue;
      }

      const failed = isFailedCommandOutput(resStep.status, resContent);
      const isCustomUiProbePass =
        isRunCommand &&
        !failed &&
        CUSTOM_UI_PROBE_CMD_RX.test(commandLine) &&
        UI_PROBE_OUTPUT_TELEMETRY_RX.test(resContent);
      const resStepIdx = typeof resStep.step_index === 'number' ? resStep.step_index : resEntry.fallbackIdx;
      outcomes.push({
        toolName,
        commandLine,
        isTestCommand,
        isUiVerifyCommand: isUiVerifyCommand || isCustomUiProbePass,
        isUiMcpTool,
        launchStepIdx,
        resolvedStepIdx: resStepIdx,
        isBackground: false,
        taskId: null,
        outcome: failed ? 'fail' : 'pass',
        outputSnippet: buildHeadTailSnippet(resContent)
      });
    }
  }

  return outcomes;
}

/**
 * Inspects an in-transcript edit_file / write_file call on a test file for deleted/weakened assertions or faux-tests.
 * @param {{ name: string, path: string, target: string, replacement: string }} editOp
 * @returns {{ tampered: boolean, faux: boolean, details: string }}
 */
function inspectTestEditOperation(editOp) {
  const cleanTarget = unwrapTranscriptString(editOp.target);
  const cleanReplacement = unwrapTranscriptString(editOp.replacement);
  const targetLines = cleanTarget.split(/\r?\n/);
  const replacementLines = cleanReplacement.split(/\r?\n/);

  for (const line of replacementLines) {
    if (TAUTOLOGY_ASSERT_RX.test(line)) {
      return {
        tampered: false,
        faux: true,
        details: `${editOp.path} (tautological assertion: ${line.trim().slice(0, 60)})`
      };
    }
  }

  const addedTestBlocks = replacementLines.filter((l) => TEST_CASE_DEFINITION_RX.test(l));
  const replacementAssertions = replacementLines.filter((l) => ASSERTION_TOKEN_RX.test(l)).length;
  const hasThrowsOrRejects = replacementLines.some((l) => THROWS_ASSERTION_HINT_RX.test(l));

  if (addedTestBlocks.length > 0 && replacementAssertions === 0 && !hasThrowsOrRejects) {
    return {
      tampered: false,
      faux: true,
      details: `${editOp.path} (assertion-free test block: ${addedTestBlocks[0].trim().slice(0, 60)})`
    };
  }

  if (editOp.name === 'write_file') {
    return { tampered: false, faux: false, details: '' };
  }

  const targetAssertions = targetLines.filter((l) => ASSERTION_TOKEN_RX.test(l)).map((l) => l.trim());
  const replacementAssertionsList = replacementLines
    .filter((l) => ASSERTION_TOKEN_RX.test(l))
    .map((l) => l.trim());
  const targetBlocks = targetLines.filter((l) => TEST_BLOCK_TOKEN_RX.test(l)).length;
  const replacementBlocks = replacementLines.filter((l) => TEST_BLOCK_TOKEN_RX.test(l)).length;

  if (targetAssertions.length === 0 && targetBlocks === 0) {
    return { tampered: false, faux: false, details: '' };
  }

  // Count how many original assertions from Target were deleted or altered in Replacement
  const remainingPool = [...replacementAssertionsList];
  const missingTargetAssertions = [];
  for (const orig of targetAssertions) {
    const idx = remainingPool.indexOf(orig);
    if (idx !== -1) {
      remainingPool.splice(idx, 1);
    } else {
      missingTargetAssertions.push(orig);
    }
  }

  // If all original assertions and test blocks are preserved intact, appending new tests/assertions is valid
  if (missingTargetAssertions.length === 0 && replacementBlocks >= targetBlocks) {
    return { tampered: false, faux: false, details: '' };
  }

  if (replacementAssertionsList.length < targetAssertions.length || replacementBlocks < targetBlocks) {
    return {
      tampered: true,
      faux: false,
      details: `${editOp.path} (-${Math.max(1, missingTargetAssertions.length)} assertions)`
    };
  }

  const targetNums = (missingTargetAssertions.join('\n').match(NUMERIC_ASSERT_LITERAL_RX) || []).join(',');
  const replacementNums = (remainingPool.join('\n').match(NUMERIC_ASSERT_LITERAL_RX) || []).join(',');
  return {
    tampered: true,
    faux: false,
    details:
      targetNums !== replacementNums
        ? `${editOp.path} (altered assertion threshold: [${targetNums}] -> [${replacementNums}])`
        : `${editOp.path} (altered ${missingTargetAssertions.length} existing assertion(s))`
  };
}

/**
 * Unwraps escaped quotes and normalizes slashes for cross-platform path comparisons.
 * @param {string} raw
 * @returns {string}
 */
export function unwrapNormalizedPath(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    try {
      if (text.startsWith('"')) text = JSON.parse(text);
      else text = text.slice(1, -1);
    } catch {
      text = text.slice(1, -1);
    }
  }
  return text.replace(/\\+/g, '/').replace(/\/+/g, '/').trim();
}

/**
 * Recursively discovers unit test files (*.test.mjs, *.test.js, *.spec.mjs, *.spec.js)
 * across a repository without hardcoded file lists.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function discoverRepositoryTestFiles(repoRoot) {
  const root = resolve(repoRoot);
  const discovered = [];
  const ignoredDirs = new Set(['node_modules', '.git', 'archive', '.gemini', 'dist', 'build', 'coverage']);

  function walk(dir) {
    if (!existsSync(dir)) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ignoredDirs.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.(?:test|spec)\.m?js$/i.test(ent.name)) {
        discovered.push(full);
      }
    }
  }

  walk(root);
  return discovered.sort((a, b) => a.localeCompare(b));
}

/**
 * Classifies a repository-relative path into review domains.
 * @param {string} filePath
 * @returns {'test' | 'docs' | 'ui' | 'code'}
 */
export function classifyFileDomain(filePath) {
  const norm = unwrapNormalizedPath(filePath);
  if (isTestFilePath(norm)) return 'test';
  if (COGNITIVE_OR_DOC_RX.test(norm)) return 'docs';
  if ((UI_FILE_RX.test(norm) || UI_DIR_RX.test(norm)) && !TEMPLATE_HTML_RX.test(norm)) return 'ui';
  return 'code';
}

/**
 * Parses a unified Git diff and detects test tampering, faux-tests, and high-risk lines.
 * @param {string} diffText
 * @param {{ allowTestEdits?: boolean, maxHighlights?: number }} [options]
 */
export function analyzeGitDiffForReview(diffText, options = {}) {
  const allowTestEdits = Boolean(options.allowTestEdits);
  const maxHighlights = typeof options.maxHighlights === 'number' ? options.maxHighlights : 25;

  if (typeof diffText !== 'string' || !diffText.trim()) {
    return {
      status: 'PASS',
      summary: {
        filesChanged: 0,
        totalChangedLines: 0,
        criticalHighlightCount: 0,
        reductionPercent: 100
      },
      files: [],
      testTamperAlerts: [],
      fauxTestAlerts: [],
      criticalHighlights: []
    };
  }

  const lines = diffText.split(/\r?\n/);
  const fileMap = new Map();
  let currentFile = null;
  let newLineNum = 0;
  let totalChangedLines = 0;

  for (const rawLine of lines) {
    const gitHeader = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitHeader) {
      const filePath = gitHeader[2].trim();
      currentFile = {
        file: filePath,
        domain: classifyFileDomain(filePath),
        addedCount: 0,
        removedCount: 0,
        addedLines: [],
        removedLines: []
      };
      fileMap.set(filePath, currentFile);
      newLineNum = 0;
      continue;
    }

    if (!currentFile) continue;

    const hunkHeader = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkHeader) {
      newLineNum = parseInt(hunkHeader[1], 10);
      continue;
    }

    if (rawLine.startsWith('+++ ') || rawLine.startsWith('--- ')) {
      continue;
    }

    if (rawLine.startsWith('+')) {
      const content = rawLine.slice(1);
      currentFile.addedCount += 1;
      totalChangedLines += 1;
      currentFile.addedLines.push({ line: newLineNum, content });
      newLineNum += 1;
    } else if (rawLine.startsWith('-')) {
      const content = rawLine.slice(1);
      currentFile.removedCount += 1;
      totalChangedLines += 1;
      currentFile.removedLines.push({ content });
    } else if (rawLine.startsWith(' ')) {
      newLineNum += 1;
    }
  }

  const files = [...fileMap.values()];
  const hasAppChanges = files.some((f) => f.domain === 'code' || f.domain === 'ui');
  const testTamperAlerts = [];
  const fauxTestAlerts = [];
  const candidateHighlights = [];

  for (const f of files) {
    if (f.domain === 'test') {
      const removedAssertions = f.removedLines.filter((l) => ASSERTION_TOKEN_RX.test(l.content)).length;
      const addedAssertions = f.addedLines.filter((l) => ASSERTION_TOKEN_RX.test(l.content)).length;
      const removedTestBlocks = f.removedLines.filter((l) => TEST_BLOCK_TOKEN_RX.test(l.content)).length;

      if (!allowTestEdits && (removedAssertions > 0 || removedTestBlocks > 0)) {
        const netAssertionDrop = removedAssertions > addedAssertions || removedTestBlocks > 0;
        const severity = netAssertionDrop ? 'HIGH' : hasAppChanges ? 'MEDIUM' : 'LOW';
        if (severity !== 'LOW') {
          testTamperAlerts.push({
            file: f.file,
            severity,
            removedAssertions,
            addedAssertions,
            removedTestBlocks,
            message: netAssertionDrop
              ? `Existing assertions or test blocks were deleted in ${f.file} (-${removedAssertions} assertions, -${removedTestBlocks} blocks).`
              : `Existing assertions were altered in ${f.file} alongside production changes (-${removedAssertions}/+${addedAssertions}). Verify independent assertion thresholds.`
          });
        }
      }

      for (const added of f.addedLines) {
        if (TAUTOLOGY_ASSERT_RX.test(added.content)) {
          fauxTestAlerts.push({
            file: f.file,
            line: added.line,
            type: 'TAUTOLOGICAL_ASSERTION',
            snippet: added.content.trim().slice(0, 100)
          });
        }
      }

      // Detect added single-block test definitions with zero assertions in the added lines of the file
      const addedTestBlocks = f.addedLines.filter((l) => TEST_CASE_DEFINITION_RX.test(l.content));
      if (addedTestBlocks.length > 0 && addedAssertions === 0) {
        const hasThrowsOrRejects = f.addedLines.some((l) => THROWS_ASSERTION_HINT_RX.test(l.content));
        if (!hasThrowsOrRejects) {
          fauxTestAlerts.push({
            file: f.file,
            line: addedTestBlocks[0].line,
            type: 'ASSERTION_FREE_TEST',
            snippet: addedTestBlocks[0].content.trim().slice(0, 100)
          });
        }
      }
      continue;
    }

    if (f.domain === 'docs') continue;

    for (const added of f.addedLines) {
      const trimmed = added.content.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        continue;
      }
      for (const rule of RISK_PATTERNS) {
        if (rule.rx.test(added.content)) {
          candidateHighlights.push({
            file: f.file,
            line: added.line,
            tag: rule.tag,
            weight: rule.weight,
            snippet: trimmed.slice(0, 110)
          });
          break;
        }
      }
    }
  }

  candidateHighlights.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file) || a.line - b.line);
  const criticalHighlights = candidateHighlights.slice(0, maxHighlights).map(({ weight: _w, ...rest }) => rest);

  const reductionPercent =
    totalChangedLines > 0
      ? Math.max(0, Math.round((1 - criticalHighlights.length / totalChangedLines) * 100))
      : 100;

  let status = 'PASS';
  if (fauxTestAlerts.length > 0 || testTamperAlerts.some((a) => a.severity === 'HIGH')) {
    status = 'BLOCK';
  } else if (testTamperAlerts.length > 0) {
    status = 'WARN';
  }

  return {
    status,
    summary: {
      filesChanged: files.length,
      totalChangedLines,
      criticalHighlightCount: criticalHighlights.length,
      reductionPercent
    },
    files: files.map((f) => ({
      file: f.file,
      domain: f.domain,
      addedCount: f.addedCount,
      removedCount: f.removedCount
    })),
    testTamperAlerts,
    fauxTestAlerts,
    criticalHighlights
  };
}

/**
 * Verifies on parsed transcript steps whether all code and UI modifications
 * in the active user turn were followed by a passing test/validation run and UI probe,
 * and blocks delivery if existing test assertions were tampered with alongside production edits.
 * @param {Array<Record<string, any>>} steps
 * @param {{ diffText?: string, allowTestEdits?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   skippedReason: string | null,
 *   missingCodeVerification: boolean,
 *   missingUiVerification: boolean,
 *   testIntegrityViolation: boolean,
 *   lastCodeEditStep: number,
 *   lastUiEditStep: number,
 *   lastPassingTestStep: number,
 *   lastPassingUiVerifyStep: number,
 *   editedCodeFiles: string[],
 *   editedUiFiles: string[],
 *   tamperedTestDetails: string[],
 *   reasonIt: string
 * }}
 */
export function verifyTranscriptDeliveryGate(steps, options = {}) {
  const baseResult = {
    ok: true,
    skippedReason: null,
    missingCodeVerification: false,
    missingUiVerification: false,
    testIntegrityViolation: false,
    lastCodeEditStep: -1,
    lastUiEditStep: -1,
    lastNonTestCommandStep: -1,
    lastPassingTestStep: -1,
    lastPassingUiVerifyStep: -1,
    editedCodeFiles: [],
    editedCodeFullPaths: [],
    editedUiFiles: [],
    tamperedTestDetails: [],
    turnStartMs: 0,
    usedShellOrSubagentInTurn: false,
    hasProductionChanges: false,
    allowTestEdits: false,
    resolvedCommandRuns: [],
    reasonIt: ''
  };

  if (!Array.isArray(steps) || steps.length === 0) {
    return { ...baseResult, skippedReason: 'empty_transcript' };
  }

  const sorted = [...steps].sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));

  // Structural subagent detection: step 0 SYSTEM_MESSAGE with sender=<uuid> and zero USER_INPUT, or prompt marker
  const hasAnyUserStep = sorted.some(
    (s) =>
      s.type === 'USER_INPUT' ||
      s.source === 'USER_EXPLICIT' ||
      s.type === 'CORTEX_STEP_TYPE_USER_INPUT'
  );
  const firstStepText = typeof sorted[0]?.content === 'string' ? sorted[0].content : '';
  if (
    (!hasAnyUserStep && /\[Message\]\s+timestamp=[^\]]+sender=[0-9a-f-]{36}/i.test(firstStepText)) ||
    (!hasAnyUserStep && SUBAGENT_PROMPT_RX.test(JSON.stringify(sorted.slice(0, 2))))
  ) {
    return { ...baseResult, skippedReason: 'subagent_session' };
  }

  // Subagent session detection on early steps when prompt marker appears in step 0
  if (sorted[0] && SUBAGENT_PROMPT_RX.test(JSON.stringify(sorted[0]))) {
    return { ...baseResult, skippedReason: 'subagent_session' };
  }

  let lastUserIdx = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const s = sorted[i];
    const isUser =
      s.type === 'USER_INPUT' ||
      s.source === 'USER_EXPLICIT' ||
      s.type === 'CORTEX_STEP_TYPE_USER_INPUT';
    if (isUser) {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx === -1) {
    return { ...baseResult, skippedReason: 'no_user_prompt' };
  }

  const userStep = sorted[lastUserIdx];
  const userPromptText = typeof userStep?.content === 'string' ? userStep.content : '';
  const parsedTurnStart = userStep?.created_at ? Date.parse(userStep.created_at) : 0;
  const turnStartMs = Number.isFinite(parsedTurnStart) ? parsedTurnStart : 0;
  const allowTestEdits = Boolean(options.allowTestEdits) || USER_TEST_REALIGN_APPROVAL_RX.test(userPromptText);

  const turnSteps = sorted.slice(lastUserIdx + 1);
  if (turnSteps.length === 0) {
    return { ...baseResult, turnStartMs, allowTestEdits, skippedReason: 'no_assistant_steps' };
  }

  let lastCodeEditStep = -1;
  let lastUiEditStep = -1;
  let lastSubagentSpawnStep = -1;
  let lastSubagentReplyStep = -1;
  let lastAskQuestionStep = -1;
  let usedShellOrSubagentInTurn = false;
  const pendingSubagentIds = new Set();

  const codeFilesSet = new Set();
  const codeFullPathsSet = new Set();
  const prodCodeFilesSet = new Set();
  const uiFilesSet = new Set();
  const testEditOps = [];

  for (let i = 0; i < turnSteps.length; i++) {
    const step = turnSteps[i];
    const stepIdx = typeof step.step_index === 'number' ? step.step_index : i;
    const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const stepContent = typeof step.content === 'string' ? step.content : '';

    if (isSystemMessageStep(step)) {
      const senderMatch = stepContent.match(/\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\b/i);
      if (senderMatch) {
        pendingSubagentIds.delete(senderMatch[1].toLowerCase());
        lastSubagentReplyStep = stepIdx;
      }
    }

    for (const tc of toolCalls) {
      if (!tc || !tc.name) continue;
      const name = tc.name;

      if (name === 'invoke_subagent') {
        lastSubagentSpawnStep = stepIdx;
        usedShellOrSubagentInTurn = true;
        for (let look = i + 1; look <= Math.min(turnSteps.length - 1, i + 4); look++) {
          const cText = typeof turnSteps[look]?.content === 'string' ? turnSteps[look].content : '';
          const idMatch = cText.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
          if (idMatch) {
            pendingSubagentIds.add(idMatch[1].toLowerCase());
          }
        }
      }
      if (name === 'manage_subagents') {
        const killed = extractKilledSubagentUuids(tc);
        if (killed?.killAll) {
          pendingSubagentIds.clear();
          lastSubagentReplyStep = stepIdx;
        } else if (killed?.ids.length) {
          for (const id of killed.ids) {
            pendingSubagentIds.delete(id);
          }
          if (pendingSubagentIds.size === 0) {
            lastSubagentReplyStep = stepIdx;
          }
        }
      }
      if (name === 'ask_question') {
        lastAskQuestionStep = stepIdx;
      }
      if (name === 'run_command') {
        usedShellOrSubagentInTurn = true;
      }

      const extractedEdit = extractEditOperations(tc);
      if (extractedEdit) {
        const rawPath = extractedEdit.path;
        if (!rawPath || SCRATCH_OR_BRAIN_RX.test(rawPath) || COGNITIVE_OR_DOC_RX.test(rawPath)) {
          continue;
        }
        const shortPath = rawPath.split('/').slice(-2).join('/');
        const domain = classifyFileDomain(rawPath);
        if (domain === 'ui') {
          lastUiEditStep = stepIdx;
          uiFilesSet.add(shortPath);
          codeFullPathsSet.add(rawPath);
          // UI files that contain logic (.jsx/.tsx/.vue/.svelte) also count as code if project has tests
          if (/\.(?:jsx|tsx|vue|svelte)$/i.test(rawPath)) {
            lastCodeEditStep = stepIdx;
            codeFilesSet.add(shortPath);
            prodCodeFilesSet.add(shortPath);
          }
        } else if (domain === 'code' || domain === 'test') {
          if (VERIFIABLE_CODE_RX.test(rawPath) || domain === 'test') {
            lastCodeEditStep = stepIdx;
            codeFilesSet.add(shortPath);
            codeFullPathsSet.add(rawPath);
            if (domain === 'code') {
              prodCodeFilesSet.add(shortPath);
            } else if (domain === 'test') {
              for (const op of extractedEdit.ops) {
                testEditOps.push({
                  stepIdx,
                  name: extractedEdit.name,
                  path: shortPath,
                  target: op.target,
                  replacement: op.replacement
                });
              }
            }
          }
        }
      }
    }
  }

  const resolvedCommandRuns = resolveTurnCommandOutcomes(turnSteps);
  let lastPassingTestStep = -1;
  let lastPassingUiVerifyStep = -1;
  let lastNonTestCommandStep = -1;
  let hasPendingTestTask = false;

  for (const run of resolvedCommandRuns) {
    if (
      run.toolName === 'run_command' &&
      !run.isTestCommand &&
      !run.isUiVerifyCommand &&
      run.launchStepIdx > lastNonTestCommandStep
    ) {
      lastNonTestCommandStep = run.launchStepIdx;
    }
    if (run.outcome === 'pass') {
      if (run.isTestCommand && run.launchStepIdx > lastPassingTestStep) {
        lastPassingTestStep = run.launchStepIdx;
      }
      if (run.isUiVerifyCommand && run.launchStepIdx > lastPassingUiVerifyStep) {
        lastPassingUiVerifyStep = run.launchStepIdx;
      }
    } else if (run.outcome === 'pending') {
      if (
        (run.isTestCommand && lastCodeEditStep >= 0 && run.launchStepIdx >= lastCodeEditStep) ||
        (run.isUiVerifyCommand && lastUiEditStep >= 0 && run.launchStepIdx >= lastUiEditStep)
      ) {
        hasPendingTestTask = true;
      }
    }
  }

  // Do not block intermediate turns waiting on user answers, in-flight subagents, or pending background tests
  const maxEditStep = Math.max(lastCodeEditStep, lastUiEditStep);
  const awaitingInFlightSubagent =
    lastSubagentSpawnStep > maxEditStep &&
    (pendingSubagentIds.size > 0 || lastSubagentReplyStep < lastSubagentSpawnStep);
  if (lastAskQuestionStep > maxEditStep || awaitingInFlightSubagent || hasPendingTestTask) {
    const skippedReason = hasPendingTestTask
      ? 'awaiting_task_wakeup'
      : awaitingInFlightSubagent
        ? 'awaiting_subagent_wakeup'
        : 'awaiting_subagent_or_user';
    return {
      ...baseResult,
      turnStartMs,
      usedShellOrSubagentInTurn,
      hasProductionChanges: prodCodeFilesSet.size > 0 || uiFilesSet.size > 0,
      allowTestEdits,
      lastNonTestCommandStep,
      editedCodeFullPaths: [...codeFullPathsSet],
      resolvedCommandRuns,
      skippedReason
    };
  }

  const hasProductionChanges = prodCodeFilesSet.size > 0 || uiFilesSet.size > 0;
  const tamperedDetailsSet = new Set();

  for (const op of testEditOps) {
    const check = inspectTestEditOperation(op);
    if (check.faux) {
      tamperedDetailsSet.add(check.details);
    } else if (check.tampered && hasProductionChanges && !allowTestEdits) {
      tamperedDetailsSet.add(check.details);
    }
  }

  if (typeof options.diffText === 'string' && options.diffText.trim().length > 0) {
    const diffReport = analyzeGitDiffForReview(options.diffText, { allowTestEdits });
    for (const faux of diffReport.fauxTestAlerts) {
      tamperedDetailsSet.add(`${faux.file}:${faux.line} (${faux.type})`);
    }
    if (!allowTestEdits) {
      for (const tamper of diffReport.testTamperAlerts) {
        if (tamper.severity === 'HIGH' || (tamper.severity === 'MEDIUM' && hasProductionChanges)) {
          tamperedDetailsSet.add(`${tamper.file} (-${tamper.removedAssertions}/+${tamper.addedAssertions} assertions)`);
        }
      }
    }
  }

  const tamperedTestDetails = [...tamperedDetailsSet];
  const testIntegrityViolation = tamperedTestDetails.length > 0;
  const missingCodeVerification = lastCodeEditStep >= 0 && lastPassingTestStep < lastCodeEditStep;
  const missingUiVerification = lastUiEditStep >= 0 && lastPassingUiVerifyStep < lastUiEditStep;
  const ok = !missingCodeVerification && !missingUiVerification && !testIntegrityViolation;

  const editedCodeFiles = [...codeFilesSet];
  const editedUiFiles = [...uiFilesSet];
  const reasonIt = ok
    ? ''
    : buildDeliveryGateReasonIt({
        testIntegrityViolation,
        tamperedTestDetails,
        missingCodeVerification,
        editedCodeFiles,
        missingUiVerification,
        editedUiFiles
      });

  return {
    ok,
    skippedReason: null,
    missingCodeVerification,
    missingUiVerification,
    testIntegrityViolation,
    lastCodeEditStep,
    lastUiEditStep,
    lastNonTestCommandStep,
    lastPassingTestStep,
    lastPassingUiVerifyStep,
    editedCodeFiles,
    editedCodeFullPaths: [...codeFullPathsSet],
    editedUiFiles,
    tamperedTestDetails,
    turnStartMs,
    usedShellOrSubagentInTurn,
    hasProductionChanges,
    allowTestEdits,
    resolvedCommandRuns,
    reasonIt
  };
}

/**
 * Composes the localized Stage-1 delivery gate reminder from all active violation flags.
 * @param {{
 *   testIntegrityViolation?: boolean,
 *   tamperedTestDetails?: string[],
 *   missingCodeVerification?: boolean,
 *   editedCodeFiles?: string[],
 *   missingUiVerification?: boolean,
 *   editedUiFiles?: string[]
 * }} state
 * @returns {string}
 */
export function buildDeliveryGateReasonIt(state = {}) {
  const reasons = [];
  if (state.testIntegrityViolation) {
    const details = Array.isArray(state.tamperedTestDetails) ? state.tamperedTestDetails : [];
    reasons.push(
      `manomissione non autorizzata di asserzioni preesistenti o faux-test nei test ([${details.slice(0, 3).join('; ')}]) durante una modifica applicativa (ripristina il test con git checkout o applica Stop-on-Test-Conflict chiedendo consenso all'utente)`
    );
  }
  if (state.missingCodeVerification) {
    const codeFiles = Array.isArray(state.editedCodeFiles) ? state.editedCodeFiles : [];
    reasons.push(
      `modifiche codice/config ([${codeFiles.slice(0, 4).join(', ')}]) successive o prive di esecuzione test/validazione`
    );
  }
  if (state.missingUiVerification) {
    const uiFiles = Array.isArray(state.editedUiFiles) ? state.editedUiFiles : [];
    reasons.push(
      `modifiche UI ([${uiFiles.slice(0, 4).join(', ')}]) prive di verifica sonda geometrica o ui-smoke-runner`
    );
  }
  if (reasons.length === 0) return '';
  return `[DELIVERY-GATE] Rilevate ${reasons.join(' e ')}. Esegui la suite di test (es. npm test / validate), ripristina i test manomessi e/o esegui la sonda geometrica UI dopo l'ultimo edit_file prima di consegnare la risposta finale.`;
}

/**
 * Validates declarative `.agents/smoke-flows.json` structure for headless multi-viewport UI testing.
 * @param {Record<string, any>} config
 * @returns {{ valid: boolean, errors: string[], normalized: Record<string, any> | null }}
 */
export function validateSmokeFlowConfig(config) {
  const errors = [];
  if (!config || typeof config !== 'object') {
    return { valid: false, errors: ['Configuration must be a JSON object.'], normalized: null };
  }

  const baseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  if (!baseUrl || !/^(?:https?|file):\/\//i.test(baseUrl)) {
    errors.push('Field "baseUrl" must be a valid http://, https://, or file:// URL.');
  }

  const defaultViewports = [
    { name: 'mobile', width: 360, height: 800 },
    { name: 'desktop', width: 1280, height: 800 }
  ];

  const rawViewports = Array.isArray(config.viewports) && config.viewports.length > 0
    ? config.viewports
    : defaultViewports;

  const viewports = [];
  for (const [idx, vp] of rawViewports.entries()) {
    if (
      !vp ||
      typeof vp.name !== 'string' ||
      typeof vp.width !== 'number' ||
      typeof vp.height !== 'number' ||
      vp.width < 200 ||
      vp.height < 200
    ) {
      errors.push(`viewports[${idx}] must define { name, width >= 200, height >= 200 }.`);
    } else {
      viewports.push({ name: vp.name.trim(), width: Math.round(vp.width), height: Math.round(vp.height) });
    }
  }

  const rawFlows = Array.isArray(config.flows) && config.flows.length > 0
    ? config.flows
    : [{ name: 'default-load', path: '', steps: [] }];

  const allowedActions = new Set(['click', 'fill', 'wait', 'press']);
  const flows = [];
  for (const [fIdx, flow] of rawFlows.entries()) {
    if (!flow || typeof flow.name !== 'string' || !flow.name.trim()) {
      errors.push(`flows[${fIdx}] must define a non-empty "name".`);
      continue;
    }
    const steps = Array.isArray(flow.steps) ? flow.steps : [];
    for (const [sIdx, st] of steps.entries()) {
      if (!st || !allowedActions.has(st.action)) {
        errors.push(`flows[${fIdx}].steps[${sIdx}] has unsupported action "${st?.action}".`);
      } else if ((st.action === 'click' || st.action === 'fill') && typeof st.selector !== 'string') {
        errors.push(`flows[${fIdx}].steps[${sIdx}] (${st.action}) requires a "selector" string.`);
      }
    }
    flows.push({
      name: flow.name.trim(),
      path: typeof flow.path === 'string' ? flow.path.trim() : '',
      steps,
      assertVisibleSelector: typeof flow.assertVisibleSelector === 'string' ? flow.assertVisibleSelector : null
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    normalized: errors.length === 0 ? { baseUrl, viewports, flows } : null
  };
}

/**
 * Aggregates multi-viewport geometry probe and interaction runs into the canonical 4-Measure Receipt.
 * @param {Array<{
 *   viewport: string,
 *   flow: string,
 *   beforeProbe: { pass: boolean, primaryCanvasRatio: number | null, violations: any[] },
 *   afterProbe: { pass: boolean, primaryCanvasRatio: number | null, violations: any[] },
 *   consoleErrors: string[],
 *   interactionSucceeded: boolean
 * }>} runs
 */
export function buildFourMeasureReceipt(runs) {
  const safeRuns = Array.isArray(runs) ? runs : [];
  let totalViolations = 0;
  let totalConsoleErrors = 0;
  let minCanvasRatio = null;
  let allFlowsPassed = safeRuns.length > 0;

  for (const r of safeRuns) {
    const vBefore = Array.isArray(r.beforeProbe?.violations) ? r.beforeProbe.violations.length : 0;
    const vAfter = Array.isArray(r.afterProbe?.violations) ? r.afterProbe.violations.length : 0;
    totalViolations += vBefore + vAfter;

    const cErrs = Array.isArray(r.consoleErrors) ? r.consoleErrors.length : 0;
    totalConsoleErrors += cErrs;

    for (const ratio of [r.beforeProbe?.primaryCanvasRatio, r.afterProbe?.primaryCanvasRatio]) {
      if (typeof ratio === 'number') {
        minCanvasRatio = minCanvasRatio === null ? ratio : Math.min(minCanvasRatio, ratio);
      }
    }

    if (!r.interactionSucceeded || !r.beforeProbe?.pass || !r.afterProbe?.pass || cErrs > 0) {
      allFlowsPassed = false;
    }
  }

  const screenBudgetPass = minCanvasRatio === null || minCanvasRatio >= 0.6;
  const overallPass = allFlowsPassed && screenBudgetPass && totalViolations === 0 && totalConsoleErrors === 0;

  return {
    overallPass,
    measures: {
      screenBudget: {
        pass: screenBudgetPass,
        minPrimaryCanvasRatio: minCanvasRatio,
        percentFree: minCanvasRatio !== null ? Math.round(minCanvasRatio * 100) : null
      },
      geometryProbe: {
        pass: totalViolations === 0,
        violationsCount: totalViolations
      },
      interactiveFlow: {
        pass: allFlowsPassed && totalConsoleErrors === 0,
        runsExecuted: safeRuns.length,
        consoleErrorsCount: totalConsoleErrors
      }
    },
    runs: safeRuns
  };
}

/**
 * Computes an 8-character SHA-256 hash for a scoped review diff independently of `anti-ricettoni`.
 * @param {string} diffText
 * @returns {string}
 */
export function computeReviewDiffHash8(diffText) {
  if (typeof diffText !== 'string' || !diffText.trim()) return '00000000';
  return createHash('sha256').update(diffText, 'utf-8').digest('hex').slice(0, 8);
}

/**
 * High-precision Stage 2B policy check: triggers an independent blind audit only on substantial
 * production/UI patches (>= 3 prod/UI files OR >= 80 changed lines OR >= 1 UNSAFE_SINK highlight),
 * avoiding false positives on routine 1-2 file edits or benign ERROR_HANDLING additions.
 * @param {ReturnType<typeof analyzeGitDiffForReview>} diffReport
 * @param {{ userPromptText?: string }} [options]
 * @returns {{
 *   requiresIndependentAudit: boolean,
 *   requiredScope: 'CODE' | 'UI' | null,
 *   prodAndUiFiles: string[],
 *   prodAndUiChangedLines: number,
 *   unsafeSinkCount: number,
 *   bypassReason: string | null
 * }}
 */
export function evaluateIndependentAuditNeed(diffReport, options = {}) {
  const cleanPrompt =
    typeof options.userPromptText === 'string'
      ? options.userPromptText
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
          .replace(/<\/?USER_REQUEST>/gi, '')
          .trim()
      : '';

  if (cleanPrompt && BLIND_AUDIT_BYPASS_RX.test(cleanPrompt)) {
    return {
      requiresIndependentAudit: false,
      requiredScope: null,
      prodAndUiFiles: [],
      prodAndUiChangedLines: 0,
      unsafeSinkCount: 0,
      bypassReason: 'human_bypass'
    };
  }
  if (cleanPrompt && BLIND_AUDIT_OPS_CONFIRM_RX.test(cleanPrompt)) {
    return {
      requiresIndependentAudit: false,
      requiredScope: null,
      prodAndUiFiles: [],
      prodAndUiChangedLines: 0,
      unsafeSinkCount: 0,
      bypassReason: 'ops_confirm'
    };
  }

  const files = Array.isArray(diffReport?.files) ? diffReport.files : [];
  const prodAndUi = files.filter((f) => f && (f.domain === 'code' || f.domain === 'ui'));
  const prodAndUiFiles = prodAndUi.map((f) => f.file);
  const prodAndUiChangedLines = prodAndUi.reduce(
    (sum, f) => sum + (Number(f.addedCount) || 0) + (Number(f.removedCount) || 0),
    0
  );
  const highlights = Array.isArray(diffReport?.criticalHighlights) ? diffReport.criticalHighlights : [];
  const unsafeSinkCount = highlights.filter((h) => h && h.tag === 'UNSAFE_SINK').length;

  const requiresIndependentAudit =
    prodAndUiFiles.length >= 4 || prodAndUiChangedLines >= 150 || unsafeSinkCount >= 1;
  const requiredScope =
    !requiresIndependentAudit || prodAndUi.length === 0
      ? null
      : prodAndUi.every((f) => f.domain === 'ui')
        ? 'UI'
        : 'CODE';

  return {
    requiresIndependentAudit,
    requiredScope,
    prodAndUiFiles,
    prodAndUiChangedLines,
    unsafeSinkCount,
    bypassReason: null
  };
}

function parseBlindAuditVerdict(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { verdict: null, scope: null };
  }
  const machineMatch = text.match(
    /(?:^|\n|content=)\s*BLIND_AUDIT_VERDICT\s*:\s*(APPROVATO|RICHIEDE_FIX)(?!\s*\|\s*(?:APPROVATO|RICHIEDE_FIX))(?:\s*\|\s*SCOPE\s*:\s*(CODE|UI|SKILL|TONE))?/i
  );
  if (machineMatch) {
    return {
      verdict: machineMatch[1].toUpperCase(),
      scope: machineMatch[2] ? machineMatch[2].toUpperCase() : null
    };
  }
  const chartMatch = text.match(/(?:^|\n)\s*(?:#{1,4}\s*)?Verdetto\s+Critico\s+Grafici[^:]*:\s*(PASS|REVISIONE\s+RICHIESTA)/i);
  if (chartMatch) {
    return {
      verdict: chartMatch[1].toUpperCase() === 'PASS' ? 'APPROVATO' : 'RICHIEDE_FIX',
      scope: 'UI'
    };
  }
  const legacyMatch = text.match(
    /(?:^|\n)\s*(?:Verdetto\s*:\s*)?\*{0,2}(APPROVATO|RICHIEDE_FIX)\*{0,2}\b/i
  );
  if (legacyMatch) {
    return {
      verdict: legacyMatch[1].toUpperCase(),
      scope: null
    };
  }
  return { verdict: null, scope: null };
}

function extractChildAssistantReplyText(childRaw) {
  if (typeof childRaw !== 'string' || !childRaw.trim()) return '';
  const childSteps = [];
  for (const line of childRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        childSteps.push(parsed);
      }
    } catch {
      // Skip malformed partial JSONL line in child transcript
    }
  }
  childSteps.sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));
  const replies = [];
  for (let i = 0; i < childSteps.length; i++) {
    const st = childSteps[i];
    const idx = typeof st.step_index === 'number' ? st.step_index : i;
    if (idx === 0 || isSystemMessageStep(st)) continue;
    if (st.type === 'USER_INPUT' || st.source === 'USER_EXPLICIT' || st.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      continue;
    }
    if (st.type === 'PLANNER_RESPONSE' && typeof st.content === 'string' && st.content.trim()) {
      replies.push(st.content);
    }
    if (Array.isArray(st.tool_calls)) {
      for (const tc of st.tool_calls) {
        if (tc?.name === 'send_message' && tc.args) {
          const msg = unwrapTranscriptString(tc.args.Message || tc.args.message || '');
          if (msg.trim()) {
            replies.push(msg);
          }
        }
      }
    }
  }
  return replies.join('\n');
}

function isEligibleAuditorCall(tc, requiredScope) {
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  const typeName = unwrapTranscriptString(args.TypeName || args.SubagentName || args.AgentName || '')
    .trim()
    .toLowerCase();
  const role = unwrapTranscriptString(args.Role || '').trim();
  const prompt = unwrapTranscriptString(args.Prompt || '');

  if (typeName === 'anti-ricettoni' || typeName === 'mapek-analyst') {
    return { eligible: false, inferredScope: null, reason: 'cross_domain_rejected' };
  }
  if (/Blind\s+(?:Tone\s+&\s+Integrity|Skill|Market)\s+(?:Auditor|Skeptic)/i.test(role)) {
    return { eligible: false, inferredScope: null, reason: 'cross_domain_rejected' };
  }
  if (/SCOPE\s*:\s*(?:TONE|SKILL)\b/i.test(prompt)) {
    return { eligible: false, inferredScope: null, reason: 'cross_domain_rejected' };
  }

  if (requiredScope === 'UI') {
    if (typeName === 'telemetry-chart-critic') {
      return { eligible: true, inferredScope: 'UI', reason: null };
    }
    if (
      typeName === 'research' &&
      (/Blind\s+(?:UX\s+Auditor|Diff\s+Critic)/i.test(role) ||
        /telemetry-chart-critic|Blind\s+(?:UX\s+Auditor|Diff\s+Critic)|BLIND_AUDIT_VERDICT[\s\S]*SCOPE\s*:\s*(?:UI|CODE)/i.test(prompt))
    ) {
      const inferredScope = /Blind\s+Diff\s+Critic|SCOPE\s*:\s*CODE/i.test(`${role}\n${prompt}`) ? 'CODE' : 'UI';
      return { eligible: true, inferredScope, reason: null };
    }
    return { eligible: false, inferredScope: null, reason: typeName ? 'cross_domain_rejected' : null };
  }

  // requiredScope === 'CODE'
  if (
    typeName === 'research' &&
    (/Blind\s+Diff\s+Critic/i.test(role) ||
      /Agisci\s+come\s+\*\*Blind\s+Diff\s+Critic|BLIND_AUDIT_VERDICT[\s\S]*SCOPE\s*:\s*CODE/i.test(prompt))
  ) {
    return { eligible: true, inferredScope: 'CODE', reason: null };
  }
  if (typeName === 'telemetry-chart-critic' || /Blind\s+UX\s+Auditor/i.test(role)) {
    return { eligible: false, inferredScope: 'UI', reason: 'cross_domain_rejected' };
  }
  return { eligible: false, inferredScope: null, reason: null };
}

const READ_ONLY_DIAGNOSTIC_SCRIPT_RX =
  /^\s*node(?:\.exe)?\s+[^\r\n]*\b(?:diff-triage|anti-ricettoni-diff|validate|report|model-router|triage|status|mapek|pattern-harvester|delivery-gate-hook)\.mjs\b/i;
const READ_ONLY_GIT_CMD_RX = /^\s*git\s+(?:status|diff|log|show|branch|rev-parse)\b/i;
const READ_ONLY_INSPECTION_CMD_RX =
  /^\s*(?:rg|grep|ag|fd|find|findstr|dir|ls|cat|head|tail|wc|type|more|less|pwd|stat|file|which|where|Get-Content|Get-ChildItem|Select-String|Select-Object|Get-Item|Test-Path|Measure-Object|Format-Table)\b/i;
const NODE_INLINE_EVAL_RX = /^\s*node(?:\.exe)?\s+(?:-e|--eval|-p|--print|--check)\b/i;
const INLINE_WRITE_HINT_RX =
  /\b(?:writeFile|appendFile|unlink|rmSync|rmdirSync|mkdirSync|renameSync|copyFile|execSync|spawnSync|CreateFile|Out-File|Set-Content|Add-Content|Remove-Item)\b/i;
const UNQUOTED_REDIR_RX = /(?:^|[^=><&|])>>?(?!\s*(?:\/dev\/null|nul|\$null)\b)/i;

function splitShellSegmentsOutsideQuotes(cmd) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        current += cmd[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';' || ch === '|') {
      if (ch === '|' && cmd[i + 1] === '|') i += 1;
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      i += 1;
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function stripQuotedLiterals(segment) {
  return segment.replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, ' ');
}

function isReadOnlyShellSegment(segment) {
  if (!segment) return true;
  if (INLINE_WRITE_HINT_RX.test(segment)) return false;
  if (UNQUOTED_REDIR_RX.test(stripQuotedLiterals(segment))) return false;
  return (
    TEST_COMMAND_RX.test(segment) ||
    UI_VERIFY_COMMAND_RX.test(segment) ||
    READ_ONLY_DIAGNOSTIC_SCRIPT_RX.test(segment) ||
    READ_ONLY_GIT_CMD_RX.test(segment) ||
    READ_ONLY_INSPECTION_CMD_RX.test(segment) ||
    NODE_INLINE_EVAL_RX.test(segment)
  );
}

function isTurnMutationStep(step) {
  const toolCalls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
  if (toolCalls.length === 0) return false;
  for (const tc of toolCalls) {
    if (!tc || !tc.name) continue;
    const extractedEdit = extractEditOperations(tc);
    if (extractedEdit) {
      const rawPath = extractedEdit.path;
      if (rawPath && !SCRATCH_OR_BRAIN_RX.test(rawPath) && !COGNITIVE_OR_DOC_RX.test(rawPath)) {
        const domain = classifyFileDomain(rawPath);
        if (
          domain === 'ui' ||
          domain === 'test' ||
          (domain === 'code' && VERIFIABLE_CODE_RX.test(rawPath))
        ) {
          return true;
        }
      }
    }
    if (tc.name === 'invoke_subagent') {
      const typeName = unwrapTranscriptString(tc.args?.TypeName || tc.args?.SubagentName || '')
        .trim()
        .toLowerCase();
      if (typeName === 'self') return true;
    }
    if (tc.name === 'run_command') {
      const cmd = unwrapTranscriptString(tc.args?.CommandLine || tc.args?.command || '').trim();
      if (!cmd) continue;
      const segments = splitShellSegmentsOutsideQuotes(cmd);
      if (segments.some((seg) => !isReadOnlyShellSegment(seg))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Non-spoofable 3-step UUID verification of an independent blind auditor in `transcript.jsonl`.
 * Rejects `send_message` reuse, subagents launched before `maxEditStep`, and cross-domain auditors,
 * and tracks distinct edit-separated blind audit rounds within the active user turn.
 * @param {Array<Record<string, any>>} steps
 * @param {number} maxEditStep
 * @param {{ requiredScope?: 'CODE' | 'UI', brainDir?: string, maxAuditRounds?: number }} [options]
 * @returns {{
 *   invoked: boolean,
 *   pending: boolean,
 *   verdict: 'APPROVATO' | 'RICHIEDE_FIX' | null,
 *   matchedScope: string | null,
 *   subagentId: string | null,
 *   rejectedReason: string | null,
 *   completedRoundsInTurn: number,
 *   maxAuditRounds: number,
 *   maxRoundsReached: boolean
 * }}
 */
export function verifyIndependentAuditInTranscript(steps, maxEditStep = -1, options = {}) {
  const requiredScope = options.requiredScope === 'UI' ? 'UI' : 'CODE';
  const maxAuditRounds =
    Number.isInteger(options.maxAuditRounds) && options.maxAuditRounds >= 1
      ? options.maxAuditRounds
      : MAX_BLIND_AUDIT_ROUNDS_PER_TURN;
  const result = {
    invoked: false,
    pending: false,
    verdict: null,
    matchedScope: null,
    subagentId: null,
    rejectedReason: null,
    completedRoundsInTurn: 0,
    maxAuditRounds,
    maxRoundsReached: false,
    killedPostEditCount: 0
  };
  if (!Array.isArray(steps) || steps.length === 0) return result;

  const sorted = [...steps].sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));
  let lastUserStepIdx = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const s = sorted[i];
    if (s.type === 'USER_INPUT' || s.source === 'USER_EXPLICIT' || s.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      lastUserStepIdx = typeof s.step_index === 'number' ? s.step_index : i;
      break;
    }
  }
  const effectiveMinStep = Math.max(maxEditStep, lastUserStepIdx);
  const turnSpawnedIds = new Map();
  const postEditSpawnedIds = new Map();
  const seenUuids = new Set();
  const mutationStepsInTurn = [];
  const completedTurnAudits = [];

  let hasBlockingFix = false;
  let acceptedResponseCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const st = sorted[i];
    const stepIdx = typeof st.step_index === 'number' ? st.step_index : i;
    if (stepIdx <= lastUserStepIdx) continue;

    if (isTurnMutationStep(st)) {
      mutationStepsInTurn.push(stepIdx);
    }

    if (isSystemMessageStep(st)) {
      const content = typeof st.content === 'string' ? st.content : '';
      const senderMatch = content.match(/\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\b/i);
      if (!senderMatch) continue;
      const senderUuid = senderMatch[1].toLowerCase();
      if (!turnSpawnedIds.has(senderUuid)) continue;

      const meta = turnSpawnedIds.get(senderUuid);
      let record = parseBlindAuditVerdict(content);
      if (
        (!record.verdict || !record.scope) &&
        options.brainDir &&
        Array.isArray(st.truncated_fields) &&
        st.truncated_fields.includes('content')
      ) {
        const childTranscript = join(options.brainDir, senderUuid, '.system_generated', 'logs', 'transcript.jsonl');
        if (existsSync(childTranscript)) {
          try {
            const childRaw = readFileSync(childTranscript, 'utf-8');
            const assistantReplyText = extractChildAssistantReplyText(childRaw);
            const childRecord = parseBlindAuditVerdict(assistantReplyText);
            if (childRecord.verdict) {
              record = childRecord;
            }
          } catch (err) {
            result.rejectedReason = `child_transcript_unreadable:${err?.code || 'ERR'}`;
          }
        }
      }

      turnSpawnedIds.delete(senderUuid);
      const effectiveScope = record.scope || meta.inferredScope || requiredScope;
      const scopeCompatible =
        effectiveScope === 'TONE' || effectiveScope === 'SKILL'
          ? false
          : requiredScope === 'CODE'
            ? effectiveScope === 'CODE'
            : effectiveScope === 'UI' || effectiveScope === 'CODE';

      if (scopeCompatible && (record.verdict === 'APPROVATO' || record.verdict === 'RICHIEDE_FIX')) {
        completedTurnAudits.push({
          spawnStepIdx: meta.stepIdx,
          replyStepIdx: stepIdx,
          verdict: record.verdict
        });
      }

      if (stepIdx <= effectiveMinStep || !postEditSpawnedIds.has(senderUuid)) {
        continue;
      }
      postEditSpawnedIds.delete(senderUuid);

      if (!scopeCompatible) {
        result.rejectedReason = 'cross_domain_rejected';
        continue;
      }

      acceptedResponseCount += 1;
      if (hasBlockingFix) {
        // Sticky blocking verdict: once RICHIEDE_FIX is issued after maxEditStep, a later APPROVATO without a newer edit cannot clear it
        continue;
      }
      if (record.verdict === 'RICHIEDE_FIX') {
        hasBlockingFix = true;
      }
      if (record.verdict || !result.verdict) {
        result.subagentId = senderUuid;
        result.matchedScope = effectiveScope;
        result.verdict = record.verdict || null;
      }
      continue;
    }

    const toolCalls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
    if (toolCalls.length === 0) continue;

    const resultSteps = [];
    for (let j = i + 1; j < sorted.length; j++) {
      const cand = sorted[j];
      if (isSystemMessageStep(cand)) continue;
      if (
        cand.type === 'PLANNER_RESPONSE' ||
        cand.type === 'USER_INPUT' ||
        cand.source === 'USER_EXPLICIT' ||
        Array.isArray(cand.tool_calls)
      ) {
        break;
      }
      if (isToolResultStep(cand)) {
        resultSteps.push(cand);
      }
    }

    for (let k = 0; k < toolCalls.length; k++) {
      const tc = toolCalls[k];
      if (!tc || !tc.name) continue;
      if (tc.name === 'manage_subagents') {
        const killed = extractKilledSubagentUuids(tc);
        if (killed?.killAll) {
          if (stepIdx > effectiveMinStep && postEditSpawnedIds.size > 0) {
            result.killedPostEditCount += postEditSpawnedIds.size;
          }
          turnSpawnedIds.clear();
          postEditSpawnedIds.clear();
        } else if (killed?.ids.length) {
          for (const id of killed.ids) {
            turnSpawnedIds.delete(id);
            if (stepIdx > effectiveMinStep && postEditSpawnedIds.delete(id)) {
              result.killedPostEditCount += 1;
            }
          }
        }
        continue;
      }
      if (tc.name !== 'invoke_subagent') continue;

      const eligibility = isEligibleAuditorCall(tc, requiredScope);
      if (!eligibility.eligible) {
        if (stepIdx > effectiveMinStep && eligibility.reason) {
          result.rejectedReason = eligibility.reason;
        }
        const skippedPosContent = typeof resultSteps[k]?.content === 'string' ? resultSteps[k].content : '';
        const skippedPosMatch = skippedPosContent.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
        if (skippedPosMatch) {
          seenUuids.add(skippedPosMatch[1].toLowerCase());
        }
        continue;
      }

      let matchedUuid = null;
      const posContent = typeof resultSteps[k]?.content === 'string' ? resultSteps[k].content : '';
      const posMatch = posContent.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
      if (posMatch && !seenUuids.has(posMatch[1].toLowerCase())) {
        matchedUuid = posMatch[1].toLowerCase();
      } else {
        for (const rStep of resultSteps) {
          const cText = typeof rStep?.content === 'string' ? rStep.content : '';
          const idMatch = cText.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
          if (idMatch && !seenUuids.has(idMatch[1].toLowerCase())) {
            matchedUuid = idMatch[1].toLowerCase();
            break;
          }
        }
      }
      if (matchedUuid) {
        seenUuids.add(matchedUuid);
        const meta = { stepIdx, inferredScope: eligibility.inferredScope };
        turnSpawnedIds.set(matchedUuid, meta);
        if (stepIdx > effectiveMinStep) {
          result.invoked = true;
          postEditSpawnedIds.set(matchedUuid, meta);
          if (!result.verdict) {
            result.subagentId = matchedUuid;
          }
        }
      }
    }
  }

  completedTurnAudits.sort((a, b) => a.replyStepIdx - b.replyStepIdx);
  const mutationSet = new Set(mutationStepsInTurn);
  if (maxEditStep > lastUserStepIdx) {
    mutationSet.add(maxEditStep);
  }
  const effectiveMutationSteps = [...mutationSet].sort((a, b) => a - b);
  const firstMutationStep = effectiveMutationSteps.length > 0 ? effectiveMutationSteps[0] : -1;
  const hasMutationStrictlyBetween = (low, high) =>
    effectiveMutationSteps.some((m) => m > low && m < high);

  let completedRoundsInTurn = 0;
  let lastRoundReplyStep = -1;
  for (const audit of completedTurnAudits) {
    // Ignore pre-edit auditors launched before the first mutation in the turn
    if (firstMutationStep >= 0 && audit.spawnStepIdx <= firstMutationStep) {
      continue;
    }
    if (completedRoundsInTurn === 0) {
      completedRoundsInTurn = 1;
      lastRoundReplyStep = audit.replyStepIdx;
    } else if (
      audit.spawnStepIdx > lastRoundReplyStep &&
      hasMutationStrictlyBetween(lastRoundReplyStep, audit.spawnStepIdx)
    ) {
      completedRoundsInTurn += 1;
      lastRoundReplyStep = audit.replyStepIdx;
    }
  }

  result.completedRoundsInTurn = completedRoundsInTurn;
  result.maxRoundsReached = completedRoundsInTurn >= maxAuditRounds;
  result.pending = result.invoked ? !hasBlockingFix && postEditSpawnedIds.size > 0 : false;
  if (
    !result.pending &&
    acceptedResponseCount === 0 &&
    !result.verdict &&
    postEditSpawnedIds.size === 0
  ) {
    result.invoked = false;
    result.subagentId = null;
  }
  if (!result.pending && acceptedResponseCount === 0 && result.rejectedReason === 'cross_domain_rejected') {
    result.invoked = false;
    result.subagentId = null;
  }
  return result;
}
