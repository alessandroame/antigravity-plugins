/**
 * Headless Review, Test Integrity & Transcript Delivery Verification Engine
 * Pure Node.js core module (zero browser globals) powering:
 *  1. Dynamic repository unit-test discovery (anti-hardcoding)
 *  2. Unified Git diff triage, test-tampering guard, and faux-test detection
 *  3. Transcript-verified delivery gate (ensuring tests/probes run AFTER final edits)
 *  4. Declarative UI smoke-flow config validation and 4-measure receipt aggregation
 */

import { existsSync, readdirSync } from 'node:fs';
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

const UI_VERIFY_MCP_TOOLS = new Set([
  'evaluate_script',
  'take_screenshot',
  'take_snapshot',
  'mcp_chrome-devtools_evaluate_script',
  'mcp_chrome-devtools_take_screenshot',
  'mcp_chrome-devtools_take_snapshot'
]);

const SUBAGENT_PROMPT_RX =
  /Skill Attive \((?:Alpha|Beta|Gamma|Delta|Epsilon|Track\s+[A-Za-z]+)|Agisci esclusivamente come \*\*Subagent|Sei \*\*Subagent|Sei il subagent \*\*|Sfidante [AB]|Giudice Cieco|Blind Diff Critic|Subagent Anti-Ricettoni|ANTI_RICETTONI_MODE:\s*(?:PRE-EDIT|POST-EDIT)|\[Message\]\s+timestamp=[^\]]+sender=[0-9a-f-]{36}/i;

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
    lastPassingTestStep: -1,
    lastPassingUiVerifyStep: -1,
    editedCodeFiles: [],
    editedCodeFullPaths: [],
    editedUiFiles: [],
    tamperedTestDetails: [],
    turnStartMs: 0,
    usedShellOrSubagentInTurn: false,
    allowTestEdits: false,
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
  let lastPassingTestStep = -1;
  let lastPassingUiVerifyStep = -1;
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

    if (step.type === 'SYSTEM_MESSAGE' || step.source === 'SYSTEM') {
      const senderMatch = stepContent.match(/\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\b/i);
      if (senderMatch) {
        pendingSubagentIds.delete(senderMatch[1].toLowerCase());
        lastSubagentReplyStep = stepIdx;
      }
    }

    // Look ahead one step to detect explicit command failure
    const nextStep = turnSteps[i + 1];
    const nextFailed =
      nextStep &&
      (nextStep.status === 'ERROR' ||
        (typeof nextStep.content === 'string' && /Command exited with code [^0]/i.test(nextStep.content)));

    for (const tc of toolCalls) {
      if (!tc || !tc.name) continue;
      const name = tc.name;
      const args = tc.args || {};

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
      if (name === 'ask_question') {
        lastAskQuestionStep = stepIdx;
      }

      if (
        name === 'edit_file' ||
        name === 'write_file' ||
        name === 'replace_file_content' ||
        name === 'multi_replace_file_content'
      ) {
        const rawPath = unwrapNormalizedPath(args.Path || args.TargetFile || '');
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
              testEditOps.push({
                stepIdx,
                name,
                path: shortPath,
                target: String(args.Target || args.TargetContent || ''),
                replacement: String(args.Replacement || args.ReplacementContent || args.Content || '')
              });
            }
          }
        }
      }

      if (name === 'run_command') {
        usedShellOrSubagentInTurn = true;
      }
      if (name === 'run_command' && !nextFailed) {
        const cmd = unwrapNormalizedPath(args.CommandLine || '');
        if (TEST_COMMAND_RX.test(cmd)) {
          lastPassingTestStep = stepIdx;
        }
        if (UI_VERIFY_COMMAND_RX.test(cmd)) {
          lastPassingUiVerifyStep = stepIdx;
        }
      }

      if (!nextFailed) {
        const mcpToolName = name === 'call_mcp_tool' ? String(args.ToolName || '') : name;
        if (UI_VERIFY_MCP_TOOLS.has(mcpToolName)) {
          lastPassingUiVerifyStep = stepIdx;
        }
      }
    }
  }

  // Do not block intermediate turns waiting on user answers or in-flight subagents (Reactive Wakeup)
  const maxEditStep = Math.max(lastCodeEditStep, lastUiEditStep);
  const awaitingInFlightSubagent =
    lastSubagentSpawnStep > maxEditStep &&
    (pendingSubagentIds.size > 0 || lastSubagentReplyStep < lastSubagentSpawnStep);
  if (lastAskQuestionStep > maxEditStep || awaitingInFlightSubagent) {
    return {
      ...baseResult,
      turnStartMs,
      usedShellOrSubagentInTurn,
      allowTestEdits,
      editedCodeFullPaths: [...codeFullPathsSet],
      skippedReason: awaitingInFlightSubagent ? 'awaiting_subagent_wakeup' : 'awaiting_subagent_or_user'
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

  const reasons = [];
  if (testIntegrityViolation) {
    reasons.push(
      `manomissione non autorizzata di asserzioni preesistenti o faux-test nei test ([${tamperedTestDetails.slice(0, 3).join('; ')}]) durante una modifica applicativa (ripristina il test con git checkout o applica Stop-on-Test-Conflict chiedendo consenso all'utente)`
    );
  }
  if (missingCodeVerification) {
    reasons.push(
      `modifiche codice/config ([${[...codeFilesSet].slice(0, 4).join(', ')}]) successive o prive di esecuzione test/validazione`
    );
  }
  if (missingUiVerification) {
    reasons.push(
      `modifiche UI ([${[...uiFilesSet].slice(0, 4).join(', ')}]) prive di verifica sonda geometrica o ui-smoke-runner`
    );
  }

  const reasonIt = ok
    ? ''
    : `[DELIVERY-GATE] Rilevate ${reasons.join(' e ')}. Esegui la suite di test (es. npm test / validate), ripristina i test manomessi e/o esegui la sonda geometrica UI dopo l'ultimo edit_file prima di consegnare la risposta finale.`;

  return {
    ok,
    skippedReason: null,
    missingCodeVerification,
    missingUiVerification,
    testIntegrityViolation,
    lastCodeEditStep,
    lastUiEditStep,
    lastPassingTestStep,
    lastPassingUiVerifyStep,
    editedCodeFiles: [...codeFilesSet],
    editedCodeFullPaths: [...codeFullPathsSet],
    editedUiFiles: [...uiFilesSet],
    tamperedTestDetails,
    turnStartMs,
    usedShellOrSubagentInTurn,
    allowTestEdits,
    reasonIt
  };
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
