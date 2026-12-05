// Headless First-Principles & Anti-Heuristic ("Anti-Ricettoni") Diff & Transcript Engine
// Pure Node.js ESM module (zero browser globals, zero external dependencies).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DEFAULT_STRICT_FIRST_PRINCIPLES_RX =
  /(?:^|\/)(?:aero|physics|dynamics|kinematics|cueing|canopylab|solver|flightengine|scoring|forecast|calibration)(?:\/|$)|(?:flightengine|aerodynamics|apparentmass| solver)\.[a-z0-9]+$/i;

const DEFAULT_ACTUATOR_SAFETY_RX =
  /(?:^|\/)(?:washout|actuator|safety|hardware|hil)[^/]*\.[a-z0-9]+$/i;

const DEFAULT_BOUNDARY_IO_RX =
  /(?:^|\/)(?:ui|views|components|pages|routes|controllers|dto|cli|bridge|config|presets)(?:\/|$)/i;

const DEFAULT_EXEMPT_SCAN_RX =
  /(?:^|\/)(?:tests?|__tests__|fixtures|__fixtures__|docs|archive|node_modules|\.git|\.gemini|\.agents\/(?:worklog\.d|archive))\/|(?:_test|\.(?:test|spec))\.[a-z0-9]+$|(?:Test|Tests|Spec)\.(?:cs|kt|kts|java|swift|scala)$|(?:^|\/)(?:validate\.mjs|anti-ricettoni[^/]*\.m?js|README\.md|MEMORY\.md|WORKLOG\.md|DESIDERATA\.md|NOTES\.md)$|\.(?:md|css|scss|less|html|svg|png|jpg|webp|lock)$/i;

const HUMAN_BYPASS_RX =
  /\b(?:senza\s+anti-ricettoni|bypass\s+anti-ricettoni)\b|(?:^|\s)\/no-anti-ricettoni\b/i;

const USER_TEST_REALIGN_RX =
  /\b(?:riallinea(?:re)?\s+(?:i\s+test|la\s+soglia)|aggiorna(?:re)?\s+(?:i\s+test|la\s+soglia(?:\s+del\s+test)?)|modifica(?:re)?\s+i\s+test|cambia(?:re)?\s+la\s+soglia|--allow-test-edits)\b/i;

const OPS_OR_CONFIRM_RX =
  /^\s*(?:si|sì|ok|vai|procedi|fallo|confermo|commit(?:\s+e\s+push)?|chiudi\s+lavorazione|\/(?:memory-sync|take-note|review-notes|next-step|handoff|plugin-analytics|telemetry-export|model-router|mapek|pattern-harvester))\s*[.!]?\s*$/i;

