/**
 * Night Shift Autonomous Orchestration Headless Core
 * Manages lot DAG validation, Pre-Flight gating, 3-gate quality enforcement
 * (tests + diff-triage + Blind Diff Critic), 2-round rollback circuit breaker,
 * transitive dependency cascading, and Italian Morning Report synthesis.
 *
 * Pure Node.js ESM with zero DOM/browser/storage side effects.
 */

export const DEFAULT_MAX_FIX_ROUNDS = 2;
export const MIN_FIX_ROUNDS = 1;
export const MAX_FIX_ROUNDS = 3;
export const DEFAULT_MAX_MINUTES = 180;
export const PROTECTED_BRANCHES = new Set(['main', 'master', 'HEAD']);
export const COMMIT_SHA_REGEX = /^[0-9a-f]{7,40}$/i;

export const LOT_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  READY_TO_COMMIT: 'READY_TO_COMMIT',
  COMPLETED: 'COMPLETED',
  ROLLED_BACK: 'ROLLED_BACK',
  SKIPPED_DEPENDENCY: 'SKIPPED_DEPENDENCY'
});

/**
 * Produces a deterministic kebab-case slug capped at 40 characters.
 * @param {unknown} text
 * @returns {string}
 */
export function slugifyTitle(text) {
  if (typeof text !== 'string') return 'session';
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return normalized || 'session';
}

