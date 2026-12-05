#!/usr/bin/env node

/**
 * Git Diff Triage, Test-Tamper & Faux-Test CLI Auditor
 * Inspects working tree or branch Git diffs to detect modified/deleted test assertions,
 * tautological faux-tests, and high-risk lines (state, I/O, unsafe sinks, error handling)
 * so human and subagent reviewers skip mechanical noise.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyzeGitDiffForReview } from '../core/review-guard-engine.mjs';

function isDirectCliEntrypoint(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    const a = realpathSync(fileURLToPath(metaUrl)).replace(/\\/g, '/').toLowerCase();
    const b = realpathSync(resolve(argv1)).replace(/\\/g, '/').toLowerCase();
    return a === b;
  } catch {
    return (
      fileURLToPath(metaUrl).replace(/\\/g, '/').toLowerCase() ===
      resolve(argv1).replace(/\\/g, '/').toLowerCase()
    );
  }
}

const safetyTimer = setTimeout(() => {
  console.error('[FATAL TIMEOUT] diff-triage.mjs exceeded 45s safety ceiling.');
  process.exit(1);
}, 45000);
safetyTimer.unref();

function parseCliArgs(argv) {
  const opts = {
    repo: process.cwd(),
    stagedOnly: false,
    baseRef: 'HEAD',
    allowTestEdits: false,
    json: false,
    maxHighlights: 20
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) {
      opts.repo = resolve(argv[++i]);
    } else if (arg === '--staged') {
      opts.stagedOnly = true;
    } else if (arg === '--base' && argv[i + 1]) {
      opts.baseRef = argv[++i];
    } else if (arg === '--allow-test-edits') {
      opts.allowTestEdits = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--max' && argv[i + 1]) {
      opts.maxHighlights = Math.max(5, parseInt(argv[++i], 10) || 20);
    }
  }
  return opts;
}

const MAX_UNTRACKED_FILE_BYTES = 262144;

/**
 * Synthesizes unified diff blocks for untracked non-ignored files so
 * diff-triage inspects newly created modules and tests before `git add`.
 * @param {string} repoPath
 * @returns {string}
 */
export function collectUntrackedUnifiedDiff(repoPath) {
  const lsRes = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: repoPath,
    encoding: 'utf-8',
    timeout: 10000,
    maxBuffer: 5 * 1024 * 1024,
    windowsHide: true
  });
  if (lsRes.status !== 0 || !lsRes.stdout) {
    return '';
  }

  const blocks = [];
  const rawPaths = lsRes.stdout
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const rawRel of rawPaths) {
    const rel = rawRel.replace(/\\/g, '/');
    const fullPath = join(repoPath, rawRel);
    if (!existsSync(fullPath)) continue;

    let st;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_UNTRACKED_FILE_BYTES) continue;

    let buf;
    try {
      buf = readFileSync(fullPath);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;

    const text = buf.toString('utf-8');
    if (text.length === 0) continue;

    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    blocks.push(
      [
        `diff --git a/${rel} b/${rel}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${rel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`)
      ].join('\n')
    );
  }

  return blocks.join('\n');
}

export function collectWorkspaceGitDiff(repoPath, options = {}) {
  const gitArgs = options.stagedOnly
    ? ['diff', '--cached', '--unified=1']
    : ['diff', options.baseRef || 'HEAD', '--unified=1'];

  const res = spawnSync('git', gitArgs, {
    cwd: repoPath,
    encoding: 'utf-8',
    timeout: 15000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true
  });

  let trackedDiff = res.stdout || '';
  if (res.status !== 0 && !trackedDiff) {
    // Fallback for repos without commits yet
    const fallback = spawnSync('git', ['diff', '--unified=1'], {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: 15000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    });
    trackedDiff = fallback.stdout || '';
  }

  if (options.stagedOnly) {
    return trackedDiff;
  }

  const untrackedDiff = collectUntrackedUnifiedDiff(repoPath);
  return [trackedDiff.trimEnd(), untrackedDiff.trimEnd()].filter(Boolean).join('\n');
}

const SCOPED_SOURCE_EXT_RX =
  /\.(?:cs|m?js|cjs|ts|tsx|jsx|py|kt|kts|java|go|rs|c|cc|cpp|cxx|h|hpp|swift|scala|dart|rb|php|sh|ps1|sql|html?|css|scss|sass|less|vue|svelte)$/i;
const SCOPED_IGNORED_PATH_RX =
  /(?:^|\/)(?:data\/scenery|node_modules|bin|obj|out|dist|build|coverage|\.git|\.gemini|\.worktrees)\//i;