const READONLY_PROMPT_RX =
  /^\s*(?:\/how-its-made\b|spiega\b|dove\s+si\s+trova\b|cos['’]?\s*[eè]\b|perch[eé]\b|qual\s*[eè]\b|guarda\b|controlla\b|mostrami\b)|(?:\bsenza\s+modificare\b|\bnon\s+modificare\b|\bsola\s+lettura\b|\bcollidiamo\b)/i;

const PHYSICS_OR_ALGO_INTENT_RX =
  /\b(?:fisic[ao]|aerodinam\w*|cinematic\w*|pendol\w*|coppia|momento|inerzi\w*|beccheggio|rollio|imbardata|surge|cabrata|picchiata|spirale|stallo|chiusura|termic\w*|portanza|resistenza|polare|washout|xpbd|ode|quatern\w*|scoring|algoritm\w*|calibra\w*|smoothing|filtro|ricetton\w*)\b/i;

const ACADEMIC_JARGON_RX =
  /\b(?:Prandtl|Wagner|Sears|Munk|Kutta|Joukowski|Glauert|Kelvin|Helmholtz|Reynolds|Navier|Coriolis|Goman|Khrabrov|Helmbold|Barrows|Lissaman|Kalman|Bayes|Gibbs|Runge|Lagrange|Euler)\b/i;

const ALLOWED_MATH_CONSTANTS = new Set([
  0,
  1,
  2,
  3,
  4,
  5,
  6,
  8,
  10,
  12,
  16,
  32,
  60,
  64,
  90,
  100,
  128,
  180,
  256,
  360,
  500,
  512,
  1000,
  1024,
  0.5,
  0.25,
  0.75,
  0.125,
  0.1,
  0.05,
  0.01,
  0.001,
  0.0001,
  1e-5,
  1e-6,
  1e-7,
  1e-8,
  1e-9,
  1e-12,
  3.6,
  9.8,
  9.81,
  9.80665,
  1.225,
  273.15,
  287.05,
  1013.25,
  101325
]);

function isAllowedNumericConstant(val) {
  if (!Number.isFinite(val)) return true;
  const abs = Math.abs(val);
  if (ALLOWED_MATH_CONSTANTS.has(abs)) return true;
  const knownRatios = [
    Math.PI,
    2 * Math.PI,
    0.5 * Math.PI,
    180 / Math.PI,
    Math.PI / 180,
    1 / 3,
    2 / 3,
    1 / 3.6,
    Math.SQRT2,
    Math.SQRT1_2
  ];
  for (const r of knownRatios) {
    if (Math.abs(abs - r) <= 1e-4) return true;
  }
  if (abs > 0 && abs <= 1e-3) {
    const log10 = Math.log10(abs);
    if (Math.abs(log10 - Math.round(log10)) < 1e-6) return true;
  }
  return false;
}

/**
 * String-aware JSONC parser that strips line/block comments and trailing commas
 * ONLY outside string literals, preserving glob patterns containing slash-star sequences.
 * @param {string} raw
 * @returns {{ data: any, error: string | null }}
 */
export function parseJsoncSafe(raw) {
  if (typeof raw !== 'string') {
    return { data: null, error: 'Input must be a string.' };
  }
  const src = raw.replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let quoteChar = '"';
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quoteChar) {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      quoteChar = '"';
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas outside strings
  let cleaned = '';
  inString = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (ch === '\\' && j + 1 < out.length) {
        cleaned += out[++j];
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (out[k] === '}' || out[k] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  try {
    return { data: JSON.parse(cleaned), error: null };
  } catch (err) {
    return { data: null, error: err.message };
  }
}

/**
 * Compiles a normalized POSIX glob into a RegExp without external dependencies.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
  const norm = String(pattern || '')
    .replace(/\\+/g, '/')
    .replace(/^\.\//, '')
    .trim();
  let rx = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        rx += '(?:.+/)?';
        i += 3;
      } else {
        rx += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      rx += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      rx += '[^/]';
      i += 1;
    } else if ('+.^$|()[]{}'.includes(ch)) {
      rx += '\\' + ch;
      i += 1;
    } else {
      rx += ch;
      i += 1;
    }
  }
  rx += '$';
  return new RegExp(rx, 'i');
}

/**
 * Loads optional `<repoRoot>/.agents/anti-ricettoni.json` layer configuration.
 * @param {string} [repoRoot]
 */
export function loadWorkspaceAntiRicettoniConfig(repoRoot) {
  const base = {
    valid: true,
    hasManifest: false,
    errors: [],
    strictMatchers: [],
    actuatorMatchers: [],
    boundaryMatchers: [],
    exemptMatchers: [],
    domainInvariants: []
  };
  if (!repoRoot || typeof repoRoot !== 'string') return base;
  const manifestPath = join(resolve(repoRoot), '.agents', 'anti-ricettoni.json');
  if (!existsSync(manifestPath)) return base;

  const raw = readFileSync(manifestPath, 'utf-8');
  const { data, error } = parseJsoncSafe(raw);
  if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ...base,
      valid: false,
      hasManifest: true,
      errors: [`Invalid .agents/anti-ricettoni.json: ${error || 'root must be a JSON object'}`]
    };
  }

  const compileList = (arr, fieldName) => {
    if (arr === undefined) return [];
    if (!Array.isArray(arr) || !arr.every((x) => typeof x === 'string' && x.trim().length > 0)) {
      base.errors.push(`Field "${fieldName}" in .agents/anti-ricettoni.json must be an array of non-empty glob strings.`);
      return [];
    }
    return arr.map((g) => globToRegExp(g));
  };

  const strictMatchers = compileList(data.strictFirstPrinciplesGlobs || data.protectedGlobs, 'strictFirstPrinciplesGlobs');
  const actuatorMatchers = compileList(data.actuatorSafetyGlobs, 'actuatorSafetyGlobs');
  const boundaryMatchers = compileList(data.boundaryIoGlobs, 'boundaryIoGlobs');
  const exemptMatchers = compileList(data.excludeGlobs || data.exemptGlobs, 'excludeGlobs');
  const domainInvariants = Array.isArray(data.domainInvariants)
    ? data.domainInvariants.filter((x) => typeof x === 'string' && x.trim())
    : [];

  return {
    valid: base.errors.length === 0,
    hasManifest: true,
    errors: base.errors,
    strictMatchers,
    actuatorMatchers,
    boundaryMatchers,
    exemptMatchers,
    domainInvariants
  };
}

/**
 * Classifies a repository-relative path into an Anti-Ricettoni archetype.
 * @param {string} filePath
 * @param {ReturnType<typeof loadWorkspaceAntiRicettoniConfig>} [config]
 * @returns {'exempt' | 'test' | 'actuator_safety_and_filtering' | 'strict_first_principles' | 'boundary_io_and_config' | 'general_code'}
 */
export function classifyAntiRicettoniLayer(filePath, config) {
  const norm = String(filePath || '')
    .replace(/\\+/g, '/')
    .replace(/^\.\//, '');
  if (!norm) return 'exempt';

  if (
    /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+\.py$|(?:_test|\.(?:test|spec))\.[a-z0-9]+$/i.test(norm) ||
    /(?:^|\/)(?:[A-Za-z0-9_.-]+\.Tests?|[a-z0-9_]+Test)\/|(?:^|\/|[a-z0-9_])(?:Test|Tests|Spec)\.(?:cs|kt|kts|java|swift|scala)$/.test(norm)
  ) {
    return 'test';
  }

  if (DEFAULT_EXEMPT_SCAN_RX.test(norm)) return 'exempt';
  if (config?.exemptMatchers?.some((rx) => rx.test(norm))) return 'exempt';
  if (config?.actuatorMatchers?.some((rx) => rx.test(norm))) return 'actuator_safety_and_filtering';
  if (config?.strictMatchers?.some((rx) => rx.test(norm))) return 'strict_first_principles';
  if (config?.boundaryMatchers?.some((rx) => rx.test(norm))) return 'boundary_io_and_config';

  if (DEFAULT_ACTUATOR_SAFETY_RX.test(norm)) return 'actuator_safety_and_filtering';
  if (DEFAULT_STRICT_FIRST_PRINCIPLES_RX.test(norm)) return 'strict_first_principles';
  if (DEFAULT_BOUNDARY_IO_RX.test(norm)) return 'boundary_io_and_config';
  return 'general_code';
}

/**
 * Strips comments and string literal bodies while preserving exact line count (`\n`).
 * Prevents false positives when code contains string messages or regex patterns.
 * @param {string} text
 * @returns {string}
 */
export function stripCommentsAndStringsPreservingLines(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = '';
  let i = 0;
  let state = 'CODE';
  let quote = '';

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (state === 'LINE_COMMENT') {
      if (ch === '\n') {
        out += '\n';
        state = 'CODE';
      }
      i += 1;
      continue;
    }

    if (state === 'BLOCK_COMMENT') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i += 2;
        state = 'CODE';
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }

    if (state === 'STRING') {
      if (ch === '\\' && i + 1 < text.length) {
        out += next === '\n' ? '\n' : '  ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        out += quote;
        state = 'CODE';
        i += 1;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }

    // state === 'CODE'
    if (ch === '/' && next === '/') {
      state = 'LINE_COMMENT';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'BLOCK_COMMENT';
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      state = 'STRING';
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const BOUNDED_GATE_EXPR_RX =
  /\b(?:Clamp01|SmoothStep|SmootherStep|Tanh|tanh|atan|Atan|erf|coerceIn|np\.clip)\s*\(|\b(?:Clamp|clamp)\s*\([^,;]+,\s*(?:0(?:\.0)?f?|-1(?:\.0)?f?)\s*,\s*1(?:\.0)?f?\s*\)|(?:Math|Mathf|SimMath)\.(?:Min|min)\s*\([^;]+(?:Math|Mathf|SimMath)\.(?:Max|max)\s*\(|\b1(?:\.0)?\s*\/\s*\(\s*1(?:\.0)?\s*\+\s*(?:Math\.|Mathf\.|np\.|math\.)?[Ee]xp\s*\(|\(\s*([A-Za-z0-9_.]+)\s*\*\s*\1\s*\)\s*\/\s*\([^;]+\+\s*\1\s*\*\s*\1\s*\)|\b([A-Za-z0-9_.]+)\s*\/\s*\(\s*[0-9.eE+-]+\s*\+\s*(?:Math\.|Mathf\.|SimMath\.)?[Aa]bs\s*\(\s*\2\s*\)\s*\)|\b([A-Za-z0-9_.]+)\s*\*\s*\3\s*\*\s*\(\s*3(?:\.0)?\s*-\s*2(?:\.0)?\s*\*\s*\3\s*\)|\(\s*([A-Za-z0-9_.]+)\s*\+\s*(?:Math\.|Mathf\.|SimMath\.)?[Aa]bs\s*\(\s*\4\s*\)\s*\)\s*\*\s*0\.5\b|(?:<=?|>=?)\s*-?\d+(?:\.\d+)?\s*\?\s*(?:0(?:\.0)?|1(?:\.0)?)\s*:/;

function isIntrinsicSafeMathExemption(cleanLine, rawLine) {
  // 1. acos / asin domain clamp [-1, 1]
  if (/\b(?:Acos|Asin|acos|asin)\s*\([^;]*\b(?:Clamp|clamp)\s*\([^;]*-1(?:\.0)?\s*,\s*1(?:\.0)?/i.test(cleanLine)) {
    return true;
  }
  // 2. Singularity / division-by-zero epsilon guard: max(1e-9, denom) or < 1e-6
  if (/\b(?:Max|max)\s*\(\s*(?:1e-\d+|0\.0{3,}\d+)\b|\b1e-(?:[4-9]|1\d)\b/.test(cleanLine)) {
    return true;
  }
  // 3. Array / integer index bounds guard: clamp(i, 0, count - 1) or [Math.Clamp(...)]
  if (/\[\s*(?:Math\.|SimMath\.)?(?:Clamp|Min|Max)\s*\(|\b(?:Clamp|clamp)\s*\([^,]+,\s*0\s*,\s*[A-Za-z0-9_.]*(?:Length|Count|length|size)\s*-\s*1\s*\)/.test(cleanLine)) {
    return true;
  }
  // 4. Unilateral cable / contact extension: Max(0, L - L0) or Max(0, stretch / penetration)
  if (/\b(?:Max|max)\s*\(\s*0(?:\.0)?\s*,\s*[^;]*(?:Length|Rest|Slack|Stretch|Penetration|Contact|Depth|Extension)/i.test(rawLine)) {
    return true;
  }
  return false;
}

function isPureNonAlgebraicLine(cleanLine) {
  const t = cleanLine.trim();
  if (!t) return true;
  if (/^(?:import\b|export\s+\{|from\b|using\s+[A-Za-z0-9_.]+;|namespace\b|package\b|#include\b)/.test(t)) {
    return true;
  }
  if (/^[{}()[\];,]+$/.test(t)) return true;
  if (/^(?:console|logger|Debug|Trace)\.[a-zA-Z0-9_]+\s*\(/.test(t)) return true;
  return false;
}

function hasAlgebraicOperator(cleanLine) {
  if (isPureNonAlgebraicLine(cleanLine)) return false;
  return /(?:[+\-*/]=|\b(?:Math|Mathf|SimMath|Vec3|Vector3|Quat|Quaternion)\b|\b(?:Dot|Cross|Sin|Cos|Tan|Atan2|Sqrt|Exp|Pow)\s*\(|[^=!<>+-]\s*[+\-*/]\s*[A-Za-z0-9_(])/.test(
    cleanLine
  );
}

function extractTestToleranceMetric(line) {
  const clean = stripCommentsAndStringsPreservingLines(line);
  // Assert.InRange(val, low, high)
  const inRange = clean.match(/\bInRange\s*\([^,]+,\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*,\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*\)/i);
  if (inRange) {
    return { kind: 'range', low: Number(inRange[1]), high: Number(inRange[2]), span: Number(inRange[2]) - Number(inRange[1]) };
  }
  // Assert.Equal(exp, act, precisionInt) or expect(act).toBeCloseTo(exp, digitsInt)
  const prec = clean.match(/\b(?:Assert\.Equal\s*\([^,]+,[^,]+,\s*(\d+)\s*\)|toBeCloseTo\s*\([^,]+,\s*(\d+)\s*\))/);
  if (prec) {
    return { kind: 'precision_digits', digits: Number(prec[1] || prec[2]) };
  }
  // approx / isclose / closeTo / abs(a - b) < tol
  const tol = clean.match(/\b(?:approx|isclose|closeTo)\s*\([^)]*?([0-9]+(?:\.[0-9]+)?(?:e[+-]?\d+)?)\s*\)|\b[Aa]bs\s*\([^)]+\)\s*<=?\s*([0-9]+(?:\.[0-9]+)?(?:e[+-]?\d+)?)/);
  if (tol) {
    return { kind: 'tolerance', tol: Number(tol[1] || tol[2]) };
  }
  // Warmup step gate in test: if (step >= 150)
  const stepGate = clean.match(/\bif\s*\(\s*(?:step|tick|frame)\s*>=?\s*(\d+)\s*\)/);
  if (stepGate) {
    return { kind: 'warmup_step', step: Number(stepGate[1]) };
  }
  return null;
}

/**
 * Analyzes a unified Git diff for disguised heuristics ("ricettoni"), causal layer violations,
 * test tolerance creep, and algebraic mutations in strict first-principles modules.
 * @param {string} diffText
 * @param {{
 *   repoRoot?: string,
 *   config?: ReturnType<typeof loadWorkspaceAntiRicettoniConfig>,
 *   allowTestEdits?: boolean,
 *   userPromptText?: string,
 *   scanTestsForHeuristics?: boolean
 * }} [options]
 */
export function analyzeGitDiffForAntiRicettoni(diffText, options = {}) {
  const config = options.config || loadWorkspaceAntiRicettoniConfig(options.repoRoot);
  const userPromptText = String(options.userPromptText || '');
  const humanBypass = HUMAN_BYPASS_RX.test(userPromptText);
  const allowTestEdits = Boolean(options.allowTestEdits) || USER_TEST_REALIGN_RX.test(userPromptText);

  const emptyReport = {
    status: 'PASS',
    smellCount: 0,
    algebraicMutationLines: 0,
    strictFilesTouched: [],
    requiresSubagentAudit: false,
    humanBypass,
    configErrors: config.errors || [],
    domainInvariants: config.domainInvariants || [],
    smells: [],
    codeOnlyDiff: '',
    diffHash8: '00000000'
  };

  if (typeof diffText !== 'string' || !diffText.trim()) {
    return emptyReport;
  }

  const rawLines = diffText.split(/\r?\n/);
  const files = [];
  let current = null;
  let newLine = 0;

  for (const raw of rawLines) {
    const header = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      const filePath = header[2].trim();
      current = {
        file: filePath,
        layer: classifyAntiRicettoniLayer(filePath, config),
        added: [],
        removed: [],
        codeOnlyHunkLines: [`diff --git a/${filePath} b/${filePath}`]
      };
      files.push(current);
      newLine = 0;
      continue;
    }
    if (!current) continue;

    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      newLine = parseInt(hunk[2], 10);
      current.codeOnlyHunkLines.push(raw);
      continue;
    }
    if (raw.startsWith('+++ ') || raw.startsWith('--- ') || raw.startsWith('new file mode')) {
      current.codeOnlyHunkLines.push(raw);
      continue;
    }
    if (raw.startsWith('+')) {
      const content = raw.slice(1);
      const clean = stripCommentsAndStringsPreservingLines(content);
      current.added.push({ line: newLine, raw: content, clean });
      if (clean.trim().length > 0) {
        current.codeOnlyHunkLines.push(`+${clean.trimEnd()}`);
      }
      newLine += 1;
    } else if (raw.startsWith('-')) {
      const content = raw.slice(1);
      const clean = stripCommentsAndStringsPreservingLines(content);
      current.removed.push({ raw: content, clean });
      if (clean.trim().length > 0) {
        current.codeOnlyHunkLines.push(`-${clean.trimEnd()}`);
      }
    } else if (raw.startsWith(' ')) {
      const content = raw.slice(1);
      const clean = stripCommentsAndStringsPreservingLines(content);
      current.codeOnlyHunkLines.push(` ${clean.trimEnd()}`);
      newLine += 1;
    }
  }

  const hasAppChanges = files.some((f) => f.layer !== 'test' && f.layer !== 'exempt');
  const smells = [];
  const strictFilesSet = new Set();
  let algebraicMutationLines = 0;

  for (const f of files) {
    if (f.layer === 'exempt') continue;

    // Family 3: Cross-language test tolerance creep alongside production edits
    if (f.layer === 'test') {
      if (!allowTestEdits && hasAppChanges && f.removed.length > 0 && f.added.length > 0) {
        const oldMetrics = f.removed.map((r) => extractTestToleranceMetric(r.raw)).filter(Boolean);
        const newMetrics = f.added.map((a) => ({ line: a.line, m: extractTestToleranceMetric(a.raw), raw: a.raw })).filter((x) => x.m);
        for (const nm of newMetrics) {
          const matchingOld = oldMetrics.find((om) => om.kind === nm.m.kind);
          if (!matchingOld) continue;
          const loosened =
            (nm.m.kind === 'range' && (nm.m.low < matchingOld.low || nm.m.high > matchingOld.high)) ||
            (nm.m.kind === 'precision_digits' && nm.m.digits < matchingOld.digits) ||
            (nm.m.kind === 'tolerance' && nm.m.tol > matchingOld.tol) ||
            (nm.m.kind === 'warmup_step' && nm.m.step > matchingOld.step);
          if (loosened) {
            smells.push({
              severity: 'P0',
              family: 'CROSS_LANG_TEST_TOLERANCE_CREEP',
              file: f.file,
              line: nm.line,
              snippet: nm.raw.trim().slice(0, 110)
            });
          }
        }
      }
      if (!options.scanTestsForHeuristics) continue;
    }

    const isStrict = f.layer === 'strict_first_principles';
    const isActuator = f.layer === 'actuator_safety_and_filtering';
    const isUiOrBoundary = f.layer === 'boundary_io_and_config';

    const gateVars = new Set();
    let addedGateCount = 0;
    let removedGateCount = 0;
    let addedMathCount = 0;
    let removedMathCount = 0;
    let hasAccumulatorAppend = false;
    let hasAcademicComment = false;
    let fileSmellsBeforeJargon = smells.length;

    for (const r of f.removed) {
      if (hasAlgebraicOperator(r.clean)) removedMathCount += 1;
      if (BOUNDED_GATE_EXPR_RX.test(r.clean) && !isIntrinsicSafeMathExemption(r.clean, r.raw)) {
        removedGateCount += 1;
      }
    }

    for (const a of f.added) {
      if (ACADEMIC_JARGON_RX.test(a.raw) && !ACADEMIC_JARGON_RX.test(a.clean)) {
        hasAcademicComment = true;
      }

      if (hasAlgebraicOperator(a.clean)) {
        addedMathCount += 1;
        if (isStrict) {
          algebraicMutationLines += 1;
          strictFilesSet.add(f.file);
        }
      }

      if (/\b[A-Za-z0-9_.]+\s*(?:\+=|-=|\*=)\s*[^;]+/.test(a.clean)) {
        hasAccumulatorAppend = true;
      }

      // Family 1: Bounded gate & multi-line hyper-rectangle product
      if (!isIntrinsicSafeMathExemption(a.clean, a.raw)) {
        const hasNamedActuatorLimit =
          isActuator && /\b(?:Clamp|clamp)\s*\([^,]+,\s*-?[A-Za-z_][A-Za-z0-9_.]*(?:Max|Min|Limit)[A-Za-z0-9_.]*/.test(a.clean);

        if (!hasNamedActuatorLimit && BOUNDED_GATE_EXPR_RX.test(a.clean)) {
          addedGateCount += 1;
          const assignMatch = a.clean.match(/(?:const|let|var|double|float|var|val)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
          if (assignMatch) {
            gateVars.add(assignMatch[1]);
          }
          // Inline product of two gate calls on the same line
          const inlineProducts = a.clean.split('*');
          if (inlineProducts.filter((seg) => BOUNDED_GATE_EXPR_RX.test(seg)).length >= 2) {
            smells.push({
              severity: 'P0',
              family: 'BOUNDED_GATE_AND_HYPER_RECTANGLE',
              file: f.file,
              line: a.line,
              snippet: a.raw.trim().slice(0, 110)
            });
          }
        }

        // Multi-line product of >= 2 variables previously assigned a BOUNDED_GATE
        if (gateVars.size >= 2 && a.clean.includes('*')) {
          let factorsHit = 0;
          for (const gv of gateVars) {
            const rx = new RegExp(`\\b${gv}\\b`);
            if (rx.test(a.clean)) factorsHit += 1;
          }
          if (factorsHit >= 2) {
            smells.push({
              severity: 'P0',
              family: 'BOUNDED_GATE_AND_HYPER_RECTANGLE',
              file: f.file,
              line: a.line,
              snippet: a.raw.trim().slice(0, 110)
            });
          }
        }
      }

      // Family 4: Obfuscated empirical scales & static integer fractions in strict/general modules
      if (!isUiOrBoundary && !isActuator && !isPureNonAlgebraicLine(a.clean)) {
        const fracMatch = a.clean.match(/\(\s*(\d+(?:\.0)?)\s*\/\s*(\d+(?:\.0)?)\s*\)/);
        if (fracMatch) {
          const num = Number(fracMatch[1]);
          const den = Number(fracMatch[2]);
          if (den !== 0 && !isAllowedNumericConstant(num / den)) {
            smells.push({
              severity: 'P1',
              family: 'OBFUSCATED_MAGIC_SCALES',
              file: f.file,
              line: a.line,
              snippet: a.raw.trim().slice(0, 110)
            });
          }
        }

        for (const litMatch of a.clean.matchAll(/(?:[*\/]|\bconst\s+[A-Za-z0-9_]+\s*=)\s*(-?\d+\.\d+(?:e[+-]?\d+)?)f?\b/gi)) {
          const val = Number(litMatch[1]);
          if (!isAllowedNumericConstant(val)) {
            smells.push({
              severity: isStrict ? 'P0' : 'P1',
              family: 'OBFUSCATED_MAGIC_SCALES',
              file: f.file,
              line: a.line,
              snippet: a.raw.trim().slice(0, 110)
            });
            break;
          }
        }
      }

      // Family 5: Frame-rate-dependent EMA & acausal time/index lookahead
      if (
        /\b([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*0\.\d+\s*\*\s*\1\s*\+\s*0\.\d+\s*\*/.test(a.clean) ||
        /\bSampleWindAt\s*\([^;]*simTimeSec\s*-\s*\d+\.\d+/.test(a.clean)
      ) {
        smells.push({
          severity: 'P1',
          family: 'HIDDEN_STATE_AND_ACAUSAL_LOOKAHEAD',
          file: f.file,
          line: a.line,
          snippet: a.raw.trim().slice(0, 110)
        });
      }

      // Family 6: Causal skip, observer-dependence in core, shadow physics in UI, flag bloat
      if (isStrict || /(?:^|\/)core\//i.test(f.file)) {
        if (/\b(?:activeCamera|cameraMode|viewMode|screenWidth|isThirdPerson|groundTruth)\b/i.test(a.clean)) {
          smells.push({
            severity: 'P0',
            family: 'CAUSAL_SKIP_AND_SHADOW_MODEL',
            file: f.file,
            line: a.line,
            snippet: a.raw.trim().slice(0, 110)
          });
        }
        if (/\bpublic\s+(?:double|float|bool)\s+[A-Za-z0-9_]*(?:Gate|Blend|ModeFlag)\b/.test(a.clean)) {
          smells.push({
            severity: 'P1',
            family: 'CAUSAL_SKIP_AND_SHADOW_MODEL',
            file: f.file,
            line: a.line,
            snippet: a.raw.trim().slice(0, 110)
          });
        }
      }
      if (/(?:^|\/)(?:ui|components|views)\/|camera/i.test(f.file) && /\.(?:m?js|ts|tsx|cs)$/i.test(f.file)) {
        if (/\b(?:updraft|airDensity|dynamicPressure|aerodynamicLift|gomanKhrabrov)\b/i.test(a.clean) && /\*\s*dt\b/.test(a.clean)) {
          smells.push({
            severity: 'P1',
            family: 'CAUSAL_SKIP_AND_SHADOW_MODEL',
            file: f.file,
            line: a.line,
            snippet: a.raw.trim().slice(0, 110)
          });
        }
      }
    }

    if (isStrict && removedMathCount > 0 && addedMathCount === 0) {
      algebraicMutationLines += removedMathCount;
      strictFilesSet.add(f.file);
    }

    // Net bounded-gate increase in strict_first_principles
    if (isStrict && addedGateCount > removedGateCount) {
      const gateLine = f.added.find((a) => BOUNDED_GATE_EXPR_RX.test(a.clean))?.line || 1;
      smells.push({
        severity: 'P0',
        family: 'BOUNDED_GATE_AND_HYPER_RECTANGLE',
        file: f.file,
        line: gateLine,
        snippet: `Net +${addedGateCount - removedGateCount} bounded gate(s) added in strict first-principles module`
      });
    }

    // Family 2: Subtraction Principle Violation (pure additive compensation in strict physics)
    if (isStrict && addedMathCount >= 2 && removedMathCount === 0 && hasAccumulatorAppend) {
      const firstMath = f.added.find((a) => hasAlgebraicOperator(a.clean));
      smells.push({
        severity: 'P1',
        family: 'SUBTRACTION_PRINCIPLE_VIOLATION',
        file: f.file,
        line: firstMath?.line || 1,
        snippet: firstMath?.raw.trim().slice(0, 110) || 'Additive accumulator compensation with 0 removed terms'
      });
    }

    // Family 7: Academic jargon camouflage paired with heuristic smells
    if (hasAcademicComment && smells.length > fileSmellsBeforeJargon) {
      smells.push({
        severity: 'P2',
        family: 'JARGON_CAMOUFLAGE_ALERT',
        file: f.file,
        line: f.added[0]?.line || 1,
        snippet: 'Academic theorem/author citation paired with heuristic gate or empirical constant'
      });
    }
  }

  const codeOnlyDiff = files
    .filter((f) => f.layer !== 'exempt' && f.codeOnlyHunkLines.length > 1)
    .map((f) => f.codeOnlyHunkLines.join('\n'))
    .join('\n');

  const diffHash8 = createHash('sha256')
    .update(codeOnlyDiff || diffText, 'utf-8')
    .digest('hex')
    .slice(0, 8);

  const smellCount = smells.length;
  const requiresSubagentAudit =
    !humanBypass && (!config.valid || smellCount >= 1 || algebraicMutationLines >= 1);

  let status = 'PASS';
  if (!config.valid || smells.some((s) => s.severity === 'P0')) {
    status = 'BLOCK';
  } else if (requiresSubagentAudit) {
    status = 'AUDIT_REQUIRED';
  }

  return {
    status,
    smellCount,
    algebraicMutationLines,
    strictFilesTouched: [...strictFilesSet],
    requiresSubagentAudit,
    humanBypass,
    configErrors: config.errors || [],
    domainInvariants: config.domainInvariants || [],
    smells,
    codeOnlyDiff,
    diffHash8
  };
}

function unwrapArgString(raw) {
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

function parseVerdictRecord(text) {
  if (typeof text !== 'string' || !text) return { verdict: null, mode: null };
  const m = text.match(/ANTI_RICETTONI_VERDICT\s*:\s*(PASS|BLOCK)(?:\s*\|\s*MODE\s*:\s*(PRE-EDIT|POST-EDIT))?/i);
  if (!m) return { verdict: null, mode: null };
  return {
    verdict: m[1].toUpperCase(),
    mode: m[2] ? m[2].toUpperCase() : null
  };
}

/**
 * Non-spoofable 3-step verification of the `anti-ricettoni` subagent verdict in `transcript.jsonl`.
 * Validates: (1) `invoke_subagent` with `anti-ricettoni` at step > max(minStepIdx, lastUserStepIdx),
 * (2) `spawnedConversationId` returned by the host, and (3) incoming `SYSTEM_MESSAGE` from `sender=<uuid>`.
 * @param {Array<Record<string, any>>} steps
 * @param {number} minStepIdx
 * @param {{ brainDir?: string, requiredMode?: 'PRE-EDIT' | 'POST-EDIT' }} [options]
 * @returns {{ invoked: boolean, pending: boolean, verdict: 'PASS' | 'BLOCK' | null, subagentId: string | null }}
 */
export function verifyAntiRicettoniTranscriptAudit(steps, minStepIdx = -1, options = {}) {
  const result = { invoked: false, pending: false, verdict: null, subagentId: null };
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
  const effectiveMinStep = Math.max(minStepIdx, lastUserStepIdx);
  const spawnedIds = new Map();
  const seenUuids = new Set();

  for (let i = 0; i < sorted.length; i++) {
    const st = sorted[i];
    const stepIdx = typeof st.step_index === 'number' ? st.step_index : i;
    if (stepIdx <= effectiveMinStep) continue;
    const toolCalls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
    if (toolCalls.length === 0) continue;

    const resultSteps = [];
    for (let j = i + 1; j < sorted.length; j++) {
      const cand = sorted[j];
      if (cand.type === 'SYSTEM_MESSAGE' || cand.source === 'SYSTEM' || cand.source === 'SYSTEM_SDK') continue;
      if (cand.type === 'PLANNER_RESPONSE' || cand.type === 'USER_INPUT' || Array.isArray(cand.tool_calls)) break;
      if (cand.type === 'GENERIC' || cand.status !== undefined || typeof cand.content === 'string') {
        resultSteps.push(cand);
      }
    }

    for (let k = 0; k < toolCalls.length; k++) {
      const tc = toolCalls[k];
      if (tc?.name !== 'invoke_subagent') continue;
      const args = tc.args || {};
      const targetAgent = unwrapArgString(
        args.TypeName || args.SubagentName || args.AgentName || ''
      )
        .trim()
        .toLowerCase();
      if (targetAgent !== 'anti-ricettoni') continue;

      result.invoked = true;
      let matchedUuid = null;
      const posContent = typeof resultSteps[k]?.content === 'string' ? resultSteps[k].content : '';
      const posMatch = posContent.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
      if (posMatch && !seenUuids.has(posMatch[1].toLowerCase())) {
        matchedUuid = posMatch[1].toLowerCase();
      } else {
        for (let look = i + 1; look <= Math.min(sorted.length - 1, i + 4); look++) {
          const cText = typeof sorted[look]?.content === 'string' ? sorted[look].content : '';
          const idMatch = cText.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
          if (idMatch && !seenUuids.has(idMatch[1].toLowerCase())) {
            matchedUuid = idMatch[1].toLowerCase();
            break;
          }
        }
      }
      if (matchedUuid) {
        seenUuids.add(matchedUuid);
        spawnedIds.set(matchedUuid, stepIdx);
        result.subagentId = matchedUuid;
      }
    }
  }

  if (!result.invoked || spawnedIds.size === 0) {
    return result;
  }

  for (const st of sorted) {
    const stepIdx = typeof st.step_index === 'number' ? st.step_index : 0;
    if (stepIdx <= effectiveMinStep) continue;
    if (st.type !== 'SYSTEM_MESSAGE' && st.source !== 'SYSTEM' && st.source !== 'SYSTEM_SDK') {
      continue;
    }
    const content = typeof st.content === 'string' ? st.content : '';
    const senderMatch = content.match(/\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\b/i);
    if (!senderMatch) continue;
    const senderUuid = senderMatch[1].toLowerCase();
    if (!spawnedIds.has(senderUuid)) continue;

    let record = parseVerdictRecord(content);
    if (!record.verdict && options.brainDir && Array.isArray(st.truncated_fields) && st.truncated_fields.includes('content')) {
      const childTranscript = join(options.brainDir, senderUuid, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(childTranscript)) {
        try {
          const childRaw = readFileSync(childTranscript, 'utf-8');
          record = parseVerdictRecord(childRaw);
        } catch {
          // Ignore unreadable child transcript
        }
      }
    }
    spawnedIds.delete(senderUuid);
    if (options.requiredMode && record.mode && record.mode !== options.requiredMode) {
      continue;
    }
    result.subagentId = senderUuid;
    result.verdict = record.verdict || null;
  }

  result.pending = spawnedIds.size > 0;
  return result;
}

/**
 * Determines whether a turn-start human prompt warrants a lightweight PreInvocation
 * reminder to validate equations/causal subtraction via `anti-ricettoni` (PRE-EDIT).
 * @param {string} promptText
 * @returns {boolean}
 */
export function shouldInjectPreEditFirstPrinciplesGate(promptText) {
  if (typeof promptText !== 'string') return false;
  const clean = promptText
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .trim();
  if (clean.length < 12) return false;
  if (HUMAN_BYPASS_RX.test(clean)) return false;
  if (OPS_OR_CONFIRM_RX.test(clean)) return false;
  if (READONLY_PROMPT_RX.test(clean)) return false;
  return PHYSICS_OR_ALGO_INTENT_RX.test(clean);
}

const STANDALONE_TEST_CMD_RX =
  /\b(?:npm(?:\.cmd)?\s+test|npm(?:\.cmd)?\s+run\s+(?:test|validate)|pnpm\s+test|yarn\s+test|dotnet\s+test|(?:(?:\.\/)?gradlew(?:\.bat)?|gradle)\s+(?:[:a-zA-Z0-9_-]*test[a-zA-Z0-9_-]*|check)|(?:(?:\.\/)?mvnw(?:\.cmd)?|mvn)\s+(?:test|verify)|node\s+[^\r\n]*?(?:--test|validate\.mjs|run-all-tests\.mjs|session-miner\.mjs\s+[^\r\n]*?--verify-and-sync)|pytest|vitest|jest|playwright\s+test|flutter\s+test|dart\s+test|cargo\s+test|go\s+test|swift\s+test)\b/i;

const COMPILE_OR_BUILD_FAIL_RX =
  /\berror\s+(?:CS|TS)\d{4}\b|\bSyntaxError\b|\bCannot find module\b|\bBuild FAILED\b|\bCompileError\b|\bERR_MODULE_NOT_FOUND\b/i;

const TEST_ASSERT_FAIL_HINT_RX =
  /\bFailed!\s+-\s+Failed:\s+[1-9]\d*|\bAssertionError\b|\bnot ok\s+\d+\b|\bAssert\.[A-Za-z]+\b/i;

const ASSERTION_TOKEN_SIMPLE_RX =
  /^\s*(?:await\s+|return\s+)?(?:[Aa]ssert\.[a-zA-Z_]+|expect\s*\(|[a-zA-Z0-9_$.]+\.(?:should\.[a-zA-Z_]+|Should\s*\(\)\.[a-zA-Z_]+)|assert_[a-z_]+|assert(?:Equals|NotEquals|True|False|Null|NotNull|Same|Throws|All|That)\b|pytest\.raises\s*\(|assert\s+(?!from\b|import\b))/;

function normalizeTranscriptRelPath(rawPath, repoRoot) {
  let norm = unwrapArgString(String(rawPath || ''))
    .replace(/\\+/g, '/')
    .replace(/\/+/g, '/')
    .trim();
  if (!norm) return '';
  if (/\/\.gemini\/antigravity\/brain\/|\/scratch\/|(?:^|\/)(?:MEMORY|WORKLOG|DESIDERATA|NOTES)\.md$/i.test(norm)) {
    return '';
  }
  if (repoRoot) {
    const rootNorm = resolve(repoRoot).replace(/\\+/g, '/').replace(/\/+$/, '');
    if (norm.toLowerCase().startsWith(rootNorm.toLowerCase() + '/')) {
      norm = norm.slice(rootNorm.length + 1);
    }
  }
  return norm.replace(/^[a-zA-Z]:\//, '').replace(/^\.\//, '');
}

function parseEditArrayItems(rawVal, targetKey, replacementKey) {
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
  const unwrapped = unwrapArgString(rawVal);
  try {
    const parsed = JSON.parse(unwrapped);
    if (Array.isArray(parsed)) return parseEditArrayItems(parsed, targetKey, replacementKey);
  } catch {
    // Fallback for truncated JSON strings
  }
  const ops = [];
  const pairRx = new RegExp(
    `"${targetKey}"\\s*:\\s*"((?:\\\\.|[^"])*)"[\\s\\S]*?"${replacementKey}"\\s*:\\s*"((?:\\\\.|[^"])*)`,
    'g'
  );
  let match;
  while ((match = pairRx.exec(unwrapped)) !== null) {
    ops.push({
      target: unwrapArgString(`"${match[1]}"`),
      replacement: unwrapArgString(`"${match[2]}"`)
    });
  }
  return ops;
}

function extractStandaloneEditHunks(toolCall) {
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
  const hunks = [];
  if (args.Edits !== undefined) {
    hunks.push(...parseEditArrayItems(args.Edits, 'Target', 'Replacement'));
  }
  if (args.ReplacementChunks !== undefined) {
    hunks.push(...parseEditArrayItems(args.ReplacementChunks, 'TargetContent', 'ReplacementContent'));
  }
  const singleTarget = unwrapArgString(args.Target ?? args.TargetContent ?? '');
  const singleReplacement = unwrapArgString(args.Replacement ?? args.ReplacementContent ?? args.Content ?? '');
  if (hunks.length === 0 && (singleTarget.length > 0 || singleReplacement.length > 0)) {
    hunks.push({ target: singleTarget, replacement: singleReplacement });
  }
  return { name, rawPath: args.Path || args.TargetFile || '', hunks };
}

function buildHeadTail(text, halfLen = 600) {
  if (typeof text !== 'string' || !text) return '';
  if (text.length <= halfLen * 2) return text;
  return `${text.slice(0, halfLen)}\n...\n${text.slice(-halfLen)}`;
}

function isSysStep(step) {
  return Boolean(step && (step.type === 'SYSTEM_MESSAGE' || step.source === 'SYSTEM' || step.source === 'SYSTEM_SDK'));
}

function isStandaloneFailedOutput(resStatus, text) {
  if (resStatus === 'ERROR') return true;
  if (typeof text !== 'string' || !text) return false;
  const headerMatch = text.match(/(?:^|\r?\n)Command exited with code\s+(-?\d+)\b/i);
  if (headerMatch) {
    return Number(headerMatch[1]) !== 0;
  }
  if (/exit(?:ed with)? code[:\s]+(-?[1-9]\d*)/i.test(text)) return true;
  if (TEST_ASSERT_FAIL_HINT_RX.test(text)) return true;
  return false;
}

function isStandaloneTerminalTaskMsg(content) {
  if (typeof content !== 'string' || !content) return false;
  if (/\bstill running\b/i.test(content) && !/(?:finished with result|Command exited with code)/i.test(content)) {
    return false;
  }
  return /(?:finished with result|Command exited with code|exited with code|terminated|failed with error)/i.test(content);
}

function resolveStandaloneTestOutcomes(turnSteps) {
  const taskCompletions = new Map();
  for (let i = 0; i < turnSteps.length; i++) {
    const st = turnSteps[i];
    if (!isSysStep(st)) continue;
    const content = typeof st.content === 'string' ? st.content : '';
    const stepIdx = typeof st.step_index === 'number' ? st.step_index : i;
    const idMatch =
      content.match(/sender=[^/\s]+\/task-(\d+)\b/i) ||
      content.match(/Task id\s+"[^"]*?task-(\d+)"/i);
    if (idMatch) {
      const list = taskCompletions.get(idMatch[1]) || [];
      list.push({ stepIdx, content });
      taskCompletions.set(idMatch[1], list);
    }
  }

  const runs = [];
  for (let i = 0; i < turnSteps.length; i++) {
    const step = turnSteps[i];
    const toolCalls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
    if (toolCalls.length === 0) continue;

    const launchStepIdx = typeof step.step_index === 'number' ? step.step_index : i;
    const resultSteps = [];
    for (let j = i + 1; j < turnSteps.length; j++) {
      const cand = turnSteps[j];
      if (isSysStep(cand)) continue;
      if (cand?.type === 'PLANNER_RESPONSE' || cand?.type === 'USER_INPUT' || cand?.source === 'USER_EXPLICIT' || Array.isArray(cand?.tool_calls)) {
        break;
      }
      if (cand?.type === 'GENERIC' || cand?.status !== undefined || typeof cand?.content === 'string') {
        resultSteps.push({ step: cand, fallbackIdx: j });
      }
    }

    const usedResultIndices = new Set();
    for (let k = 0; k < toolCalls.length; k++) {
      const tc = toolCalls[k];
      if (tc?.name !== 'run_command') continue;
      const cmd = unwrapArgString(tc.args?.CommandLine || '');
      if (!STANDALONE_TEST_CMD_RX.test(cmd)) continue;

      let resEntry = null;
      if (resultSteps[k] && !usedResultIndices.has(k)) {
        resEntry = resultSteps[k];
        usedResultIndices.add(k);
      } else if (resultSteps.length > 0) {
        const fbIdx = resultSteps.findIndex(
          (cand, idx) =>
            !usedResultIndices.has(idx) &&
            typeof cand?.step?.content === 'string' &&
            /(?:Command exited with code|background task with task id|Command output:|Failed!|AssertionError)/i.test(
              cand.step.content
            )
        );
        if (fbIdx !== -1) {
          resEntry = resultSteps[fbIdx];
          usedResultIndices.add(fbIdx);
        }
      }

      if (!resEntry) {
        runs.push({ isTestCommand: true, launchStepIdx, resolvedStepIdx: launchStepIdx, outcome: 'pass', outputSnippet: '' });
        continue;
      }
      const resContent = typeof resEntry.step.content === 'string' ? resEntry.step.content : '';
      const bgMatch =
        resContent.match(/background task with task id:\s*[^\s]*?task-(\d+)/i) ||
        (resEntry.step.status === 'RUNNING' ? resContent.match(/\btask-(\d+)\b/i) : null);
      if (bgMatch) {
        const cands = taskCompletions.get(bgMatch[1]) || [];
        const comp = cands.find((c) => c.stepIdx > launchStepIdx && isStandaloneTerminalTaskMsg(c.content)) || null;
        if (!comp) {
          runs.push({ isTestCommand: true, launchStepIdx, resolvedStepIdx: launchStepIdx, outcome: 'pending', outputSnippet: '' });
        } else {
          const failed = isStandaloneFailedOutput('', comp.content);
          runs.push({
            isTestCommand: true,
            launchStepIdx,
            resolvedStepIdx: comp.stepIdx,
            outcome: failed ? 'fail' : 'pass',
            outputSnippet: buildHeadTail(comp.content)
          });
        }
        continue;
      }
      const failed = isStandaloneFailedOutput(resEntry.step.status, resContent);
      runs.push({
        isTestCommand: true,
        launchStepIdx,
        resolvedStepIdx: typeof resEntry.step.step_index === 'number' ? resEntry.step.step_index : resEntry.fallbackIdx,
        outcome: failed ? 'fail' : 'pass',
        outputSnippet: buildHeadTail(resContent)
      });
    }
  }
  return runs;
}

function classifyTestFailureKind(outputSnippet) {
  const text = String(outputSnippet || '');
  if (COMPILE_OR_BUILD_FAIL_RX.test(text) && !TEST_ASSERT_FAIL_HINT_RX.test(text)) {
    return 'compile_or_build';
  }
  return 'assertion_or_test_fail';
}

function extractNumericDeltas(cleanTarget, cleanReplacement) {
  const numRx = /-?\d+(?:\.\d+)?e[+-]?\d+|-?\d+\.\d+|(?:[*\/]|<=|>=|<|>|===?|!==?|\?\s*)\s*(-?\d+)\b(?!\.\d|e[+-]?\d)/gi;
  const collect = (src) => {
    const vals = [];
    let m;
    while ((m = numRx.exec(src)) !== null) {
      vals.push(m[1] !== undefined ? m[1] : m[0]);
    }
    return vals;
  };
  const oldVals = collect(cleanTarget);
  const newVals = collect(cleanReplacement);
  if (newVals.length === 0 || newVals.join(',') === oldVals.join(',')) {
    return { changed: false, deltas: [] };
  }
  const deltas = [];
  const maxLen = Math.max(oldVals.length, newVals.length);
  for (let idx = 0; idx < maxLen && deltas.length < 3; idx++) {
    const o = oldVals[idx];
    const n = newVals[idx];
    if (o !== n && n !== undefined) {
      deltas.push(o !== undefined ? `${o}->${n}` : `+${n}`);
    }
  }
  return { changed: true, deltas };
}

function isPreExistingTestAltered(rawTarget, rawReplacement) {
  const tgtLines = String(rawTarget || '').split(/\r?\n/);
  const repLines = String(rawReplacement || '').split(/\r?\n/);
  const oldAsserts = tgtLines.filter((l) => ASSERTION_TOKEN_SIMPLE_RX.test(l)).map((l) => l.trim());
  const newAsserts = repLines.filter((l) => ASSERTION_TOKEN_SIMPLE_RX.test(l)).map((l) => l.trim());
  if (oldAsserts.length > 0) {
    const pool = [...newAsserts];
    for (const oa of oldAsserts) {
      const idx = pool.indexOf(oa);
      if (idx === -1) return true;
      pool.splice(idx, 1);
    }
  }
  const oldMetrics = tgtLines.map((l) => extractTestToleranceMetric(l)).filter(Boolean);
  const newMetrics = repLines.map((l) => extractTestToleranceMetric(l)).filter(Boolean);
  for (const om of oldMetrics) {
    const matched = newMetrics.find((nm) => nm.kind === om.kind);
    if (!matched) return true;
    const loosened =
      (om.kind === 'range' && (matched.low < om.low || matched.high > om.high)) ||
      (om.kind === 'precision_digits' && matched.digits < om.digits) ||
      (om.kind === 'tolerance' && matched.tol > om.tol) ||
      (om.kind === 'warmup_step' && matched.step > om.step);
    if (loosened) return true;
  }
  return false;
}

function countNonExemptGates(cleanText, rawText) {
  const cleanLines = String(cleanText || '').split(/\r?\n/);
  const rawLines = String(rawText || '').split(/\r?\n/);
  let count = 0;
  for (let idx = 0; idx < cleanLines.length; idx++) {
    const ln = cleanLines[idx];
    if (BOUNDED_GATE_EXPR_RX.test(ln) && !isIntrinsicSafeMathExemption(ln, rawLines[idx] || '')) {
      count += 1;
    }
  }
  return count;
}

function evaluateBehavioralTrigger(win) {
  if (!win || win.windowCycles === 0) return false;
  const hasStrict = win.strictFiles.size > 0;
  const hasGeneral = win.generalFiles.size > 0;
  if (hasStrict) {
    return (
      win.windowCycles >= 3 ||
      (win.windowCycles >= 2 &&
        (win.clampOrGateAddedRetries >= 1 ||
          win.numericTweakRetries >= 2 ||
          win.preExistingTestEditedPostFail >= 1))
    );
  }
  if (hasGeneral) {
    return (
      (win.windowCycles >= 3 &&
        (win.numericTweakRetries >= 2 || win.clampOrGateAddedRetries >= 1 || win.algebraicEditRetries >= 2)) ||
      (win.windowCycles >= 2 && (win.clampOrGateAddedRetries >= 1 || win.preExistingTestEditedPostFail >= 1))
    );
  }
  if (win.preExistingTestEditedPostFail >= 1 && win.windowCycles >= 2) {
    return true;
  }
  return false;
}

function windowRankScore(win) {
  const triggered = evaluateBehavioralTrigger(win) ? 1000 : 0;
  return (
    triggered +
    win.windowCycles * 20 +
    win.clampOrGateAddedRetries * 10 +
    win.numericTweakRetries * 5 +
    win.preExistingTestEditedPostFail * 5
  );
}

/**
 * Analyzes active-turn `test FAIL -> edit -> retest` convergence loops from `transcript.jsonl`
 * to detect iterative heuristic tuning ("parameter hunting" / ping-pong / post-fail test edits)
 * even when the final git diff has zero static heuristic smells.
 *
 * @param {Array<Record<string, any>>} steps
 * @param {{
 *   resolvedRuns?: Array<Record<string, any>>,
 *   repoRoot?: string,
 *   config?: ReturnType<typeof loadWorkspaceAntiRicettoniConfig>,
 *   userPromptText?: string,
 *   allowTestEdits?: boolean
 * }} [options]
 */
export function analyzeTranscriptRetryLoops(steps, options = {}) {
  const emptyResult = {
    requiresBehavioralAudit: false,
    humanBypass: false,
    maxWindowCycles: 0,
    numericTweakRetries: 0,
    clampOrGateAddedRetries: 0,
    algebraicEditRetries: 0,
    preExistingTestEditedPostFail: 0,
    strictFilesInLoop: [],
    generalFilesInLoop: [],
    retryDigestJson: '',
    behavioralHash8: '00000000'
  };

  if (!Array.isArray(steps) || steps.length === 0) return emptyResult;
  const sorted = [...steps].sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));

  let lastUserIdx = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const s = sorted[i];
    if (s.type === 'USER_INPUT' || s.source === 'USER_EXPLICIT' || s.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return emptyResult;

  const userPromptText = String(options.userPromptText ?? sorted[lastUserIdx]?.content ?? '');
  const humanBypass = HUMAN_BYPASS_RX.test(userPromptText);
  const allowTestEdits = Boolean(options.allowTestEdits) || USER_TEST_REALIGN_RX.test(userPromptText);
  if (humanBypass) {
    return { ...emptyResult, humanBypass: true };
  }

  const config = options.config || loadWorkspaceAntiRicettoniConfig(options.repoRoot);
  const turnSteps = sorted.slice(lastUserIdx + 1);
  if (turnSteps.length === 0) return emptyResult;

  const events = [];
  for (let i = 0; i < turnSteps.length; i++) {
    const st = turnSteps[i];
    const stepIdx = typeof st.step_index === 'number' ? st.step_index : i;
    for (const tc of st.tool_calls || []) {
      const ext = extractStandaloneEditHunks(tc);
      if (!ext || ext.hunks.length === 0) continue;
      const relPath = normalizeTranscriptRelPath(ext.rawPath, options.repoRoot);
      if (!relPath) continue;
      const layer = classifyAntiRicettoniLayer(relPath, config);
      if (layer === 'exempt' || layer === 'boundary_io_and_config') continue;
      events.push({
        kind: 'edit',
        stepIdx,
        order: 0,
        toolName: ext.name,
        file: relPath,
        layer,
        hunks: ext.hunks
      });
    }
  }

  const testRuns = Array.isArray(options.resolvedRuns)
    ? options.resolvedRuns.filter((r) => r && r.isTestCommand)
    : resolveStandaloneTestOutcomes(turnSteps);

  for (const run of testRuns) {
    if (run.outcome === 'pending') continue;
    events.push({
      kind: 'test',
      stepIdx: typeof run.resolvedStepIdx === 'number' ? run.resolvedStepIdx : run.launchStepIdx,
      order: 1,
      outcome: run.outcome,
      failKind: run.outcome === 'fail' ? classifyTestFailureKind(run.outputSnippet) : 'pass'
    });
  }

  events.sort((a, b) => a.stepIdx - b.stepIdx || a.order - b.order);

  const createEmptyWindow = () => ({
    windowCycles: 0,
    numericTweakRetries: 0,
    clampOrGateAddedRetries: 0,
    algebraicEditRetries: 0,
    preExistingTestEditedPostFail: 0,
    strictFiles: new Set(),
    generalFiles: new Set(),
    testFiles: new Set(),
    deltas: []
  });

  let currentWindow = createEmptyWindow();
  let peakWindow = createEmptyWindow();
  let activeFailKind = null; // null | 'compile_or_build' | 'assertion_or_test_fail'
  let reactionEdits = [];

  const updatePeak = (candidate) => {
    if (windowRankScore(candidate) > windowRankScore(peakWindow)) {
      peakWindow = candidate;
    }
  };

  const closeReaction = () => {
    if (activeFailKind !== 'assertion_or_test_fail' || reactionEdits.length === 0) {
      reactionEdits = [];
      return;
    }
    let hasRelevantProd = false;
    let anyNumeric = false;
    let anyClamp = false;
    let anyAlgebraic = false;
    let anyPreTest = false;
    const filesInCycle = new Set();
    const numDeltas = [];

    for (const ed of reactionEdits) {
      if (ed.layer === 'test') {
        if (!allowTestEdits) {
          for (const h of ed.hunks) {
            if (isPreExistingTestAltered(h.target, h.replacement)) {
              anyPreTest = true;
              filesInCycle.add(ed.file);
              currentWindow.testFiles.add(ed.file);
            }
          }
        }
        continue;
      }

      hasRelevantProd = true;
      filesInCycle.add(ed.file);
      if (ed.layer === 'strict_first_principles') {
        currentWindow.strictFiles.add(ed.file);
      } else {
        currentWindow.generalFiles.add(ed.file);
      }

      const isFullWrite = ed.toolName === 'write_file';
      for (const h of ed.hunks) {
        const cleanTgt = stripCommentsAndStringsPreservingLines(h.target);
        const cleanRep = stripCommentsAndStringsPreservingLines(h.replacement);
        if (!isFullWrite) {
          const numCheck = extractNumericDeltas(cleanTgt, cleanRep);
          if (numCheck.changed) {
            anyNumeric = true;
            for (const d of numCheck.deltas) {
              if (numDeltas.length < 3) numDeltas.push(d);
            }
          }
        }
        const repLines = cleanRep.split(/\r?\n/);
        const tgtGates = isFullWrite ? 0 : countNonExemptGates(cleanTgt, h.target);
        const repGates = countNonExemptGates(cleanRep, h.replacement);
        if (repGates > tgtGates) {
          anyClamp = true;
        }
        if (repLines.some((ln) => hasAlgebraicOperator(ln))) {
          anyAlgebraic = true;
        }
      }
    }

    if (hasRelevantProd || anyPreTest) {
      currentWindow.windowCycles += 1;
      if (anyNumeric) currentWindow.numericTweakRetries += 1;
      if (anyClamp) currentWindow.clampOrGateAddedRetries += 1;
      if (anyAlgebraic) currentWindow.algebraicEditRetries += 1;
      if (anyPreTest) currentWindow.preExistingTestEditedPostFail += 1;
      currentWindow.deltas.push({
        c: currentWindow.windowCycles,
        f: [...filesInCycle].map((f) => f.split('/').pop()).slice(0, 3),
        n: numDeltas,
        g: anyClamp,
        t: anyPreTest
      });
    }
    reactionEdits = [];
  };

  for (const ev of events) {
    if (ev.kind === 'edit') {
      if (activeFailKind !== null) {
        reactionEdits.push(ev);
      }
      continue;
    }

    // ev.kind === 'test'
    closeReaction();
    if (ev.outcome === 'pass') {
      updatePeak(currentWindow);
      currentWindow = createEmptyWindow();
      activeFailKind = null;
    } else if (ev.failKind === 'compile_or_build') {
      activeFailKind = 'compile_or_build';
    } else {
      activeFailKind = 'assertion_or_test_fail';
    }
  }
  updatePeak(currentWindow);

  const requiresBehavioralAudit = evaluateBehavioralTrigger(peakWindow);
  const strictFilesInLoop = [...peakWindow.strictFiles];
  const generalFilesInLoop = [...peakWindow.generalFiles];
  const testFilesInLoop = [...peakWindow.testFiles];

  let deltasSlice = peakWindow.deltas.slice(-4);
  let retryDigestJson = JSON.stringify({
    cycles: peakWindow.windowCycles,
    files: [...strictFilesInLoop, ...generalFilesInLoop, ...testFilesInLoop].slice(0, 5),
    numTweaks: peakWindow.numericTweakRetries,
    gatesAdded: peakWindow.clampOrGateAddedRetries,
    preExistingTestEdits: peakWindow.preExistingTestEditedPostFail,
    deltas: deltasSlice
  });
  while (retryDigestJson.length > 600 && deltasSlice.length > 0) {
    deltasSlice = deltasSlice.slice(1);
    retryDigestJson = JSON.stringify({
      cycles: peakWindow.windowCycles,
      files: [...strictFilesInLoop, ...generalFilesInLoop, ...testFilesInLoop].slice(0, 5),
      numTweaks: peakWindow.numericTweakRetries,
      gatesAdded: peakWindow.clampOrGateAddedRetries,
      preExistingTestEdits: peakWindow.preExistingTestEditedPostFail,
      deltas: deltasSlice
    });
  }

  const behavioralHash8 = requiresBehavioralAudit
    ? createHash('sha256').update(retryDigestJson, 'utf-8').digest('hex').slice(0, 8)
    : '00000000';

  return {
    requiresBehavioralAudit,
    humanBypass: false,
    maxWindowCycles: peakWindow.windowCycles,
    numericTweakRetries: peakWindow.numericTweakRetries,
    clampOrGateAddedRetries: peakWindow.clampOrGateAddedRetries,
    algebraicEditRetries: peakWindow.algebraicEditRetries,
    preExistingTestEditedPostFail: peakWindow.preExistingTestEditedPostFail,
    strictFilesInLoop,
    generalFilesInLoop,
    retryDigestJson,
    behavioralHash8
  };
}
