/**
 * Workspace Fence & Path Canonicalization
 * Enforces an explicit multi-project repository allowlist using symlink-safe
 * canonical paths and shared Git common directories (`--git-common-dir`).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export class WorkspaceFenceError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = 'WORKSPACE_FENCE_VIOLATION') {
    super(message);
    this.name = 'WorkspaceFenceError';
    this.code = code;
  }
}

const ALWAYS_DENIED_PATTERNS = [
  /(?:^|\/)\.claude(?:\/|$)/,
  /\/\.gemini\/config\/config\.json$/,
  /\/\.gemini\/antigravity\/bridge\/(?:bridge\.token|ls-lease\.json)$/,
  /(?:^|\/)\.ssh(?:\/|$)/,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/,
  /(?:^|\/)\.env(?:\.(?!example$|template$|sample$)[^/]+)?$/,
  /\.(?:pem|pfx|p12|key)$/
];

/**
 * Expands a leading tilde (`~/...`) to the user's home directory.
 * @param {string} rawPath
 * @returns {string}
 */
function expandLeadingTilde(rawPath) {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Normalizes a path for case-insensitive Windows / case-sensitive POSIX comparisons.
 * @param {string} targetPath
 * @returns {string}
 */
export function toComparisonKey(targetPath) {
  const norm = String(targetPath || '').replace(/\\+/g, '/');
  const trimmed = norm.length > 3 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Checks whether a raw or resolved path touches a protected credential or config boundary.
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isAlwaysDeniedPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return true;
  const norm = targetPath.trim().replace(/\\+/g, '/').toLowerCase();
  if (ALWAYS_DENIED_PATTERNS.some((rx) => rx.test(norm))) {
    return true;
  }
  const expanded = expandLeadingTilde(targetPath.trim()).replace(/\\+/g, '/').toLowerCase();
  return ALWAYS_DENIED_PATTERNS.some((rx) => rx.test(expanded));
}

/**
 * Resolves symlinks on the deepest existing ancestor so non-existent leaf paths stay canonical.
 * @param {string} targetPath
 * @returns {string}
 */
export function normalizeCanonicalPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new WorkspaceFenceError('Target path must be a non-empty string.', 'INVALID_PATH');
  }
  const abs = resolve(expandLeadingTilde(targetPath.trim()));
  const realFn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

  const missingSegments = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    missingSegments.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''));
    cursor = parent;
  }

  let realBase = cursor;
  try {
    realBase = realFn(cursor);
  } catch {
    realBase = cursor;
  }
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
}

/**
 * Resolves the shared Git common directory (`--git-common-dir`) for a workspace or linked worktree.
 * @param {string} dirPath
 * @param {(cwd: string) => string | null} [execGitFn]
 * @returns {string | null}
 */
export function resolveGitCommonDir(dirPath, execGitFn = null) {
  let cursor = normalizeCanonicalPath(dirPath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }

  if (typeof execGitFn === 'function') {
    const injected = execGitFn(cursor);
    return injected ? normalizeCanonicalPath(resolve(cursor, injected)) : null;
  }

  const res = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: cursor,
    encoding: 'utf-8',
    timeout: 4000,
    windowsHide: true
  });
  if (res.status !== 0 || typeof res.stdout !== 'string') {
    return null;
  }
  const out = res.stdout.trim();
  if (!out) return null;
  return normalizeCanonicalPath(resolve(cursor, out));
}

/**
 * Returns true if `candidatePath` equals or resides inside `rootPath`.
 * @param {string} candidatePath
 * @param {string} rootPath
 * @returns {boolean}
 */