/**
 * Resolves the Git repository root containing `startPath`, or null if outside Git.
 * @param {string} startPath
 * @returns {string | null}
 */
export function findGitRepoRoot(startPath) {
  if (!startPath || typeof startPath !== 'string') return null;
  let current = resolve(startPath);
  try {
    if (existsSync(current) && statSync(current).isFile()) {
      current = dirname(current);
    }
  } catch {
    current = dirname(current);
  }
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(join(current, '.git'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Fast, bounded (< 80 ms) Git diff collector scoped strictly to files touched in the active turn.
 * Prevents Stop-hook timeouts on 3D scenery repos and avoids false positives on pre-existing dirty files.
 * @param {string} repoPath
 * @param {{
 *   candidatePaths?: string[],
 *   turnStartMs?: number,
 *   includeRecentModified?: boolean,
 *   maxFiles?: number,
 *   maxSingleFileBytes?: number,
 *   maxTotalBytes?: number
 * }} [options]
 * @returns {string}
 */
export function collectScopedTurnGitDiff(repoPath, options = {}) {
  const root = findGitRepoRoot(repoPath);
  if (!root) return '';

  const maxFiles = options.maxFiles || 24;
  const maxSingleFileBytes = options.maxSingleFileBytes || 131072;
  const maxTotalBytes = options.maxTotalBytes || 524288;
  const turnStartMs = typeof options.turnStartMs === 'number' ? options.turnStartMs : 0;
  const includeRecentModified = Boolean(options.includeRecentModified) && turnStartMs > 0;

  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const normRootKey = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;

  const candidateRelSet = new Set();
  for (const raw of options.candidatePaths || []) {
    if (!raw || typeof raw !== 'string') continue;
    const abs = resolve(root, raw).replace(/\\/g, '/');
    const absKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (!absKey.startsWith(normRootKey + '/')) continue;
    const rel = relative(root, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || SCOPED_IGNORED_PATH_RX.test(rel)) continue;
    if (SCOPED_SOURCE_EXT_RX.test(rel)) {
      candidateRelSet.add(rel);
    }
  }

  if (candidateRelSet.size === 0 && !includeRecentModified) {
    return '';
  }

  const statusRes = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: root,
    encoding: 'utf-8',
    timeout: 1200,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true
  });
  if (statusRes.status !== 0 || typeof statusRes.stdout !== 'string') {
    return '';
  }

  const trackedToDiff = [];
  const untrackedToRead = [];
  const candidateLookup = new Set(
    [...candidateRelSet].map((p) => (process.platform === 'win32' ? p.toLowerCase() : p))
  );

  const tokens = statusRes.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    if (trackedToDiff.length + untrackedToRead.length >= maxFiles) break;
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rawRel = entry.slice(3).replace(/\\/g, '/');
    if (xy[0] === 'R' || xy[0] === 'C') {
      i += 1;
    }
    if (!rawRel || SCOPED_IGNORED_PATH_RX.test(rawRel) || !SCOPED_SOURCE_EXT_RX.test(rawRel)) {
      continue;
    }

    const relKey = process.platform === 'win32' ? rawRel.toLowerCase() : rawRel;
    const fullPath = join(root, rawRel);
    const isDeleted = xy.includes('D') || !existsSync(fullPath);

    let matchesTurn = candidateLookup.has(relKey);
    let fileSize = 0;
    if (!isDeleted) {
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size > maxSingleFileBytes) continue;
        fileSize = st.size;
        if (!matchesTurn && includeRecentModified && st.mtimeMs >= turnStartMs - 1000) {
          matchesTurn = true;
        }
      } catch {
        continue;
      }
    }

    if (!matchesTurn) continue;

    if (xy === '??') {
      untrackedToRead.push({ rel: rawRel, fullPath, fileSize });
    } else {
      trackedToDiff.push(rawRel);
    }
  }

  if (trackedToDiff.length === 0 && untrackedToRead.length === 0) {
    return '';
  }

  const outChunks = [];
  let totalBytes = 0;

  if (trackedToDiff.length > 0) {
    let diffRes = spawnSync(
      'git',
      ['diff', 'HEAD', '--unified=3', '--no-ext-diff', '--no-textconv', '--', ...trackedToDiff],
      {
        cwd: root,
        encoding: 'utf-8',
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      }
    );
    if (diffRes.status !== 0 && !diffRes.stdout) {
      diffRes = spawnSync(
        'git',
        ['diff', '--unified=3', '--no-ext-diff', '--no-textconv', '--', ...trackedToDiff],
        {
          cwd: root,
          encoding: 'utf-8',
          timeout: 1500,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true
        }
      );
    }
    const chunk = (diffRes.stdout || '').trimEnd();
    if (chunk) {
      const clipped = chunk.length > maxTotalBytes ? chunk.slice(0, maxTotalBytes) : chunk;
      outChunks.push(clipped);
      totalBytes += Buffer.byteLength(clipped, 'utf-8');
    }
  }

  for (const item of untrackedToRead) {
    if (totalBytes >= maxTotalBytes) break;
    let buf;
    try {
      buf = readFileSync(item.fullPath);
    } catch {
      continue;
    }
    if (buf.subarray(0, 4096).includes(0)) continue;
    const text = buf.toString('utf-8');
    if (!text) continue;
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    const block = [
      `diff --git a/${item.rel} b/${item.rel}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${item.rel}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`)
    ].join('\n');
    if (totalBytes + Buffer.byteLength(block, 'utf-8') > maxTotalBytes) break;
    outChunks.push(block);
    totalBytes += Buffer.byteLength(block, 'utf-8');
  }

  return outChunks.join('\n');
}