function clampInteger(raw, min, max, fallback) {
  if (raw === null || raw === undefined || typeof raw === 'boolean' || raw === '') {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function formatUtcDate(nowMs) {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(safeMs).toISOString().slice(0, 10);
}

function formatIsoTimestamp(nowMs) {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(safeMs).toISOString();
}

function isProtectedBranch(branchName) {
  if (typeof branchName !== 'string') return false;
  const trimmed = branchName.trim();
  if (!trimmed) return false;
  return (
    PROTECTED_BRANCHES.has(trimmed) ||
    PROTECTED_BRANCHES.has(trimmed.toLowerCase()) ||
    trimmed.toUpperCase() === 'HEAD'
  );
}

function validateCommitSha(rawSha) {
  const sha = typeof rawSha === 'string' ? rawSha.trim() : '';
  if (!COMMIT_SHA_REGEX.test(sha)) {
    throw new Error(`Invalid commit SHA '${rawSha}' (expected 7..40 hex characters)`);
  }
  return sha;
}

function sanitizeInlineCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '/')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

/**
 * Validates that lots have unique non-empty ids/titles, valid dependency refs,
 * and zero dependency cycles (DFS 3-color cycle detection).
 * @param {unknown} lots
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateLotDag(lots) {
  const errors = [];
  if (!Array.isArray(lots) || lots.length === 0) {
    return { valid: false, errors: ['lots must be a non-empty array'] };
  }

  const byId = new Map();
  for (let i = 0; i < lots.length; i++) {
    const lot = lots[i];
    if (!lot || typeof lot !== 'object') {
      errors.push(`lots[${i}] must be an object`);
      continue;
    }
    const id = typeof lot.id === 'string' ? lot.id.trim() : '';
    const title = typeof lot.title === 'string' ? lot.title.trim() : '';
    if (!id) {
      errors.push(`lots[${i}] is missing a non-empty id`);
    } else if (byId.has(id)) {
      errors.push(`Duplicate lot id '${id}'`);
    } else {
      byId.set(id, lot);
    }
    if (!title) {
      errors.push(`Lot '${id || i}' is missing a non-empty title`);
    }
    if (lot.dependsOn !== undefined && !Array.isArray(lot.dependsOn)) {
      errors.push(`Lot '${id || i}' dependsOn must be an array`);
    }
  }

  for (const [id, lot] of byId.entries()) {
    const deps = Array.isArray(lot.dependsOn) ? lot.dependsOn : [];
    for (const dep of deps) {
      if (typeof dep !== 'string' || !dep.trim()) {
        errors.push(`Lot '${id}' contains an invalid dependency reference`);
        continue;
      }
      if (dep === id) {
        errors.push(`Lot '${id}' cannot depend on itself`);
      } else if (!byId.has(dep)) {
        errors.push(`Lot '${id}' references unknown dependency '${dep}'`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map();
  for (const id of byId.keys()) color.set(id, 0);

  function dfs(nodeId, trail) {
    color.set(nodeId, 1);
    const deps = Array.isArray(byId.get(nodeId).dependsOn) ? byId.get(nodeId).dependsOn : [];
    for (const depId of deps) {
      const stateColor = color.get(depId);
      if (stateColor === 1) {
        const cycleStart = trail.indexOf(depId);
        const cyclePath = [...trail.slice(Math.max(0, cycleStart)), depId].join(' -> ');
        errors.push(`Dependency cycle detected: ${cyclePath}`);
        return true;
      }
      if (stateColor === 0 && dfs(depId, [...trail, depId])) {
        return true;
      }
    }
    color.set(nodeId, 2);
    return false;
  }

  for (const id of byId.keys()) {
    if (color.get(id) === 0 && dfs(id, [id])) {
      break;
    }
  }

  return { valid: errors.length === 0, errors };
}

function normalizeLots(rawLots) {
  return rawLots.map((lot) => ({
    id: lot.id.trim(),
    title: lot.title.trim(),
    description: typeof lot.description === 'string' ? lot.description.trim() : '',
    scopeFiles: Array.isArray(lot.scopeFiles)
      ? lot.scopeFiles.map((s) => String(s).trim()).filter(Boolean)
      : [],
    dependsOn: Array.isArray(lot.dependsOn)
      ? [...new Set(lot.dependsOn.map((d) => String(d).trim()).filter(Boolean))]
      : [],
    verifyCommands: Array.isArray(lot.verifyCommands)
      ? lot.verifyCommands.map((c) => String(c).trim()).filter(Boolean)
      : [],
    rejectionCriteria: Array.isArray(lot.rejectionCriteria)
      ? lot.rejectionCriteria.map((r) => String(r).trim()).filter(Boolean)
      : [],
    status: LOT_STATUSES.PENDING,
    fixRoundsUsed: 0,
    commitSha: null,
    rollbackBaseSha: null,
    gateHistory: [],
    rollbackReason: null,
    failedGates: [],
    notes: []
  }));
}

/**
 * Initializes a new Night Shift session state after validating branch isolation and lot DAG.
 * @param {object} config
 * @param {number} [nowMs]
 */
export function createNightShiftSession(config, nowMs = Date.now()) {
  if (!config || typeof config !== 'object') {
    throw new Error('Night Shift configuration object is required');
  }
  const goal = typeof config.goal === 'string' ? config.goal.trim() : '';
  if (!goal) {
    throw new Error('Night Shift goal must be a non-empty string');
  }

  const dagCheck = validateLotDag(config.lots);
  if (!dagCheck.valid) {
    throw new Error(`Invalid lot DAG: ${dagCheck.errors.join('; ')}`);
  }

  const dateTag = formatUtcDate(nowMs);
  const slug = slugifyTitle(goal);
  const defaultBranch = `night/${dateTag}-${slug}`;
  const branchName =
    typeof config.branchName === 'string' && config.branchName.trim()
      ? config.branchName.trim()
      : defaultBranch;

  if (isProtectedBranch(branchName)) {
    throw new Error(`Protected branch '${branchName}' is forbidden for Night Shift execution`);
  }

  const baseBranch =
    typeof config.baseBranch === 'string' && config.baseBranch.trim()
      ? config.baseBranch.trim()
      : 'main';

  const preflightMode = config.preflightMode === 'skipped' ? 'skipped' : 'required';
  const preflightApproved = preflightMode === 'skipped';
  const nowIso = formatIsoTimestamp(nowMs);

  return {
    version: 1,
    goal,
    slug,
    branchName,
    baseBranch,
    worktreePath:
      typeof config.worktreePath === 'string' && config.worktreePath.trim()
        ? config.worktreePath.trim()
        : null,
    preflightMode,
    preflightApproved,
    unattended: preflightApproved,
    maxFixRoundsPerLot: clampInteger(
      config.maxFixRoundsPerLot,
      MIN_FIX_ROUNDS,
      MAX_FIX_ROUNDS,
      DEFAULT_MAX_FIX_ROUNDS
    ),
    maxTotalMinutes: clampInteger(config.maxTotalMinutes, 15, 720, DEFAULT_MAX_MINUTES),
    verifyCommands: Array.isArray(config.verifyCommands)
      ? config.verifyCommands.map((c) => String(c).trim()).filter(Boolean)
      : [],
    rejectionCriteria: Array.isArray(config.rejectionCriteria)
      ? config.rejectionCriteria.map((r) => String(r).trim()).filter(Boolean)
      : [],
    lots: normalizeLots(config.lots),
    deferredRisks: [],
    mediatorDecisions: [],
    createdAt: nowIso,
    startedAt: preflightApproved ? nowIso : null,
    updatedAt: nowIso
  };
}

/**
 * Approves Pre-Flight and switches the session into 100% unattended execution mode.
 * @param {object} state
 * @param {object} [options]
 * @param {number} [nowMs]
 */
export function approvePreflight(state, options = {}, nowMs = Date.now()) {
  const nextState = cloneState(state);
  if (Array.isArray(options.lots)) {
    const dagCheck = validateLotDag(options.lots);
    if (!dagCheck.valid) {
      throw new Error(`Invalid override lots DAG: ${dagCheck.errors.join('; ')}`);
    }
    nextState.lots = normalizeLots(options.lots);
  }
  if (Array.isArray(options.verifyCommands)) {
    nextState.verifyCommands = options.verifyCommands.map((c) => String(c).trim()).filter(Boolean);
  }
  if (Array.isArray(options.rejectionCriteria)) {
    nextState.rejectionCriteria = options.rejectionCriteria
      .map((r) => String(r).trim())
      .filter(Boolean);
  }

  const nowIso = formatIsoTimestamp(nowMs);
  nextState.preflightApproved = true;
  nextState.unattended = true;
  if (!nextState.startedAt) {
    nextState.startedAt = nowIso;
  }
  nextState.updatedAt = nowIso;

  return {
    state: nextState,
    next: selectNextRunnableLot(nextState, nowMs)
  };
}

/**
 * Selects the next runnable lot honoring Pre-Flight approval, wall-clock cap, and DAG dependencies.
 * @param {object} state
 * @param {number} [nowMs]
 */
export function selectNextRunnableLot(state, nowMs = Date.now()) {
  if (!state.preflightApproved) {
    return { action: 'AWAIT_PREFLIGHT', lot: null, done: false, exitReason: null };
  }

  if (state.startedAt) {
    const startMs = Date.parse(state.startedAt);
    const elapsedMinutes = Number.isFinite(startMs) ? (nowMs - startMs) / 60000 : 0;
    if (elapsedMinutes >= state.maxTotalMinutes) {
      return {
        action: 'STOP_TIME_BUDGET',
        lot: null,
        done: true,
        exitReason: 'TIME_BUDGET_EXCEEDED',
        elapsedMinutes: Math.round(elapsedMinutes)
      };
    }
  }

  const statusById = new Map(state.lots.map((l) => [l.id, l.status]));

  const activeLot = state.lots.find(
    (l) => l.status === LOT_STATUSES.IN_PROGRESS || l.status === LOT_STATUSES.READY_TO_COMMIT
  );
  if (activeLot) {
    return { action: 'RUN_LOT', lot: activeLot, done: false, exitReason: null };
  }

  const runnable = state.lots.find(
    (l) =>
      l.status === LOT_STATUSES.PENDING &&
      l.dependsOn.every((depId) => statusById.get(depId) === LOT_STATUSES.COMPLETED)
  );
  if (runnable) {
    return { action: 'RUN_LOT', lot: runnable, done: false, exitReason: null };
  }

  const allCompleted = state.lots.every((l) => l.status === LOT_STATUSES.COMPLETED);
  if (allCompleted) {
    return { action: 'DONE', lot: null, done: true, exitReason: 'ALL_COMPLETED' };
  }

  const hasRollbackOrSkipped = state.lots.some(
    (l) => l.status === LOT_STATUSES.ROLLED_BACK || l.status === LOT_STATUSES.SKIPPED_DEPENDENCY
  );
  const hasPending = state.lots.some((l) => l.status === LOT_STATUSES.PENDING);

  return {
    action: 'DONE',
    lot: null,
    done: true,
    exitReason:
      hasRollbackOrSkipped && !hasPending ? 'COMPLETED_WITH_ROLLBACKS' : 'BLOCKED_DEPENDENCIES'
  };
}

/**
 * Evaluates all 3 required quality gates for a lot attempt and returns the next state transition.
 * @param {object} state
 * @param {string} lotId
 * @param {object} attempt
 * @param {number} [nowMs]
 */
export function recordGateAttempt(state, lotId, attempt, nowMs = Date.now()) {
  const nextState = cloneState(state);
  if (!nextState.preflightApproved) {
    throw new Error('Cannot record gate attempt before Pre-Flight approval');
  }

  const lot = nextState.lots.find((l) => l.id === lotId);
  if (!lot) {
    throw new Error(`Unknown lot '${lotId}'`);
  }
  if (
    lot.status === LOT_STATUSES.COMPLETED ||
    lot.status === LOT_STATUSES.ROLLED_BACK ||
    lot.status === LOT_STATUSES.SKIPPED_DEPENDENCY
  ) {
    throw new Error(`Cannot record gate attempt for terminal lot '${lotId}' (${lot.status})`);
  }

  const statusById = new Map(nextState.lots.map((l) => [l.id, l.status]));
  const unmetDeps = lot.dependsOn.filter((depId) => statusById.get(depId) !== LOT_STATUSES.COMPLETED);
  if (unmetDeps.length > 0) {
    throw new Error(`Lot '${lotId}' has unsatisfied dependencies: ${unmetDeps.join(', ')}`);
  }

  const testsPassed = attempt?.testsPassed === true;
  const testTamperCount = Math.max(0, Number(attempt?.testTamperCount ?? 0) || 0);
  const fauxTestCount = Math.max(0, Number(attempt?.fauxTestCount ?? 0) || 0);
  const diffTriagePassed =
    attempt?.diffTriagePassed === true && testTamperCount === 0 && fauxTestCount === 0;
  const blindCriticVerdict = String(attempt?.blindCriticVerdict || '').trim().toUpperCase();
  const criticPassed = blindCriticVerdict === 'APPROVATO';

  const failedGates = [];
  if (!testsPassed) failedGates.push('tests');
  if (!diffTriagePassed) {
    failedGates.push(testTamperCount > 0 || fauxTestCount > 0 ? 'test-integrity' : 'diff-triage');
  }
  if (!criticPassed) failedGates.push('blind-critic');

  const rawCommitSha =
    attempt?.commitSha !== undefined && attempt?.commitSha !== null
      ? String(attempt.commitSha).trim()
      : '';
  const validatedSha = failedGates.length === 0 && rawCommitSha ? validateCommitSha(rawCommitSha) : '';

  const nowIso = formatIsoTimestamp(nowMs);
  lot.status = LOT_STATUSES.IN_PROGRESS;
  lot.gateHistory.push({
    timestamp: nowIso,
    testsPassed,
    diffTriagePassed,
    testTamperCount,
    fauxTestCount,
    blindCriticVerdict: blindCriticVerdict || 'UNKNOWN',
    failedGates: [...failedGates],
    note: typeof attempt?.note === 'string' ? attempt.note.trim() : ''
  });
  if (typeof attempt?.note === 'string' && attempt.note.trim()) {
    lot.notes.push(attempt.note.trim());
  }
  nextState.updatedAt = nowIso;

  if (failedGates.length === 0) {
    if (validatedSha) {
      lot.status = LOT_STATUSES.COMPLETED;
      lot.commitSha = validatedSha;
      lot.failedGates = [];
      return {
        state: nextState,
        decision: 'COMPLETED',
        lotId,
        commitSha: validatedSha,
        failedGates: []
      };
    }
    lot.status = LOT_STATUSES.READY_TO_COMMIT;
    lot.failedGates = [];
    return {
      state: nextState,
      decision: 'READY_TO_COMMIT',
      lotId,
      failedGates: []
    };
  }

  lot.fixRoundsUsed += 1;
  lot.failedGates = [...failedGates];

  if (lot.fixRoundsUsed < nextState.maxFixRoundsPerLot) {
    return {
      state: nextState,
      decision: 'RETRY_FIX',
      lotId,
      fixRoundsUsed: lot.fixRoundsUsed,
      remainingRounds: nextState.maxFixRoundsPerLot - lot.fixRoundsUsed,
      failedGates
    };
  }

  return {
    state: nextState,
    decision: 'ROLLBACK_AND_CONTINUE',
    lotId,
    fixRoundsUsed: lot.fixRoundsUsed,
    remainingRounds: 0,
    failedGates
  };
}

/**
 * Transitions a READY_TO_COMMIT lot to COMPLETED once its local Git commit SHA is produced,
 * avoiding duplicate gateHistory entries.
 * @param {object} state
 * @param {string} lotId
 * @param {string} commitSha
 * @param {number} [nowMs]
 */
export function commitApprovedLot(state, lotId, commitSha, nowMs = Date.now()) {
  const nextState = cloneState(state);
  const lot = nextState.lots.find((l) => l.id === lotId);
  if (!lot) {
    throw new Error(`Unknown lot '${lotId}'`);
  }
  if (lot.status !== LOT_STATUSES.READY_TO_COMMIT) {
    throw new Error(
      `Lot '${lotId}' must be in READY_TO_COMMIT state before committing (current: ${lot.status})`
    );
  }
  const sha = validateCommitSha(commitSha);
  const nowIso = formatIsoTimestamp(nowMs);
  lot.status = LOT_STATUSES.COMPLETED;
  lot.commitSha = sha;
  lot.failedGates = [];
  nextState.updatedAt = nowIso;

  return {
    state: nextState,
    decision: 'COMPLETED',
    lotId,
    commitSha: sha
  };
}

/**
 * Marks a lot as rolled back and transitively cascades SKIPPED_DEPENDENCY to dependent lots.
 * @param {object} state
 * @param {string} lotId
 * @param {{ reason?: string, failedGates?: string[], baseCommitSha?: string | null }} [info]
 * @param {number} [nowMs]
 */
export function markLotRolledBack(state, lotId, info = {}, nowMs = Date.now()) {
  const nextState = cloneState(state);
  const target = nextState.lots.find((l) => l.id === lotId);
  if (!target) {
    throw new Error(`Unknown lot '${lotId}'`);
  }
  if (target.status === LOT_STATUSES.COMPLETED) {
    throw new Error(`Cannot roll back already completed lot '${lotId}'`);
  }

  const nowIso = formatIsoTimestamp(nowMs);
  target.status = LOT_STATUSES.ROLLED_BACK;
  target.commitSha = null;
  target.rollbackReason =
    typeof info.reason === 'string' && info.reason.trim()
      ? info.reason.trim()
      : 'Circuito chiuso esaurito dopo i cicli di correzione';
  if (Array.isArray(info.failedGates) && info.failedGates.length > 0) {
    target.failedGates = [...info.failedGates];
  }
  if (typeof info.baseCommitSha === 'string' && info.baseCommitSha.trim()) {
    target.rollbackBaseSha = info.baseCommitSha.trim();
  }

  const blockedSet = new Set([lotId]);
  const skippedIds = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const lot of nextState.lots) {
      const canCascade =
        lot.status === LOT_STATUSES.PENDING ||
        lot.status === LOT_STATUSES.IN_PROGRESS ||
        lot.status === LOT_STATUSES.READY_TO_COMMIT;
      if (canCascade && lot.dependsOn.some((depId) => blockedSet.has(depId))) {
        lot.status = LOT_STATUSES.SKIPPED_DEPENDENCY;
        lot.commitSha = null;
        lot.rollbackReason = `Dipendenza bloccata da lotto non completato (${lot.dependsOn
          .filter((d) => blockedSet.has(d))
          .join(', ')})`;
        blockedSet.add(lot.id);
        skippedIds.push(lot.id);
        changed = true;
      }
    }
  }

  nextState.updatedAt = nowIso;
  return { state: nextState, rolledBackLotId: lotId, skippedIds };
}

