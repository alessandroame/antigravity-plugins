/**
 * Capability Router & Cross-System Blind Audit Policy
 * Enforces Author != Auditor separation, recursion depth caps, and zero-bias payload sanitization.
 */

export const MAX_CORRELATION_DEPTH = 2;
export const MAX_REVIEW_ROUNDS = 2;
export const REVIEW_CAPABILITIES = new Set([
  'blind_diff_review',
  'plan_stress_test',
  'algebraic_math_audit'
]);

export class BridgeCircuitBreakerError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = 'CIRCUIT_BREAKER_TRIPPED') {
    super(message);
    this.name = 'BridgeCircuitBreakerError';
    this.code = code;
  }
}

export const CAPABILITY_MATRIX = Object.freeze({
  repo_scan_1m: {
    defaultTarget: 'antigravity',
    blindDefault: false,
    description: 'Large repository or multi-file log scan producing a compact Context Pack.'
  },
  browser_ui_probe: {
    defaultTarget: 'antigravity',
    blindDefault: false,
    description: 'Live browser verification, DOM/SVG geometry probe, and 4-Measure Receipt.'
  },
  multi_agent_arbitration: {
    defaultTarget: 'antigravity',
    blindDefault: false,
    description: 'Parallel subagent synthesis or multi-domain arbitration.'
  },
  algebraic_math_audit: {
    defaultTarget: 'antigravity',
    blindDefault: true,
    description: 'First-principles mathematical and anti-heuristic verification.'
  },
  surgical_worktree_code: {
    defaultTarget: 'claude-desktop',
    blindDefault: false,
    description: 'Focused algorithm, solver, parser, or module implementation inside a worktree.'
  },
  blind_diff_review: {
    defaultTarget: 'opposite',
    blindDefault: true,
    description: 'Independent cross-system review on a clean git diff without author history.'
  },
  plan_stress_test: {
    defaultTarget: 'opposite',
    blindDefault: true,
    description: 'Pre-code edge-case critique of an architectural plan or equation set.'
  }
});

const VALID_PEERS = new Set(['antigravity', 'claude-desktop']);

/**
 * Returns the opposite agent system for cross-family auditing.
 * @param {'antigravity' | 'claude-desktop'} peerKind
 * @returns {'antigravity' | 'claude-desktop'}
 */
export function oppositePeer(peerKind) {
  if (peerKind === 'antigravity') return 'claude-desktop';
  if (peerKind === 'claude-desktop') return 'antigravity';
  throw new BridgeCircuitBreakerError(`Unsupported peer kind: '${peerKind}'.`, 'INVALID_PEER_KIND');
}

/**
 * Resolves target peer and blind-review rules while enforcing loop and round caps.
 * @param {{
 *   capability?: string,
 *   authorPeer?: 'antigravity' | 'claude-desktop',
 *   target?: 'auto' | 'opposite' | 'antigravity' | 'claude-desktop',
 *   blindMode?: boolean,
 *   round?: number,
 *   correlationDepth?: number
 * }} [input]
 * @returns {{
 *   capability: string,
 *   authorPeer: 'antigravity' | 'claude-desktop',
 *   targetPeer: 'antigravity' | 'claude-desktop',
 *   reviewerPeer: 'antigravity' | 'claude-desktop',
 *   blindMode: boolean,
 *   round: number,
 *   correlationDepth: number
 * }}
 */
export function routeBridgeTask(input = {}) {
  const capability = String(input.capability || 'blind_diff_review').trim();
  const spec = CAPABILITY_MATRIX[capability];
  if (!spec) {
    throw new BridgeCircuitBreakerError(`Unknown capability '${capability}'.`, 'UNKNOWN_CAPABILITY');
  }

  const authorPeer = input.authorPeer || 'antigravity';
  if (!VALID_PEERS.has(authorPeer)) {
    throw new BridgeCircuitBreakerError(`Invalid authorPeer '${authorPeer}'.`, 'INVALID_PEER_KIND');
  }

  const correlationDepth = Number(input.correlationDepth ?? 1);
  if (!Number.isInteger(correlationDepth) || correlationDepth < 1 || correlationDepth > MAX_CORRELATION_DEPTH) {
    throw new BridgeCircuitBreakerError(
      `Correlation depth (${correlationDepth}) exceeds maximum allowed (${MAX_CORRELATION_DEPTH}).`,
      'MAX_CORRELATION_DEPTH_EXCEEDED'
    );
  }

  const round = Number(input.round ?? 1);
  if (!Number.isInteger(round) || round < 1 || round > MAX_REVIEW_ROUNDS) {
    throw new BridgeCircuitBreakerError(
      `Review round (${round}) exceeds maximum allowed (${MAX_REVIEW_ROUNDS}).`,
      'MAX_REVIEW_ROUNDS_EXCEEDED'
    );
  }

  const requestedTarget = String(input.target || 'auto').trim();
  let targetPeer;
  if (requestedTarget === 'auto' || requestedTarget === 'opposite') {
    targetPeer = spec.defaultTarget === 'opposite' ? oppositePeer(authorPeer) : spec.defaultTarget;
  } else if (VALID_PEERS.has(requestedTarget)) {
    targetPeer = requestedTarget;
  } else {
    throw new BridgeCircuitBreakerError(`Invalid target peer '${requestedTarget}'.`, 'INVALID_PEER_KIND');
  }

  const blindMode = typeof input.blindMode === 'boolean' ? input.blindMode : spec.blindDefault;
  if ((blindMode || capability === 'blind_diff_review') && targetPeer === authorPeer) {
    throw new BridgeCircuitBreakerError(
      'Self-review is forbidden: blind review must target the opposite agent system.',
      'SELF_REVIEW_FORBIDDEN'
    );
  }

  const isReviewCapability = REVIEW_CAPABILITIES.has(capability);

  return {
    capability,
    authorPeer,
    targetPeer,
    reviewerPeer: isReviewCapability ? targetPeer : oppositePeer(targetPeer),
    blindMode,
    round,
    correlationDepth
  };
}

/**
 * Strips author conversation history and intermediate attempt logs when `blindMode` is enabled.
 * @param {Record<string, unknown>} payload
 * @param {boolean} [blindMode]
 * @returns {{
 *   goal: string,
 *   approvedEquations: string[],
 *   allowedFiles: string[],
 *   testCommand: string,
 *   diffSnapshot: string,
 *   contextPack: string,
 *   worktreePath: string | null,
 *   authorNotes?: string
 * }}
 */
export function sanitizePayloadForBlindReview(payload = {}, blindMode = true) {
  const clean = {
    goal: typeof payload.goal === 'string' ? payload.goal.trim() : '',
    approvedEquations: Array.isArray(payload.approvedEquations)
      ? payload.approvedEquations.map((item) => String(item))
      : [],
    allowedFiles: Array.isArray(payload.allowedFiles)
      ? payload.allowedFiles.map((item) => String(item))
      : [],
    testCommand: typeof payload.testCommand === 'string' ? payload.testCommand.trim() : '',
    diffSnapshot: typeof payload.diffSnapshot === 'string' ? payload.diffSnapshot : '',
    contextPack: typeof payload.contextPack === 'string' ? payload.contextPack : '',
    worktreePath: typeof payload.worktreePath === 'string' && payload.worktreePath.trim()
      ? payload.worktreePath.trim()
      : null
  };

  if (!blindMode && typeof payload.authorNotes === 'string' && payload.authorNotes.trim()) {
    clean.authorNotes = payload.authorNotes.trim();
  }

  return clean;
}