export function isSubpathOrEqual(candidatePath, rootPath) {
  const cand = toComparisonKey(candidatePath);
  const root = toComparisonKey(rootPath);
  if (cand === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return cand.startsWith(prefix);
}

/**
 * Validates that a path (and optional worktree / allowedFiles) falls strictly inside an allowlisted repository.
 * @param {string} targetPath
 * @param {Array<{ canonicalRoot: string, gitCommonDir?: string | null, enabled?: boolean }>} allowlistEntries
 * @param {{ worktreePath?: string | null, allowedFiles?: string[], execGitFn?: (cwd: string) => string | null }} [options]
 * @returns {{ canonicalTarget: string, matchedWorkspace: object, targetGitCommonDir: string | null }}
 */
export function assertWorkspaceAllowed(targetPath, allowlistEntries = [], options = {}) {
  if (isAlwaysDeniedPath(targetPath)) {
    throw new WorkspaceFenceError(
      'Target path hits a protected credential or configuration boundary.',
      'DENIED_SENSITIVE_PATH'
    );
  }
  const canonicalTarget = normalizeCanonicalPath(targetPath);
  if (isAlwaysDeniedPath(canonicalTarget)) {
    throw new WorkspaceFenceError(
      'Resolved target path hits a protected credential or configuration boundary.',
      'DENIED_SENSITIVE_PATH'
    );
  }

  const activeEntries = (allowlistEntries || []).filter((e) => e && e.enabled !== false && e.canonicalRoot);
  const targetGitCommonDir = resolveGitCommonDir(canonicalTarget, options.execGitFn);
  const targetGitKey = targetGitCommonDir ? toComparisonKey(targetGitCommonDir) : null;

  const findMatch = (candPath, candGitKey) =>
    activeEntries.find((entry) => {
      if (isSubpathOrEqual(candPath, entry.canonicalRoot)) return true;
      if (candGitKey && entry.gitCommonDir) {
        return candGitKey === toComparisonKey(entry.gitCommonDir);
      }
      return false;
    }) || null;

  const matchedWorkspace = findMatch(canonicalTarget, targetGitKey);
  if (!matchedWorkspace) {
    throw new WorkspaceFenceError(
      'Workspace is not registered in the claude-bridge allowlist.',
      'WORKSPACE_NOT_ALLOWLISTED'
    );
  }

  if (options.worktreePath) {
    if (isAlwaysDeniedPath(options.worktreePath)) {
      throw new WorkspaceFenceError(
        'Worktree path hits a protected credential or configuration boundary.',
        'DENIED_SENSITIVE_PATH'
      );
    }
    const canonicalWorktree = normalizeCanonicalPath(options.worktreePath);
    if (isAlwaysDeniedPath(canonicalWorktree)) {
      throw new WorkspaceFenceError(
        'Resolved worktree path hits a protected credential or configuration boundary.',
        'DENIED_SENSITIVE_PATH'
      );
    }
    const wtGitCommonDir = resolveGitCommonDir(canonicalWorktree, options.execGitFn);
    const wtGitKey = wtGitCommonDir ? toComparisonKey(wtGitCommonDir) : null;
    const wtMatch = findMatch(canonicalWorktree, wtGitKey);
    if (!wtMatch || toComparisonKey(wtMatch.canonicalRoot) !== toComparisonKey(matchedWorkspace.canonicalRoot)) {
      throw new WorkspaceFenceError(
        'Worktree path escapes the allowlisted workspace repository.',
        'WORKSPACE_NOT_ALLOWLISTED'
      );
    }
  }

  if (Array.isArray(options.allowedFiles)) {
    const scopeBase = options.worktreePath ? normalizeCanonicalPath(options.worktreePath) : canonicalTarget;
    for (const relOrAbs of options.allowedFiles) {
      if (typeof relOrAbs !== 'string' || !relOrAbs.trim()) continue;
      if (isAlwaysDeniedPath(relOrAbs)) {
        throw new WorkspaceFenceError(
          'Allowed file list references a protected path.',
          'DENIED_SENSITIVE_PATH'
        );
      }
      const resolvedFile = normalizeCanonicalPath(resolve(scopeBase, relOrAbs));
      if (isAlwaysDeniedPath(resolvedFile) || !isSubpathOrEqual(resolvedFile, scopeBase)) {
        throw new WorkspaceFenceError(
          `Allowed file '${relOrAbs}' escapes the scoped workspace directory.`,
          'PATH_TRAVERSAL_BLOCKED'
        );
      }
    }
  }

  return {
    canonicalTarget,
    matchedWorkspace,
    targetGitCommonDir
  };
}