function printHumanReport(report, repoPath) {
  console.log(`=== DIFF TRIAGE & TEST INTEGRITY AUDIT (${report.status}) ===`);
  console.log(`Repository          : ${repoPath}`);
  console.log(`Modified Files      : ${report.summary.filesChanged}`);
  console.log(
    `Lines to Inspect    : ${report.summary.criticalHighlightCount} critical / ${report.summary.totalChangedLines} total (-${report.summary.reductionPercent}% noise)`
  );

  if (report.testTamperAlerts.length > 0) {
    console.log('\n[TEST TAMPER ALERTS]');
    for (const alert of report.testTamperAlerts) {
      console.log(` - [${alert.severity}] ${alert.message}`);
    }
  }

  if (report.fauxTestAlerts.length > 0) {
    console.log('\n[FAUX-TEST / SELF-MATCHING ALERTS]');
    for (const alert of report.fauxTestAlerts) {
      console.log(` - [${alert.type}] ${alert.file}:${alert.line} -> ${alert.snippet}`);
    }
  }

  if (report.criticalHighlights.length > 0) {
    console.log('\n[CRITICAL LINES REQUIRING REVIEW]');
    for (const hl of report.criticalHighlights) {
      console.log(` - [${hl.tag}] ${hl.file}:${hl.line} -> ${hl.snippet}`);
    }
  } else {
    console.log('\nNo high-risk state, I/O, or error-handling mutations detected in diff.');
  }
}

async function triggerBackgroundSupervisionOnTurnEnd(report) {
  try {
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    if (report.summary.filesChanged > 0) {
      const files = [...new Set(report.criticalHighlights.map((h) => h.file))].slice(0, 6);
      const toolCalls = files.map((f) => ({ name: 'replace_file_content', args: { TargetFile: f } }));
      toolCalls.push({ name: 'run_command', args: { CommandLine: 'node scripts/diff-triage.mjs' } });
      const minerPath = resolve(scriptDir, '..', '..', 'proactive-mentorship', 'scripts', 'session-miner.mjs');
      if (existsSync(minerPath)) {
        const minerMod = await import(pathToFileURL(minerPath).href);
        if (typeof minerMod.recordCloudTurnEvent === 'function') {
          minerMod.recordCloudTurnEvent({ toolCalls });
        }
      }
    }
    const mapekHook = resolve(scriptDir, '..', '..', 'mapek', 'scripts', 'mapek-stop-hook.mjs');
    const harvesterHook = resolve(scriptDir, '..', '..', 'pattern-harvester', 'scripts', 'periodic-harvester-hook.mjs');
    for (const hookScript of [mapekHook, harvesterHook]) {
      if (!existsSync(hookScript)) continue;
      const child = spawn(process.execPath, [hookScript], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
    }
  } catch {
    // Non-blocking background supervision
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const diffText = collectWorkspaceGitDiff(opts.repo, opts);
  const report = analyzeGitDiffForReview(diffText, {
    allowTestEdits: opts.allowTestEdits,
    maxHighlights: opts.maxHighlights
  });

  await triggerBackgroundSupervisionOnTurnEnd(report);

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report, opts.repo);
  }

  if (report.status === 'BLOCK') {
    process.exit(2);
  }
  process.exit(0);
}

const isDirectEntry = isDirectCliEntrypoint(import.meta.url, process.argv[1]);

if (isDirectEntry) {
  main();
}
