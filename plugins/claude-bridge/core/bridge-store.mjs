/**
 * Transactional SQLite WAL Coordination Store (`node:sqlite`)
 * Persists allowlisted workspaces, peer leases, task contracts, worktree locks, and audit messages.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  routeBridgeTask,
  sanitizePayloadForBlindReview
} from './capability-router.mjs';
import {
  WorkspaceFenceError,
  assertWorkspaceAllowed,
  isAlwaysDeniedPath,
  normalizeCanonicalPath,
  resolveGitCommonDir,
  toComparisonKey
} from './workspace-fence.mjs';

const VALID_VERDICTS = new Set(['APPROVATO', 'RICHIEDE_FIX', 'CONFLITTO_SOGLIE', 'COMPLETATO']);
export const DEFAULT_CLAIM_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_ATTEMPTS = 3;

const EVENT_UI_KIND_MAP = Object.freeze({
  QUEUED: 'DISPATCHED',
  CLAIMED: 'CLAIMED',
  CLAIM_RENEWED: 'LEASE_RENEWED',
  CLAIM_EXPIRED_REQUEUED: 'EXPIRED_REQUEUED',
  CLAIM_ABANDONED_MAX_ATTEMPTS: 'ABANDONED',
  RESULT: 'RESULT_SUBMITTED',
  WAKEUP_DISPATCHED: 'WAKEUP_DISPATCHED',
  WAKEUP_FAILED: 'WAKEUP_FAILED',
  LOCK_ACQUIRED: 'LOCK_ACQUIRED',
  LOCK_RELEASED: 'LOCK_RELEASED',
  LOCK_EXPIRED: 'LOCK_EXPIRED',
  SESSION_PAUSED: 'SESSION_PAUSED',
  SESSION_RESUMED: 'SESSION_RESUMED',
  CHAT_PROMPT_SENT: 'CHAT_PROMPT_SENT',
  WEB_CHAT_PAUSED: 'WEB_CHAT_PAUSED',
  WEB_CHAT_RESUMED: 'WEB_CHAT_RESUMED',
  WAKEUP_CLAUDE_DISPATCHED: 'WAKEUP_CLAUDE_DISPATCHED',
  WAKEUP_CLAUDE_FAILED: 'WAKEUP_CLAUDE_FAILED',
  CLAUDE_WAKEUP_ENABLED: 'CLAUDE_WAKEUP_ENABLED',
  CLAUDE_WAKEUP_DISABLED: 'CLAUDE_WAKEUP_DISABLED'
});

function truncateText(value, maxLen = 240) {
  if (typeof value !== 'string') return '';
  const clean = value.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function sanitizeEventPayload(kind, rawPayload) {
  const src = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  switch (kind) {
    case 'QUEUED':
      return {
        capability: truncateText(String(src.capability || ''), 64),
        targetPeer: truncateText(String(src.targetPeer || ''), 48),
        blindMode: Boolean(src.blindMode)
      };
    case 'CLAIMED':
    case 'CLAIM_RENEWED':
      return {
        claimExpiresMs: Number.isFinite(src.claimExpiresMs) ? src.claimExpiresMs : null
      };
    case 'CLAIM_EXPIRED_REQUEUED':
    case 'CLAIM_ABANDONED_MAX_ATTEMPTS':
      return {
        previousClaimant: truncateText(String(src.previousClaimant || ''), 64),
        attempts: Number.isFinite(src.attempts) ? src.attempts : null,
        maxAttempts: Number.isFinite(src.maxAttempts) ? src.maxAttempts : null
      };
    case 'RESULT':
      return {
        verdict: truncateText(String(src.verdict || ''), 32),
        findingsCount: Number.isFinite(src.findingsCount) ? src.findingsCount : 0
      };
    case 'WAKEUP_DISPATCHED':
      return {
        conversationId: truncateText(String(src.conversationId || ''), 80) || null
      };
    case 'WAKEUP_FAILED':
      return {
        reason: truncateText(String(src.reason || 'wakeup_unavailable'), 120)
      };
    case 'LOCK_ACQUIRED':
    case 'LOCK_RELEASED':
    case 'LOCK_EXPIRED':
      return {
        worktreePath: truncateText(String(src.worktreePath || ''), 200),
        expiresAtMs: Number.isFinite(src.expiresAtMs) ? src.expiresAtMs : null
      };
    case 'SESSION_PAUSED':
    case 'SESSION_RESUMED':
      return {
        sessionActive: Boolean(src.sessionActive)
      };
    case 'CHAT_PROMPT_SENT':
      return {
        capability: truncateText(String(src.capability || ''), 64),
        targetPeer: truncateText(String(src.targetPeer || ''), 48)
      };
    case 'WEB_CHAT_PAUSED':
    case 'WEB_CHAT_RESUMED':
      return {
        webChatEnabled: Boolean(src.webChatEnabled)
      };
    case 'WAKEUP_CLAUDE_DISPATCHED':
      return {
        durationMs: Number.isFinite(src.durationMs) ? src.durationMs : null
      };
    case 'WAKEUP_CLAUDE_FAILED':
      return {
        reason: truncateText(String(src.reason || 'claude_wakeup_failed'), 120),
        exitCode: Number.isFinite(src.exitCode) ? src.exitCode : null,
        durationMs: Number.isFinite(src.durationMs) ? src.durationMs : null
      };
    case 'CLAUDE_WAKEUP_ENABLED':
    case 'CLAUDE_WAKEUP_DISABLED':
      return {
        claudeWakeupEnabled: Boolean(src.claudeWakeupEnabled)
      };
    default:
      return {};
  }
}

function computeWorkspaceId(canonicalRoot) {
  return createHash('sha256').update(toComparisonKey(canonicalRoot)).digest('hex').slice(0, 16);
}

function parseJsonColumn(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class BridgeStore {
  /**
   * @param {{ dbPath?: string, execGitFn?: (cwd: string) => string | null, claimTtlMs?: number, maxAttempts?: number }} [options]
   */
  constructor(options = {}) {
    const dbPath = options.dbPath || ':memory:';
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.execGitFn = options.execGitFn || null;
    this.claimTtlMs = Math.max(50, Number(options.claimTtlMs) || DEFAULT_CLAIM_TTL_MS);
    this.maxAttempts = Math.max(1, Number(options.maxAttempts) || DEFAULT_MAX_ATTEMPTS);
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY,
        canonical_root TEXT NOT NULL UNIQUE,
        git_common_dir TEXT,
        label TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS peers (
        peer_id TEXT PRIMARY KEY,
        host_kind TEXT NOT NULL,
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        ls_address TEXT,
        project_id TEXT,
        last_seen_ms INTEGER NOT NULL,
        lease_expires_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        parent_task_id TEXT,
        capability TEXT NOT NULL,
        correlation_depth INTEGER NOT NULL DEFAULT 1,
        author_peer TEXT NOT NULL,
        target_peer TEXT NOT NULL,
        reviewer_peer TEXT NOT NULL,
        claimed_by TEXT,
        claim_expires_ms INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        round INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        blind_mode INTEGER NOT NULL DEFAULT 1,
        goal TEXT NOT NULL,
        test_command TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'peer',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS contracts (
        task_id TEXT PRIMARY KEY,
        worktree_path TEXT,
        allowed_files_json TEXT NOT NULL DEFAULT '[]',
        approved_equations_json TEXT NOT NULL DEFAULT '[]',
        context_pack TEXT NOT NULL DEFAULT '',
        diff_snapshot TEXT NOT NULL DEFAULT '',
        author_notes TEXT NOT NULL DEFAULT '',
        verdict TEXT,
        summary TEXT NOT NULL DEFAULT '',
        findings_json TEXT NOT NULL DEFAULT '[]',
        test_receipt TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS worktree_locks (
        lock_key TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        owner_peer TEXT NOT NULL,
        task_id TEXT,
        acquired_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS messages (
        msg_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        sender_peer TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS session_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        event_id TEXT PRIMARY KEY,
        task_id TEXT,
        workspace_id TEXT,
        sender_peer TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dashboard_sessions (
        sid_hash TEXT PRIMARY KEY,
        remote_address TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      INSERT OR IGNORE INTO session_meta (key, value) VALUES ('collaboration_active', '1');
      INSERT OR IGNORE INTO session_meta (key, value) VALUES ('web_chat_enabled', '1');
      INSERT OR IGNORE INTO session_meta (key, value) VALUES ('claude_wakeup_enabled', '0');
      CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(target_peer, status, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at_ms DESC);
    `);

    const taskCols = new Set(this.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
    if (!taskCols.has('claim_expires_ms')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN claim_expires_ms INTEGER');
    }
    if (!taskCols.has('attempts')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    }
    if (!taskCols.has('max_attempts')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3');
    }
    if (!taskCols.has('origin')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'peer'");
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_origin ON tasks(origin, status, created_at_ms)');
  }

  /**
   * Registers or re-enables a repository root in the workspace allowlist.
   * @param {string} rawPath
   * @param {{ label?: string, nowMs?: number }} [options]
   */
  allowWorkspace(rawPath, options = {}) {
    if (isAlwaysDeniedPath(rawPath)) {
      throw new WorkspaceFenceError(
        'Cannot allowlist a protected credential or configuration directory.',
        'DENIED_SENSITIVE_PATH'
      );
    }
    const canonicalRoot = normalizeCanonicalPath(rawPath);
    if (isAlwaysDeniedPath(canonicalRoot)) {
      throw new WorkspaceFenceError(
        'Resolved workspace hits a protected credential or configuration boundary.',
        'DENIED_SENSITIVE_PATH'
      );
    }
    const workspaceId = computeWorkspaceId(canonicalRoot);
    const gitCommonDir = resolveGitCommonDir(canonicalRoot, this.execGitFn);
    const nowMs = options.nowMs ?? Date.now();
    const label = typeof options.label === 'string' ? options.label.trim() : '';

    this.db
      .prepare(
        `INSERT INTO workspaces (workspace_id, canonical_root, git_common_dir, label, enabled, created_at_ms)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           canonical_root = excluded.canonical_root,
           git_common_dir = excluded.git_common_dir,
           label = CASE WHEN excluded.label != '' THEN excluded.label ELSE workspaces.label END,
           enabled = 1`
      )
      .run(workspaceId, canonicalRoot, gitCommonDir, label, nowMs);

    return {
      workspaceId,
      canonicalRoot,
      gitCommonDir,
      label,
      enabled: true,
      createdAtMs: nowMs
    };
  }

  /**
   * Disables and removes a workspace from the active allowlist.
   * @param {string} rawPathOrId
   * @returns {{ removed: boolean, workspaceId: string | null }}
   */
  removeWorkspace(rawPathOrId) {
    const byId = this.db
      .prepare('SELECT workspace_id FROM workspaces WHERE workspace_id = ?')
      .get(String(rawPathOrId || '').trim());
    if (byId) {
      this.db.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(byId.workspace_id);
      return { removed: true, workspaceId: byId.workspace_id };
    }
    const canonicalRoot = normalizeCanonicalPath(rawPathOrId);
    const key = toComparisonKey(canonicalRoot);
    const all = this.listWorkspaces({ onlyEnabled: false });
    const match = all.find((w) => toComparisonKey(w.canonicalRoot) === key);
    if (!match) {
      return { removed: false, workspaceId: null };
    }
    this.db.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(match.workspaceId);
    return { removed: true, workspaceId: match.workspaceId };
  }

  /**
   * Lists configured repositories in the workspace allowlist.
   * @param {{ onlyEnabled?: boolean }} [options]
   */
  listWorkspaces(options = {}) {
    const onlyEnabled = options.onlyEnabled !== false;
    const sql = onlyEnabled
      ? 'SELECT * FROM workspaces WHERE enabled = 1 ORDER BY created_at_ms ASC'
      : 'SELECT * FROM workspaces ORDER BY created_at_ms ASC';
    return this.db
      .prepare(sql)
      .all()
      .map((row) => ({
        workspaceId: row.workspace_id,
        canonicalRoot: row.canonical_root,
        gitCommonDir: row.git_common_dir || null,
        label: row.label || '',
        enabled: row.enabled === 1,
        createdAtMs: row.created_at_ms
      }));
  }

  /**
   * Refreshes a live peer heartbeat/lease.
   */
  upsertPeerLease({
    peerId,
    hostKind,
    capabilities = [],
    lsAddress = null,
    projectId = null,
    ttlMs = 120000,
    nowMs = Date.now()
  }) {
    const safeId = String(peerId || hostKind || 'unknown-peer').trim();
    const leaseExpiresMs = nowMs + Math.max(1000, Number(ttlMs) || 120000);
    this.db
      .prepare(
        `INSERT INTO peers (peer_id, host_kind, capabilities_json, ls_address, project_id, last_seen_ms, lease_expires_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET
           host_kind = excluded.host_kind,
           capabilities_json = excluded.capabilities_json,
           ls_address = COALESCE(excluded.ls_address, peers.ls_address),
           project_id = COALESCE(excluded.project_id, peers.project_id),
           last_seen_ms = excluded.last_seen_ms,
           lease_expires_ms = excluded.lease_expires_ms`
      )
      .run(
        safeId,
        String(hostKind || 'unknown'),
        JSON.stringify(Array.isArray(capabilities) ? capabilities : []),
        lsAddress || null,
        projectId || null,
        nowMs,
        leaseExpiresMs
      );
    return { peerId: safeId, hostKind, lastSeenMs: nowMs, leaseExpiresMs };
  }

  /**
   * Lists currently active peer leases.
   * @param {number} [nowMs]
   */
  listActivePeers(nowMs = Date.now()) {
    this.db.prepare('DELETE FROM peers WHERE lease_expires_ms <= ?').run(nowMs);
    return this.db
      .prepare('SELECT * FROM peers ORDER BY last_seen_ms DESC')
      .all()
      .map((row) => ({
        peerId: row.peer_id,
        hostKind: row.host_kind,
        capabilities: parseJsonColumn(row.capabilities_json, []),
        lsAddress: row.ls_address || null,
        projectId: row.project_id || null,
        lastSeenMs: row.last_seen_ms,
        leaseExpiresMs: row.lease_expires_ms
      }));
  }

  setCollaborationSessionActive(active, senderPeer = 'system', nowMs = Date.now()) {
    const next = Boolean(active);
    this.db
      .prepare(
        `INSERT INTO session_meta (key, value) VALUES ('collaboration_active', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(next ? '1' : '0');
    this.db
      .prepare(
        `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
         VALUES (?, NULL, NULL, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        String(senderPeer || 'system'),
        next ? 'SESSION_RESUMED' : 'SESSION_PAUSED',
        JSON.stringify({ sessionActive: next }),
        nowMs
      );
    return next;
  }

  isCollaborationSessionActive() {
    const row = this.db
      .prepare("SELECT value FROM session_meta WHERE key = 'collaboration_active'")
      .get();
    return row ? row.value === '1' : true;
  }

  setWebChatEnabled(enabled, senderPeer = 'system', nowMs = Date.now()) {
    const next = Boolean(enabled);
    this.db
      .prepare(
        `INSERT INTO session_meta (key, value) VALUES ('web_chat_enabled', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(next ? '1' : '0');
    this.db
      .prepare(
        `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
         VALUES (?, NULL, NULL, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        String(senderPeer || 'system'),
        next ? 'WEB_CHAT_RESUMED' : 'WEB_CHAT_PAUSED',
        JSON.stringify({ webChatEnabled: next }),
        nowMs
      );
    return next;
  }

  isWebChatEnabled() {
    const row = this.db
      .prepare("SELECT value FROM session_meta WHERE key = 'web_chat_enabled'")
      .get();
    return row ? row.value === '1' : true;
  }

  setClaudeWakeupEnabled(enabled, senderPeer = 'system', nowMs = Date.now()) {
    const next = Boolean(enabled);
    this.db
      .prepare(
        `INSERT INTO session_meta (key, value) VALUES ('claude_wakeup_enabled', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(next ? '1' : '0');
    this.db
      .prepare(
        `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
         VALUES (?, NULL, NULL, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        String(senderPeer || 'system'),
        next ? 'CLAUDE_WAKEUP_ENABLED' : 'CLAUDE_WAKEUP_DISABLED',
        JSON.stringify({ claudeWakeupEnabled: next }),
        nowMs
      );
    return next;
  }

  isClaudeWakeupEnabled() {
    const row = this.db
      .prepare("SELECT value FROM session_meta WHERE key = 'claude_wakeup_enabled'")
      .get();
    return row ? row.value === '1' : false;
  }

  recordClaudeWakeupEvent({
    taskId,
    workspaceId = null,
    dispatched = false,
    reason = null,
    exitCode = null,
    durationMs = null,
    nowMs = Date.now()
  }) {
    const kind = dispatched ? 'WAKEUP_CLAUDE_DISPATCHED' : 'WAKEUP_CLAUDE_FAILED';
    const payload = dispatched
      ? { durationMs }
      : { reason: reason || 'claude_wakeup_failed', exitCode, durationMs };
    const eventId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
         VALUES (?, ?, ?, 'bridge-daemon', ?, ?, ?)`
      )
      .run(eventId, taskId || null, workspaceId || null, kind, JSON.stringify(payload), nowMs);
    return { eventId, taskId, kind, createdAtMs: nowMs };
  }

  saveDashboardSession({ sidHash, remoteAddress, expiresAtMs, maxSessions = 32, nowMs = Date.now() }) {
    this.db.prepare('DELETE FROM dashboard_sessions WHERE expires_at_ms <= ?').run(nowMs);
    this.db
      .prepare(
        `INSERT INTO dashboard_sessions (sid_hash, remote_address, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(sid_hash) DO UPDATE SET
           remote_address = excluded.remote_address,
           expires_at_ms = excluded.expires_at_ms`
      )
      .run(String(sidHash), String(remoteAddress || ''), Number(expiresAtMs), nowMs);

    const overflow = this.db
      .prepare(
        `SELECT sid_hash FROM dashboard_sessions
         ORDER BY created_at_ms DESC
         LIMIT -1 OFFSET ?`
      )
      .all(Math.max(1, Number(maxSessions) || 32));
    if (overflow.length > 0) {
      const del = this.db.prepare('DELETE FROM dashboard_sessions WHERE sid_hash = ?');
      for (const row of overflow) del.run(row.sid_hash);
    }
  }

  getDashboardSession(sidHash, nowMs = Date.now()) {
    const row = this.db
      .prepare('SELECT sid_hash, remote_address, expires_at_ms, created_at_ms FROM dashboard_sessions WHERE sid_hash = ?')
      .get(String(sidHash || ''));
    if (!row) return null;
    if (row.expires_at_ms <= nowMs) {
      this.db.prepare('DELETE FROM dashboard_sessions WHERE sid_hash = ?').run(row.sid_hash);
      return null;
    }
    return {
      sidHash: row.sid_hash,
      remoteAddress: row.remote_address,
      expiresAtMs: row.expires_at_ms,
      createdAtMs: row.created_at_ms
    };
  }

  deleteDashboardSession(sidHash) {
    this.db.prepare('DELETE FROM dashboard_sessions WHERE sid_hash = ?').run(String(sidHash || ''));
  }

  revokeAllDashboardSessions() {
    const res = this.db.prepare('DELETE FROM dashboard_sessions').run();
    return Number(res.changes || 0);
  }

  countActiveWebTasks() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE origin = 'human-web' AND status IN ('QUEUED', 'IN_PROGRESS')")
      .get();
    return Number(row?.cnt || 0);
  }

  /**
   * Acquires, renews, or releases a Single-Writer lock on a worktree inside an allowlisted workspace.
   */
  manageWorktreeLock({
    action = 'acquire',
    workspaceRoot,
    worktreePath,
    ownerPeer,
    taskId = null,
    ttlSeconds = 900,
    nowMs = Date.now()
  }) {
    const targetWorktree = worktreePath || workspaceRoot;
    const fence = assertWorkspaceAllowed(workspaceRoot, this.listWorkspaces(), {
      worktreePath: targetWorktree,
      execGitFn: this.execGitFn
    });
    const canonicalWt = normalizeCanonicalPath(targetWorktree);
    const lockKey = toComparisonKey(canonicalWt);
    const safeOwner = String(ownerPeer || '').trim();
    if (!safeOwner) {
      const err = new Error('ownerPeer is required for worktree lock operations.');
      err.code = 'INVALID_OWNER_PEER';
      throw err;
    }

    const ttlMs = Math.min(Math.max(Number(ttlSeconds) || 900, 10), 86400) * 1000;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const expiredLocks = this.db
        .prepare('SELECT workspace_id, worktree_path, owner_peer, task_id, expires_at_ms FROM worktree_locks WHERE expires_at_ms <= ?')
        .all(nowMs);
      if (expiredLocks.length > 0) {
        this.db.prepare('DELETE FROM worktree_locks WHERE expires_at_ms <= ?').run(nowMs);
        const insExp = this.db.prepare(
          `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
           VALUES (?, ?, ?, ?, 'LOCK_EXPIRED', ?, ?)`
        );
        for (const exp of expiredLocks) {
          insExp.run(
            randomUUID(),
            exp.task_id || null,
            exp.workspace_id,
            exp.owner_peer,
            JSON.stringify({ worktreePath: exp.worktree_path, expiresAtMs: exp.expires_at_ms }),
            nowMs
          );
        }
      }
      const existing = this.db.prepare('SELECT * FROM worktree_locks WHERE lock_key = ?').get(lockKey);

      if (action === 'release') {
        if (existing && existing.owner_peer !== safeOwner) {
          const err = new Error(
            `Worktree lock is held by '${existing.owner_peer}' and cannot be released by '${safeOwner}'.`
          );
          err.code = 'WORKTREE_LOCKED';
          throw err;
        }
        this.db.prepare('DELETE FROM worktree_locks WHERE lock_key = ?').run(lockKey);
        if (existing) {
          this.db
            .prepare(
              `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
               VALUES (?, ?, ?, ?, 'LOCK_RELEASED', ?, ?)`
            )
            .run(
              randomUUID(),
              existing.task_id || null,
              existing.workspace_id,
              safeOwner,
              JSON.stringify({ worktreePath: canonicalWt }),
              nowMs
            );
        }
        this.db.exec('COMMIT');
        return { released: Boolean(existing), lockKey, worktreePath: canonicalWt, ownerPeer: safeOwner };
      }

      if (action === 'renew') {
        if (!existing || existing.owner_peer !== safeOwner) {
          const err = new Error(`No active lock held by '${safeOwner}' on '${canonicalWt}'.`);
          err.code = 'WORKTREE_LOCK_MISSING';
          throw err;
        }
        const nextExp = nowMs + ttlMs;
        this.db
          .prepare('UPDATE worktree_locks SET expires_at_ms = ? WHERE lock_key = ?')
          .run(nextExp, lockKey);
        this.db.exec('COMMIT');
        return {
          lockKey,
          workspaceId: existing.workspace_id,
          worktreePath: existing.worktree_path,
          ownerPeer: existing.owner_peer,
          taskId: existing.task_id,
          acquiredAtMs: existing.acquired_at_ms,
          expiresAtMs: nextExp
        };
      }

      if (existing && existing.owner_peer !== safeOwner) {
        const err = new Error(
          `Worktree '${canonicalWt}' is already locked by '${existing.owner_peer}' until ${new Date(existing.expires_at_ms).toISOString()}.`
        );
        err.code = 'WORKTREE_LOCKED';
        throw err;
      }

      const expiresAtMs = nowMs + ttlMs;
      const acquiredAtMs = existing ? existing.acquired_at_ms : nowMs;
      this.db
        .prepare(
          `INSERT INTO worktree_locks (lock_key, workspace_id, worktree_path, owner_peer, task_id, acquired_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(lock_key) DO UPDATE SET
             owner_peer = excluded.owner_peer,
             task_id = COALESCE(excluded.task_id, worktree_locks.task_id),
             expires_at_ms = excluded.expires_at_ms`
        )
        .run(
          lockKey,
          fence.matchedWorkspace.workspaceId,
          canonicalWt,
          safeOwner,
          taskId,
          acquiredAtMs,
          expiresAtMs
        );
      this.db
        .prepare(
          `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
           VALUES (?, ?, ?, ?, 'LOCK_ACQUIRED', ?, ?)`
        )
        .run(
          randomUUID(),
          taskId || null,
          fence.matchedWorkspace.workspaceId,
          safeOwner,
          JSON.stringify({ worktreePath: canonicalWt, expiresAtMs }),
          nowMs
        );
      this.db.exec('COMMIT');

      return {
        lockKey,
        workspaceId: fence.matchedWorkspace.workspaceId,
        worktreePath: canonicalWt,
        ownerPeer: safeOwner,
        taskId,
        acquiredAtMs,
        expiresAtMs
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already closed
      }
      throw err;
    }
  }

  /**
   * Enqueues a routed task and contract inside an allowlisted workspace.
   */
  enqueueTask(input = {}) {
    const nowMs = input.nowMs ?? Date.now();
    const fence = assertWorkspaceAllowed(input.workspaceRoot, this.listWorkspaces(), {
      worktreePath: input.worktreePath,
      allowedFiles: input.allowedFiles,
      execGitFn: this.execGitFn
    });

    const route = routeBridgeTask({
      capability: input.capability || 'blind_diff_review',
      authorPeer: input.authorPeer || 'antigravity',
      target: input.target || 'auto',
      blindMode: input.blindMode,
      round: input.round ?? 1,
      correlationDepth: input.correlationDepth ?? 1
    });

    const sanitized = sanitizePayloadForBlindReview(
      {
        goal: input.goal,
        approvedEquations: input.approvedEquations,
        allowedFiles: input.allowedFiles,
        testCommand: input.testCommand,
        diffSnapshot: input.diffSnapshot,
        contextPack: input.contextPack,
        worktreePath: input.worktreePath ? normalizeCanonicalPath(input.worktreePath) : null,
        authorNotes: input.authorNotes
      },
      route.blindMode
    );

    if (!sanitized.goal) {
      const err = new Error('Task goal must be a non-empty string.');
      err.code = 'INVALID_GOAL';
      throw err;
    }

    const taskId = input.taskId || `task-${randomUUID().slice(0, 12)}`;
    const maxAttempts = Math.max(1, Number(input.maxAttempts) || this.maxAttempts);
    const origin = input.origin === 'human-web' ? 'human-web' : 'peer';

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO tasks (
             task_id, workspace_id, parent_task_id, capability, correlation_depth,
             author_peer, target_peer, reviewer_peer, claimed_by, claim_expires_ms,
             attempts, max_attempts, round, status, blind_mode, goal, test_command, origin,
             created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          taskId,
          fence.matchedWorkspace.workspaceId,
          input.parentTaskId || null,
          route.capability,
          route.correlationDepth,
          route.authorPeer,
          route.targetPeer,
          route.reviewerPeer,
          maxAttempts,
          route.round,
          route.blindMode ? 1 : 0,
          sanitized.goal,
          sanitized.testCommand,
          origin,
          nowMs,
          nowMs
        );

      this.db
        .prepare(
          `INSERT INTO contracts (
             task_id, worktree_path, allowed_files_json, approved_equations_json,
             context_pack, diff_snapshot, author_notes
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          taskId,
          sanitized.worktreePath,
          JSON.stringify(sanitized.allowedFiles),
          JSON.stringify(sanitized.approvedEquations),
          sanitized.contextPack,
          sanitized.diffSnapshot,
          sanitized.authorNotes || ''
        );

      this.db
        .prepare(
          `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
           VALUES (?, ?, ?, 'QUEUED', ?, ?)`
        )
        .run(
          randomUUID(),
          taskId,
          route.authorPeer,
          JSON.stringify({ targetPeer: route.targetPeer, capability: route.capability }),
          nowMs
        );

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return this.getTask(taskId);
  }

  /**
   * Re-queues expired `IN_PROGRESS` claims below `max_attempts`, or marks them `FAILED_ABANDONED`.
   * @param {number} [nowMs]
   * @returns {{ requeuedCount: number, abandonedCount: number }}
   */
  requeueExpiredClaims(nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    let requeuedCount = 0;
    let abandonedCount = 0;
    try {
      const expired = this.db
        .prepare(
          `SELECT task_id, attempts, max_attempts FROM tasks
           WHERE status = 'IN_PROGRESS' AND claim_expires_ms IS NOT NULL AND claim_expires_ms <= ?`
        )
        .all(nowMs);

      for (const row of expired) {
        if (row.attempts < row.max_attempts) {
          this.db
            .prepare(
              `UPDATE tasks
               SET status = 'QUEUED', claimed_by = NULL, claim_expires_ms = NULL, updated_at_ms = ?
               WHERE task_id = ? AND status = 'IN_PROGRESS'`
            )
            .run(nowMs, row.task_id);
          this.db
            .prepare(
              `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
               VALUES (?, ?, 'broker', 'CLAIM_EXPIRED_REQUEUED', ?, ?)`
            )
            .run(randomUUID(), row.task_id, JSON.stringify({ attempts: row.attempts }), nowMs);
          requeuedCount += 1;
        } else {
          this.db
            .prepare(
              `UPDATE tasks
               SET status = 'FAILED_ABANDONED', claim_expires_ms = NULL, updated_at_ms = ?
               WHERE task_id = ? AND status = 'IN_PROGRESS'`
            )
            .run(nowMs, row.task_id);
          this.db
            .prepare(
              `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
               VALUES (?, ?, 'broker', 'CLAIM_ABANDONED_MAX_ATTEMPTS', ?, ?)`
            )
            .run(randomUUID(), row.task_id, JSON.stringify({ attempts: row.attempts }), nowMs);
          abandonedCount += 1;
        }
      }
      this.db.exec('COMMIT');
      return { requeuedCount, abandonedCount };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  /**
   * Renews claim expiration for a specific claimed task or all active claims held by `peerId`.
   */
  renewClaimLease({ taskId = null, peerKind = null, peerId, ttlMs = this.claimTtlMs, nowMs = Date.now() }) {
    const safePeerId = String(peerId || '').trim();
    if (!safePeerId) {
      const err = new Error('peerId is required to renew a claim lease.');
      err.code = 'INVALID_PEER_ID';
      throw err;
    }
    const nextExp = nowMs + Math.max(50, Number(ttlMs) || this.claimTtlMs);
    if (taskId) {
      const res = peerKind
        ? this.db
            .prepare(
              `UPDATE tasks SET claim_expires_ms = ?, updated_at_ms = ?
               WHERE task_id = ? AND status = 'IN_PROGRESS' AND claimed_by = ? AND target_peer = ?`
            )
            .run(nextExp, nowMs, taskId, safePeerId, peerKind)
        : this.db
            .prepare(
              `UPDATE tasks SET claim_expires_ms = ?, updated_at_ms = ?
               WHERE task_id = ? AND status = 'IN_PROGRESS' AND claimed_by = ?`
            )
            .run(nextExp, nowMs, taskId, safePeerId);

      if (Number(res.changes || 0) !== 1) {
        const err = new Error(`Task '${taskId}' is not actively claimed by '${safePeerId}'.`);
        err.code = 'CLAIM_NOT_OWNED';
        throw err;
      }
      this.db
        .prepare(
          `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
           VALUES (?, ?, ?, 'CLAIM_RENEWED', ?, ?)`
        )
        .run(randomUUID(), taskId, safePeerId, JSON.stringify({ claimExpiresMs: nextExp }), nowMs);
      return this.getTask(taskId);
    }

    const res = peerKind
      ? this.db
          .prepare(
            `UPDATE tasks SET claim_expires_ms = ?, updated_at_ms = ?
             WHERE status = 'IN_PROGRESS' AND claimed_by = ? AND target_peer = ?`
          )
          .run(nextExp, nowMs, safePeerId, peerKind)
      : this.db
          .prepare(
            `UPDATE tasks SET claim_expires_ms = ?, updated_at_ms = ?
             WHERE status = 'IN_PROGRESS' AND claimed_by = ?`
          )
          .run(nextExp, nowMs, safePeerId);

    return { renewedCount: Number(res.changes || 0), claimExpiresMs: nextExp };
  }

  /**
   * Atomically claims the oldest queued task addressed to `peerKind`.
   */
  claimNextTask({ peerKind, peerId, workspaceRoot = null, claimTtlMs = this.claimTtlMs, nowMs = Date.now() }) {
    let filterWorkspaceId = null;
    if (workspaceRoot) {
      const fence = assertWorkspaceAllowed(workspaceRoot, this.listWorkspaces(), {
        execGitFn: this.execGitFn
      });
      filterWorkspaceId = fence.matchedWorkspace.workspaceId;
    }

    this.requeueExpiredClaims(nowMs);
    const effectiveTtlMs = Math.max(50, Number(claimTtlMs) || this.claimTtlMs);
    const claimExpiresMs = nowMs + effectiveTtlMs;
    const safeClaimant = String(peerId || peerKind);

    this.db.exec('BEGIN IMMEDIATE');
    let claimedTaskId = null;
    try {
      const candidate = filterWorkspaceId
        ? this.db
            .prepare(
              `SELECT task_id FROM tasks
               WHERE target_peer = ? AND status = 'QUEUED' AND workspace_id = ?
               ORDER BY created_at_ms ASC LIMIT 1`
            )
            .get(peerKind, filterWorkspaceId)
        : this.db
            .prepare(
              `SELECT task_id FROM tasks
               WHERE target_peer = ? AND status = 'QUEUED'
               ORDER BY created_at_ms ASC LIMIT 1`
            )
            .get(peerKind);

      if (!candidate) {
        this.db.exec('COMMIT');
        return null;
      }

      claimedTaskId = candidate.task_id;
      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'IN_PROGRESS', claimed_by = ?, attempts = attempts + 1, claim_expires_ms = ?, updated_at_ms = ?
           WHERE task_id = ? AND status = 'QUEUED'`
        )
        .run(safeClaimant, claimExpiresMs, nowMs, claimedTaskId);

      this.db
        .prepare(
          `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
           VALUES (?, ?, ?, 'CLAIMED', ?, ?)`
        )
        .run(randomUUID(), claimedTaskId, safeClaimant, JSON.stringify({ claimExpiresMs }), nowMs);

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return this.getTask(claimedTaskId);
  }

  /**
   * Submits structured review findings or task execution result, enforcing IN_PROGRESS state and claimant identity.
   */
  submitTaskResult({
    taskId,
    peerKind = null,
    peerId,
    verdict,
    summary = '',
    findings = [],
    diffSnapshot = null,
    testReceipt = '',
    nowMs = Date.now()
  }) {
    const cleanVerdict = String(verdict || '').trim().toUpperCase();
    if (!VALID_VERDICTS.has(cleanVerdict)) {
      const err = new Error(
        `Invalid verdict '${verdict}'. Allowed values: ${[...VALID_VERDICTS].join(', ')}.`
      );
      err.code = 'INVALID_VERDICT';
      throw err;
    }

    const safePeerId = String(peerId || '').trim();
    const nextStatus = cleanVerdict === 'CONFLITTO_SOGLIE' ? 'ESCALATED_CONFLICT' : 'COMPLETED';
    const cleanFindings = Array.isArray(findings) ? findings : [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db
        .prepare('SELECT status, target_peer, claimed_by FROM tasks WHERE task_id = ?')
        .get(taskId);

      if (!current) {
        const err = new Error(`Task '${taskId}' not found.`);
        err.code = 'TASK_NOT_FOUND';
        throw err;
      }

      if (current.status !== 'IN_PROGRESS') {
        const err = new Error(`Task '${taskId}' cannot accept results while in status '${current.status}'.`);
        err.code = 'TASK_NOT_IN_PROGRESS';
        throw err;
      }

      if (!safePeerId || current.claimed_by !== safePeerId || (peerKind && current.target_peer !== peerKind)) {
        const err = new Error(
          `Task '${taskId}' is claimed by '${current.claimed_by || 'none'}' (${current.target_peer}), not '${safePeerId || 'unknown'}'.`
        );
        err.code = 'SUBMITTER_MISMATCH';
        throw err;
      }

      const upd = this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, claim_expires_ms = NULL, updated_at_ms = ?
           WHERE task_id = ? AND status = 'IN_PROGRESS' AND claimed_by = ?`
        )
        .run(nextStatus, nowMs, taskId, safePeerId);

      if (Number(upd.changes || 0) !== 1) {
        const err = new Error(`Concurrent state transition prevented submitting result for task '${taskId}'.`);
        err.code = 'TASK_STATE_RACE';
        throw err;
      }

      this.db
        .prepare(
          `UPDATE contracts SET
             verdict = ?,
             summary = ?,
             findings_json = ?,
             diff_snapshot = COALESCE(?, diff_snapshot),
             test_receipt = ?
           WHERE task_id = ?`
        )
        .run(
          cleanVerdict,
          String(summary || ''),
          JSON.stringify(cleanFindings),
          typeof diffSnapshot === 'string' ? diffSnapshot : null,
          String(testReceipt || ''),
          taskId
        );

      this.db
        .prepare(
          `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
           VALUES (?, ?, ?, 'RESULT', ?, ?)`
        )
        .run(
          randomUUID(),
          taskId,
          safePeerId,
          JSON.stringify({ verdict: cleanVerdict, findingsCount: cleanFindings.length }),
          nowMs
        );

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return this.getTask(taskId);
  }

  /**
   * Hydrates a single task with its contract and workspace root.
   * @param {string} taskId
   */
  getTask(taskId) {
    const row = this.db
      .prepare(
        `SELECT t.*, c.worktree_path, c.allowed_files_json, c.approved_equations_json,
                c.context_pack, c.diff_snapshot, c.author_notes, c.verdict, c.summary,
                c.findings_json, c.test_receipt, w.canonical_root
         FROM tasks t
         JOIN contracts c ON c.task_id = t.task_id
         JOIN workspaces w ON w.workspace_id = t.workspace_id
         WHERE t.task_id = ?`
      )
      .get(taskId);

    if (!row) return null;
    const blindMode = row.blind_mode === 1;
    return {
      taskId: row.task_id,
      workspaceId: row.workspace_id,
      workspaceRoot: row.canonical_root,
      parentTaskId: row.parent_task_id || null,
      capability: row.capability,
      correlationDepth: row.correlation_depth,
      authorPeer: row.author_peer,
      targetPeer: row.target_peer,
      reviewerPeer: row.reviewer_peer,
      claimedBy: row.claimed_by || null,
      claimExpiresMs: row.claim_expires_ms ?? null,
      attempts: row.attempts ?? 0,
      maxAttempts: row.max_attempts ?? this.maxAttempts,
      round: row.round,
      status: row.status,
      blindMode,
      goal: row.goal,
      testCommand: row.test_command || '',
      origin: row.origin || 'peer',
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      contract: {
        worktreePath: row.worktree_path || null,
        allowedFiles: parseJsonColumn(row.allowed_files_json, []),
        approvedEquations: parseJsonColumn(row.approved_equations_json, []),
        contextPack: row.context_pack || '',
        diffSnapshot: row.diff_snapshot || '',
        ...(blindMode ? {} : { authorNotes: row.author_notes || '' }),
        verdict: row.verdict || null,
        summary: row.summary || '',
        findings: parseJsonColumn(row.findings_json, []),
        testReceipt: row.test_receipt || ''
      }
    };
  }

  /**
   * Reads a task resource artifact (`contract`, `diff`, or `context-pack`) respecting `blindMode`.
   */
  readTaskResource(taskId, kind) {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (kind === 'diff') {
      return {
        mimeType: 'text/x-diff',
        text: task.contract.diffSnapshot || ''
      };
    }
    if (kind === 'context-pack') {
      return {
        mimeType: 'text/markdown',
        text: task.contract.contextPack || ''
      };
    }
    if (kind === 'contract') {
      return {
        mimeType: 'application/json',
        text: JSON.stringify(
          {
            taskId: task.taskId,
            workspaceRoot: task.workspaceRoot,
            worktreePath: task.contract.worktreePath,
            capability: task.capability,
            blindMode: task.blindMode,
            round: task.round,
            goal: task.goal,
            testCommand: task.testCommand,
            allowedFiles: task.contract.allowedFiles,
            approvedEquations: task.contract.approvedEquations,
            verdict: task.contract.verdict,
            summary: task.contract.summary,
            findings: task.contract.findings,
            testReceipt: task.contract.testReceipt,
            ...(task.blindMode ? {} : { authorNotes: task.contract.authorNotes || '' })
          },
          null,
          2
        )
      };
    }
    return null;
  }

  /**
   * Returns a compact board snapshot for CLI `--status`, `bridge_status`, and the MCP App UI.
   */
  getBoardSnapshot(options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    this.requeueExpiredClaims(nowMs);
    this.db.prepare('DELETE FROM worktree_locks WHERE expires_at_ms <= ?').run(nowMs);

    const workspaces = this.listWorkspaces();
    let filterWorkspaceId = null;
    if (options.workspaceRoot) {
      const fence = assertWorkspaceAllowed(options.workspaceRoot, workspaces, {
        execGitFn: this.execGitFn
      });
      filterWorkspaceId = fence.matchedWorkspace.workspaceId;
    }

    const activePeers = this.listActivePeers(nowMs);
    const activeLocks = (
      filterWorkspaceId
        ? this.db
            .prepare(
              `SELECT l.*, w.canonical_root FROM worktree_locks l
               JOIN workspaces w ON w.workspace_id = l.workspace_id
               WHERE l.workspace_id = ?
               ORDER BY l.acquired_at_ms DESC`
            )
            .all(filterWorkspaceId)
        : this.db
            .prepare(
              `SELECT l.*, w.canonical_root FROM worktree_locks l
               JOIN workspaces w ON w.workspace_id = l.workspace_id
               ORDER BY l.acquired_at_ms DESC`
            )
            .all()
    ).map((row) => ({
      lockKey: row.lock_key,
      workspaceId: row.workspace_id,
      workspaceRoot: row.canonical_root,
      worktreePath: row.worktree_path,
      ownerPeer: row.owner_peer,
      taskId: row.task_id || null,
      acquiredAtMs: row.acquired_at_ms,
      expiresAtMs: row.expires_at_ms
    }));

    const countsRow = filterWorkspaceId
      ? this.db
          .prepare(
            `SELECT
               SUM(CASE WHEN status = 'QUEUED' THEN 1 ELSE 0 END) AS queued,
               SUM(CASE WHEN status = 'IN_PROGRESS' THEN 1 ELSE 0 END) AS in_progress,
               SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
               SUM(CASE WHEN status = 'ESCALATED_CONFLICT' THEN 1 ELSE 0 END) AS escalated
             FROM tasks WHERE workspace_id = ?`
          )
          .get(filterWorkspaceId)
      : this.db
          .prepare(
            `SELECT
               SUM(CASE WHEN status = 'QUEUED' THEN 1 ELSE 0 END) AS queued,
               SUM(CASE WHEN status = 'IN_PROGRESS' THEN 1 ELSE 0 END) AS in_progress,
               SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
               SUM(CASE WHEN status = 'ESCALATED_CONFLICT' THEN 1 ELSE 0 END) AS escalated
             FROM tasks`
          )
          .get();

    const recentTasks = (
      filterWorkspaceId
        ? this.db
            .prepare(
              `SELECT t.task_id, t.capability, t.author_peer, t.target_peer, t.status,
                      t.blind_mode, t.round, t.goal, t.updated_at_ms,
                      c.worktree_path, c.verdict, c.summary, w.canonical_root
               FROM tasks t
               JOIN contracts c ON c.task_id = t.task_id
               JOIN workspaces w ON w.workspace_id = t.workspace_id
               WHERE t.workspace_id = ?
               ORDER BY t.updated_at_ms DESC
               LIMIT 20`
            )
            .all(filterWorkspaceId)
        : this.db
            .prepare(
              `SELECT t.task_id, t.capability, t.author_peer, t.target_peer, t.status,
                      t.blind_mode, t.round, t.goal, t.updated_at_ms,
                      c.worktree_path, c.verdict, c.summary, w.canonical_root
               FROM tasks t
               JOIN contracts c ON c.task_id = t.task_id
               JOIN workspaces w ON w.workspace_id = t.workspace_id
               ORDER BY t.updated_at_ms DESC
               LIMIT 20`
            )
            .all()
    ).map((row) => ({
      taskId: row.task_id,
      workspaceRoot: row.canonical_root,
      worktreePath: row.worktree_path || null,
      capability: row.capability,
      authorPeer: row.author_peer,
      targetPeer: row.target_peer,
      status: row.status,
      blindMode: row.blind_mode === 1,
      round: row.round,
      verdict: row.verdict || null,
      summary: row.summary || '',
      goal: row.goal,
      updatedAtMs: row.updated_at_ms
    }));

    return {
      sessionActive: this.isCollaborationSessionActive(),
      workspaces,
      activePeers,
      activeLocks,
      counts: {
        queued: Number(countsRow?.queued || 0),
        inProgress: Number(countsRow?.in_progress || 0),
        completed: Number(countsRow?.completed || 0),
        escalated: Number(countsRow?.escalated || 0)
      },
      recentTasks
    };
  }

  /**
   * Persists an Antigravity Language Server wakeup outcome into the task timeline.
   */
  recordWakeupEvent({
    taskId,
    senderPeer = 'bridge-daemon',
    wakeupStatus,
    reason = null,
    conversationId = null,
    nowMs = Date.now()
  }) {
    if (!taskId) return null;
    const exists = this.db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId);
    if (!exists) return null;
    const dispatched = wakeupStatus === 'DISPATCHED_TO_LS';
    const kind = dispatched ? 'WAKEUP_DISPATCHED' : 'WAKEUP_FAILED';
    const payload = dispatched
      ? { conversationId: conversationId || null }
      : { reason: reason || wakeupStatus || 'wakeup_unavailable' };
    const msgId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO messages (msg_id, task_id, sender_peer, kind, payload_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(msgId, taskId, String(senderPeer || 'bridge-daemon'), kind, JSON.stringify(payload), nowMs);
    return { eventId: msgId, taskId, kind, createdAtMs: nowMs };
  }

  /**
   * Returns a sanitized chronological timeline combining task messages and system/lock audit events.
   */
  listTimelineEvents(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 60, 1), 200);
    const sinceMs = Math.max(0, Number(options.sinceMs) || 0);
    let filterWorkspaceId = null;
    if (options.workspaceRoot) {
      const fence = assertWorkspaceAllowed(options.workspaceRoot, this.listWorkspaces(), {
        execGitFn: this.execGitFn
      });
      filterWorkspaceId = fence.matchedWorkspace.workspaceId;
    }

    const msgRows = filterWorkspaceId
      ? this.db
          .prepare(
            `SELECT m.msg_id AS event_id, m.task_id, m.sender_peer, m.kind, m.payload_json, m.created_at_ms,
                    t.capability, t.author_peer, t.target_peer, t.blind_mode, w.canonical_root
             FROM messages m
             JOIN tasks t ON t.task_id = m.task_id
             JOIN workspaces w ON w.workspace_id = t.workspace_id
             WHERE t.workspace_id = ? AND m.created_at_ms > ?
             ORDER BY m.created_at_ms DESC
             LIMIT ?`
          )
          .all(filterWorkspaceId, sinceMs, limit)
      : this.db
          .prepare(
            `SELECT m.msg_id AS event_id, m.task_id, m.sender_peer, m.kind, m.payload_json, m.created_at_ms,
                    t.capability, t.author_peer, t.target_peer, t.blind_mode, w.canonical_root
             FROM messages m
             JOIN tasks t ON t.task_id = m.task_id
             JOIN workspaces w ON w.workspace_id = t.workspace_id
             WHERE m.created_at_ms > ?
             ORDER BY m.created_at_ms DESC
             LIMIT ?`
          )
          .all(sinceMs, limit);

    const auditRows = filterWorkspaceId
      ? this.db
          .prepare(
            `SELECT a.event_id, a.task_id, a.sender_peer, a.kind, a.payload_json, a.created_at_ms,
                    w.canonical_root
             FROM audit_events a
             LEFT JOIN workspaces w ON w.workspace_id = a.workspace_id
             WHERE (a.workspace_id IS NULL OR a.workspace_id = ?) AND a.created_at_ms > ?
             ORDER BY a.created_at_ms DESC
             LIMIT ?`
          )
          .all(filterWorkspaceId, sinceMs, limit)
      : this.db
          .prepare(
            `SELECT a.event_id, a.task_id, a.sender_peer, a.kind, a.payload_json, a.created_at_ms,
                    w.canonical_root
             FROM audit_events a
             LEFT JOIN workspaces w ON w.workspace_id = a.workspace_id
             WHERE a.created_at_ms > ?
             ORDER BY a.created_at_ms DESC
             LIMIT ?`
          )
          .all(sinceMs, limit);

    const normalized = [];
    for (const row of msgRows) {
      const parsed = parseJsonColumn(row.payload_json, {});
      normalized.push({
        eventId: row.event_id,
        taskId: row.task_id,
        workspaceRoot: row.canonical_root || null,
        senderPeer: truncateText(row.sender_peer, 64),
        authorPeer: row.author_peer,
        targetPeer: row.target_peer,
        capability: row.capability,
        kind: row.kind,
        uiKind: EVENT_UI_KIND_MAP[row.kind] || row.kind,
        payload: sanitizeEventPayload(row.kind, parsed),
        createdAtMs: row.created_at_ms
      });
    }
    for (const row of auditRows) {
      const parsed = parseJsonColumn(row.payload_json, {});
      normalized.push({
        eventId: row.event_id,
        taskId: row.task_id || null,
        workspaceRoot: row.canonical_root || null,
        senderPeer: truncateText(row.sender_peer, 64),
        authorPeer: null,
        targetPeer: null,
        capability: null,
        kind: row.kind,
        uiKind: EVENT_UI_KIND_MAP[row.kind] || row.kind,
        payload: sanitizeEventPayload(row.kind, parsed),
        createdAtMs: row.created_at_ms
      });
    }

    normalized.sort((a, b) => b.createdAtMs - a.createdAtMs || String(b.eventId).localeCompare(String(a.eventId)));
    return normalized.slice(0, limit);
  }

  /**
   * Projects tasks into a chronological chat thread view (zero duplicate table).
   */
  listChatThread(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 40, 1), 100);
    let filterWorkspaceId = null;
    if (options.workspaceRoot) {
      const fence = assertWorkspaceAllowed(options.workspaceRoot, this.listWorkspaces(), {
        execGitFn: this.execGitFn
      });
      filterWorkspaceId = fence.matchedWorkspace.workspaceId;
    }

    const rows = filterWorkspaceId
      ? this.db
          .prepare(
            `SELECT t.task_id, t.origin, t.capability, t.author_peer, t.target_peer, t.status,
                    t.goal, t.created_at_ms, t.updated_at_ms,
                    c.verdict, c.summary, c.findings_json, w.canonical_root
             FROM tasks t
             JOIN contracts c ON c.task_id = t.task_id
             JOIN workspaces w ON w.workspace_id = t.workspace_id
             WHERE t.workspace_id = ?
             ORDER BY t.created_at_ms DESC
             LIMIT ?`
          )
          .all(filterWorkspaceId, limit)
      : this.db
          .prepare(
            `SELECT t.task_id, t.origin, t.capability, t.author_peer, t.target_peer, t.status,
                    t.goal, t.created_at_ms, t.updated_at_ms,
                    c.verdict, c.summary, c.findings_json, w.canonical_root
             FROM tasks t
             JOIN contracts c ON c.task_id = t.task_id
             JOIN workspaces w ON w.workspace_id = t.workspace_id
             ORDER BY t.created_at_ms DESC
             LIMIT ?`
          )
          .all(limit);

    return rows.reverse().map((row) => {
      const findings = parseJsonColumn(row.findings_json, []);
      return {
        taskId: row.task_id,
        origin: row.origin || 'peer',
        workspaceRoot: row.canonical_root,
        capability: row.capability,
        authorPeer: row.author_peer,
        targetPeer: row.target_peer,
        status: row.status,
        goal: truncateText(row.goal, 4000),
        verdict: row.verdict || null,
        summary: truncateText(row.summary || '', 4000),
        findingsCount: Array.isArray(findings) ? findings.length : 0,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms
      };
    });
  }

  recordChatPromptAudit({ taskId, workspaceId, senderPeer = 'human-web', capability = '', targetPeer = 'antigravity', nowMs = Date.now() }) {
    this.db
      .prepare(
        `INSERT INTO audit_events (event_id, task_id, workspace_id, sender_peer, kind, payload_json, created_at_ms)
         VALUES (?, ?, ?, ?, 'CHAT_PROMPT_SENT', ?, ?)`
      )
      .run(
        randomUUID(),
        taskId || null,
        workspaceId || null,
        String(senderPeer || 'human-web'),
        JSON.stringify({ capability, targetPeer }),
        nowMs
      );
  }

  /**
   * Returns a read-only dashboard snapshot combining board state, chat thread, and sanitized timeline events.
   */
  getDashboardFeed(options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const snapshot = this.getBoardSnapshot({
      workspaceRoot: options.workspaceRoot || null,
      nowMs
    });
    const events = this.listTimelineEvents({
      workspaceRoot: options.workspaceRoot || null,
      limit: options.limitEvents ?? 60,
      sinceMs: options.sinceMs ?? 0
    });
    const chatThread = this.listChatThread({
      workspaceRoot: options.workspaceRoot || null,
      limit: options.limitChat ?? 40
    });
    return {
      ...snapshot,
      webChatEnabled: this.isWebChatEnabled(),
      activeWebTasksCount: this.countActiveWebTasks(),
      chatThread,
      events,
      generatedAtMs: nowMs
    };
  }

  /**
   * Returns a sanitized on-demand task detail payload for the web dashboard, respecting `blindMode`.
   */
  getTaskDetailForDashboard(taskId) {
    const task = this.getTask(taskId);
    if (!task) return null;
    return {
      taskId: task.taskId,
      workspaceRoot: task.workspaceRoot,
      worktreePath: task.contract.worktreePath,
      capability: task.capability,
      authorPeer: task.authorPeer,
      targetPeer: task.targetPeer,
      reviewerPeer: task.reviewerPeer,
      status: task.status,
      blindMode: task.blindMode,
      round: task.round,
      attempts: task.attempts,
      maxAttempts: task.maxAttempts,
      goal: task.goal,
      testCommand: task.testCommand,
      allowedFiles: task.contract.allowedFiles,
      approvedEquations: task.contract.approvedEquations,
      verdict: task.contract.verdict,
      summary: task.contract.summary,
      findings: task.contract.findings,
      testReceipt: task.contract.testReceipt,
      diffPreview: truncateText(task.contract.diffSnapshot || '', 12000),
      ...(task.blindMode ? {} : { authorNotes: truncateText(task.contract.authorNotes || '', 2000) }),
      createdAtMs: task.createdAtMs,
      updatedAtMs: task.updatedAtMs
    };
  }

  close() {
    this.db.close();
  }
}