/**
 * Records a high-risk or irreversible decision deferred to morning human review.
 * @param {object} state
 * @param {{ lotId?: string | null, title: string, reason: string, impact?: string }} entry
 * @param {number} [nowMs]
 */
export function recordDeferredRisk(state, entry, nowMs = Date.now()) {
  const nextState = cloneState(state);
  const title = typeof entry?.title === 'string' ? entry.title.trim() : '';
  const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : '';
  if (!title || !reason) {
    throw new Error('Deferred risk requires non-empty title and reason');
  }
  const nowIso = formatIsoTimestamp(nowMs);
  nextState.deferredRisks.push({
    lotId: typeof entry?.lotId === 'string' && entry.lotId.trim() ? entry.lotId.trim() : null,
    title,
    reason,
    impact: typeof entry?.impact === 'string' ? entry.impact.trim() : '',
    recordedAt: nowIso
  });
  nextState.updatedAt = nowIso;
  return nextState;
}

/**
 * Records an autonomous architectural decision arbitrated by Skizzo Mediator.
 * @param {object} state
 * @param {{ lotId?: string | null, conflict: string, resolution: string, domains?: string[] }} entry
 * @param {number} [nowMs]
 */
export function recordMediatorDecision(state, entry, nowMs = Date.now()) {
  const nextState = cloneState(state);
  const conflict = typeof entry?.conflict === 'string' ? entry.conflict.trim() : '';
  const resolution = typeof entry?.resolution === 'string' ? entry.resolution.trim() : '';
  if (!conflict || !resolution) {
    throw new Error('Mediator decision requires non-empty conflict and resolution');
  }
  const nowIso = formatIsoTimestamp(nowMs);
  nextState.mediatorDecisions.push({
    lotId: typeof entry?.lotId === 'string' && entry.lotId.trim() ? entry.lotId.trim() : null,
    conflict,
    resolution,
    domains: Array.isArray(entry?.domains)
      ? entry.domains.map((d) => String(d).trim()).filter(Boolean)
      : [],
    recordedAt: nowIso
  });
  nextState.updatedAt = nowIso;
  return nextState;
}

function summarizeLotStatusIt(status) {
  switch (status) {
    case LOT_STATUSES.COMPLETED:
      return 'COMPLETATO';
    case LOT_STATUSES.READY_TO_COMMIT:
      return 'PRONTO PER COMMIT';
    case LOT_STATUSES.ROLLED_BACK:
      return 'ROLLBACK';
    case LOT_STATUSES.SKIPPED_DEPENDENCY:
      return 'SALTATO (DIPENDENZA)';
    case LOT_STATUSES.IN_PROGRESS:
      return 'IN CORSO';
    default:
      return 'IN ATTESA';
  }
}

function describeLotOutcomeNote(lot) {
  if (lot.rollbackReason) {
    return sanitizeInlineCell(lot.rollbackReason);
  }
  if (lot.notes.length > 0) {
    return sanitizeInlineCell(lot.notes[lot.notes.length - 1]);
  }
  if (lot.status === LOT_STATUSES.COMPLETED) {
    return 'Superati test, diff-triage e revisore cieco';
  }
  if (lot.status === LOT_STATUSES.READY_TO_COMMIT) {
    return 'Gate superati, in attesa di commit';
  }
  if (lot.status === LOT_STATUSES.IN_PROGRESS) {
    return 'Interrotto prima del completamento';
  }
  return 'Non avviato';
}

/**
 * Renders the Italian Morning Report (full markdown file + compact ~600px chat drill-down).
 * Strictly honors validateMarkdownHygiene (blank lines after </summary>, max 2 <details> levels).
 * @param {object} state
 * @param {number} [nowMs]
 */
export function renderMorningReport(state, nowMs = Date.now()) {
  const nextCheck = selectNextRunnableLot(state, nowMs);
  const completed = state.lots.filter((l) => l.status === LOT_STATUSES.COMPLETED);
  const rolledBack = state.lots.filter((l) => l.status === LOT_STATUSES.ROLLED_BACK);
  const skipped = state.lots.filter((l) => l.status === LOT_STATUSES.SKIPPED_DEPENDENCY);
  const pending = state.lots.filter(
    (l) =>
      l.status === LOT_STATUSES.PENDING ||
      l.status === LOT_STATUSES.IN_PROGRESS ||
      l.status === LOT_STATUSES.READY_TO_COMMIT
  );

  const stats = {
    totalLots: state.lots.length,
    completedCount: completed.length,
    rolledBackCount: rolledBack.length,
    skippedCount: skipped.length,
    pendingCount: pending.length,
    deferredRiskCount: state.deferredRisks.length,
    mediatorDecisionCount: state.mediatorDecisions.length,
    exitAction: nextCheck.action,
    exitReason: nextCheck.exitReason
  };

  let verdictTag = 'INCOMPLETO';
  if (!state.preflightApproved) {
    verdictTag = 'IN ATTESA PRE-FLIGHT';
  } else if (completed.length === state.lots.length && state.lots.length > 0) {
    verdictTag = 'COMPLETATO';
  } else if (rolledBack.length > 0 && completed.length === 0) {
    verdictTag = 'BLOCCATO CON ROLLBACK';
  } else if (nextCheck.action === 'STOP_TIME_BUDGET') {
    verdictTag = 'INTERROTTO PER BUDGET TEMPO';
  } else if (rolledBack.length > 0 || skipped.length > 0) {
    verdictTag = 'PARZIALE CON SALVAGUARDIE';
  }

  const lotRows = state.lots.map((l) => {
    const statusLabel = summarizeLotStatusIt(l.status);
    const commitCell =
      l.status === LOT_STATUSES.COMPLETED && l.commitSha ? `\`${l.commitSha.slice(0, 8)}\`` : '—';
    const noteText = describeLotOutcomeNote(l);
    return `| \`${sanitizeInlineCell(l.id)}\` | ${sanitizeInlineCell(l.title)} | ${statusLabel} | ${l.fixRoundsUsed}/${state.maxFixRoundsPerLot} | ${commitCell} | ${noteText} |`;
  });

  const decisionLines =
    state.mediatorDecisions.length > 0
      ? state.mediatorDecisions.map(
          (d, idx) =>
            `${idx + 1}. **${d.lotId ? `[${d.lotId}] ` : ''}${sanitizeInlineCell(d.conflict)}** -> ${sanitizeInlineCell(d.resolution)}`
        )
      : ['- Nessun conflitto multi-dominio registrato dal mediatore.'];

  const riskLines =
    state.deferredRisks.length > 0
      ? state.deferredRisks.map(
          (r, idx) =>
            `${idx + 1}. **${r.lotId ? `[${r.lotId}] ` : ''}${sanitizeInlineCell(r.title)}**: ${sanitizeInlineCell(r.reason)}${r.impact ? ` (Impatto: ${sanitizeInlineCell(r.impact)})` : ''}`
        )
      : ['- Nessun rischio irreversibile rinviato al mattino.'];

  const worktreeNote = state.worktreePath
    ? `\`${state.worktreePath}\``
    : 'worktree dedicato sul branch indicato';
  const inspectCommands = [
    `git log --oneline ${state.baseBranch}..${state.branchName}`,
    `git diff ${state.baseBranch}..${state.branchName}`,
    `git merge --no-ff ${state.branchName}`,
    ...(state.worktreePath ? [`git worktree remove "${state.worktreePath}"`] : [])
  ].join('\n');

  const markdownReport = [
    `# Report Mattutino Night Shift — ${verdictTag}`,
    '',
    `- **Obiettivo**: ${sanitizeInlineCell(state.goal)}`,
    `- **Branch isolato**: \`${state.branchName}\` (base: \`${state.baseBranch}\`, worktree: ${worktreeNote})`,
    `- **Protezione repository**: \`${state.baseBranch}\` non modificato · \`0\` push remoti eseguiti`,
    `- **Esito lotti**: ${completed.length}/${state.lots.length} completati · ${rolledBack.length} rollback · ${skipped.length} saltati per dipendenza · ${pending.length} residui`,
    '',
    '## Riepilogo Lotti',
    '',
    '| Lotto | Titolo | Stato | Fix Usati | Commit | Esito / Motivo |',
    '| :--- | :--- | :--- | :---: | :---: | :--- |',
    ...lotRows,
    '',
    '## Decisioni Arbitrate dal Mediatore Skizzo',
    '',
    ...decisionLines,
    '',
    '## Rischi o Scelte Irreversibili Rinviate',
    '',
    ...riskLines,
    '',
    '## Comandi di Ispezione e Merge per il Mattino',
    '',
    '```bash',
    inspectCommands,
    '```',
    ''
  ].join('\n');

  const chatSummary = [
    '> [!IMPORTANT]',
    `> **NIGHT SHIFT (${verdictTag})**: ${completed.length}/${state.lots.length} lotti completati su \`${state.branchName}\` (${rolledBack.length} rollback, ${skipped.length} saltati, \`${state.baseBranch}\` intatto).`,
    '',
    `- **Stato branch e sicurezza**: tutti i commit atomici sono sul branch isolato \`${state.branchName}\`; nessun merge su \`${state.baseBranch}\` e nessun push remoto.`,
    `- **Decisioni e rischi**: ${state.mediatorDecisions.length} scelte arbitrate dal mediatore skizzo; ${state.deferredRisks.length} decisioni ad alto rischio rinviate al tuo controllo.`,
    `- **Prossimo passo**: ispeziona i commit e scegli se integrare il branch con i comandi nei dettagli.`,
    '',
    '<details>',
    '<summary><strong>Tabella Lotti, Decisioni Mediatore e Comandi Mattutini (Espandi)</strong></summary>',
    '',
    '| Lotto | Titolo | Stato | Fix | Commit | Nota |',
    '| :--- | :--- | :--- | :---: | :---: | :--- |',
    ...lotRows,
    '',
    '<details>',
    '<summary><strong>Decisioni Mediatore, Rischi Rinviati e Comandi Git</strong></summary>',
    '',
    '**Decisioni Mediatore**',
    ...decisionLines,
    '',
    '**Rischi Rinviati**',
    ...riskLines,
    '',
    '```bash',
    inspectCommands,
    '```',
    '',
    '</details>',
    '',
    '</details>'
  ].join('\n');

  return { markdownReport, chatSummary, stats };
}
