/**
 * Headless MCP JSON-RPC 2.0 Protocol Handler for Claude Bridge
 * Exposes coordination tools, task resources, collaboration prompts, and the Antigravity MCP App UI.
 */

export const APP_RESOURCE_URI = 'ui://claude-bridge/board.html';
export const BOARD_SNAPSHOT_URI = 'bridge://board/snapshot';

const MUTATING_TOOLS = new Set([
  'bridge_dispatch_task',
  'bridge_submit_result',
  'bridge_lock_worktree',
  'bridge_renew_claim',
  'app_set_session_state'
]);
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 512;

function assertNoSpoofedPeerArg(suppliedValue, expectedValue, fieldName) {
  if (suppliedValue === undefined || suppliedValue === null) return;
  const trimmed = String(suppliedValue).trim();
  if (!trimmed || trimmed === expectedValue) return;
  const err = new Error(`Cannot override session-authenticated ${fieldName} ('${expectedValue}').`);
  err.code = 'PEER_IDENTITY_SPOOF_FORBIDDEN';
  throw err;
}

const DEFAULT_FALLBACK_HTML =
  '<!DOCTYPE html><html lang="it"><body><main id="board-primary-canvas" data-primary-canvas>Claude Bridge UI unavailable.</main></body></html>';

function buildJsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function buildJsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function buildToolResponse(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}

/**
 * Creates a protocol handler bound to a `BridgeStore` and in-memory `EventEmitter`.
 * @param {{
 *   store: import('./bridge-store.mjs').BridgeStore,
 *   eventBus: import('node:events').EventEmitter,
 *   wakeAntigravityFn?: (task: any) => Promise<{ wakeupStatus: string, conversationId?: string | null, reason?: string }>,
 *   loadUiHtmlFn?: () => string,
 *   getDaemonStatusFn?: () => Record<string, unknown>,
 *   defaultPeerKind?: 'antigravity' | 'claude-desktop'
 * }} deps
 */
export function createBridgeMcpHandler(deps) {
  const {
    store,
    eventBus,
    wakeAntigravityFn = null,
    wakeClaudeFn = null,
    loadUiHtmlFn = () => DEFAULT_FALLBACK_HTML,
    getDaemonStatusFn = () => ({}),
    getDashboardShareFn = null,
    defaultPeerKind = 'antigravity'
  } = deps;

  const idempotencyCache = new Map();

  function pruneIdempotencyCache(nowMs) {
    for (const [k, entry] of idempotencyCache) {
      if (nowMs - entry.createdAtMs > IDEMPOTENCY_TTL_MS) {
        idempotencyCache.delete(k);
      }
    }
    while (idempotencyCache.size >= IDEMPOTENCY_MAX_ENTRIES) {
      const oldestKey = idempotencyCache.keys().next().value;
      if (!oldestKey) break;
      idempotencyCache.delete(oldestKey);
    }
  }

  const toolDefinitions = [
    {
      name: 'open_bridge_board',
      title: 'Claude Bridge',
      description:
        'Open the interactive Claude Bridge side-pane board showing allowlisted workspaces, active peer leases, queued blind reviews, and worktree locks.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceRoot: { type: 'string', description: 'Optional allowlisted workspace filter.' }
        }
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ['model', 'app']
        },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Claude Bridge' }]
        }
      }
    },
    {
      name: 'bridge_status',
      title: 'Bridge Status',
      description:
        'Inspect allowlisted repositories, active peer leases, worktree locks, and pending cross-system task counts.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceRoot: { type: 'string', description: 'Optional workspace root context.' }
        }
      },
      _meta: {
        ui: {
          visibility: ['model', 'app']
        }
      }
    },
    {
      name: 'bridge_dispatch_task',
      title: 'Dispatch Cross-System Task',
      description:
        'Enqueue a task or blind review in SQLite for Antigravity or Claude Desktop inside an allowlisted workspace, optionally waking Antigravity or waiting for completion.',
      inputSchema: {
        type: 'object',
        required: ['workspaceRoot', 'goal'],
        properties: {
          workspaceRoot: { type: 'string' },
          goal: { type: 'string' },
          capability: {
            type: 'string',
            enum: [
              'repo_scan_1m',
              'browser_ui_probe',
              'multi_agent_arbitration',
              'algebraic_math_audit',
              'surgical_worktree_code',
              'blind_diff_review',
              'plan_stress_test'
            ]
          },
          target: { type: 'string', enum: ['auto', 'opposite', 'antigravity', 'claude-desktop'] },
          blindMode: { type: 'boolean' },
          round: { type: 'integer', minimum: 1, maximum: 2 },
          correlationDepth: { type: 'integer', minimum: 1, maximum: 2 },
          parentTaskId: { type: 'string' },
          worktreePath: { type: 'string' },
          allowedFiles: { type: 'array', items: { type: 'string' } },
          approvedEquations: { type: 'array', items: { type: 'string' } },
          testCommand: { type: 'string' },
          diffSnapshot: { type: 'string' },
          contextPack: { type: 'string' },
          authorNotes: { type: 'string' },
          wait: { type: 'boolean' },
          waitSeconds: { type: 'integer', minimum: 1, maximum: 45 }
        }
      }
    },
    {
      name: 'bridge_claim_task',
      title: 'Claim Queued Task',
      description:
        'Atomically claim the oldest queued task for this authenticated peer session, using bounded long-polling (0..45s) while collaboration is active.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceRoot: { type: 'string' },
          waitSeconds: { type: 'integer', minimum: 0, maximum: 45 }
        }
      }
    },
    {
      name: 'bridge_renew_claim',
      title: 'Renew Claim Lease',
      description:
        'Extend the expiration lease of an IN_PROGRESS task actively claimed by this authenticated peer session.',
      inputSchema: {
        type: 'object',
        required: ['taskId'],
        properties: {
          taskId: { type: 'string' },
          ttlSeconds: { type: 'integer', minimum: 10, maximum: 3600 }
        }
      }
    },
    {
      name: 'bridge_submit_result',
      title: 'Submit Task Result',
      description:
        'Submit a structured verdict (APPROVATO, RICHIEDE_FIX, CONFLITTO_SOGLIE, COMPLETATO) and findings for a claimed task.',
      inputSchema: {
        type: 'object',
        required: ['taskId', 'verdict'],
        properties: {
          taskId: { type: 'string' },
          verdict: {
            type: 'string',
            enum: ['APPROVATO', 'RICHIEDE_FIX', 'CONFLITTO_SOGLIE', 'COMPLETATO']
          },
          summary: { type: 'string' },
          findings: { type: 'array', items: { type: 'object' } },
          diffSnapshot: { type: 'string' },
          testReceipt: { type: 'string' }
        }
      }
    },
    {
      name: 'bridge_lock_worktree',
      title: 'Manage Single-Writer Worktree Lock',
      description:
        'Acquire, renew, or release an exclusive Single-Writer lock on a worktree inside an allowlisted repository.',
      inputSchema: {
        type: 'object',
        required: ['workspaceRoot'],
        properties: {
          action: { type: 'string', enum: ['acquire', 'renew', 'release'] },
          workspaceRoot: { type: 'string' },
          worktreePath: { type: 'string' },
          taskId: { type: 'string' },
          ttlSeconds: { type: 'integer', minimum: 10, maximum: 86400 }
        }
      },
      _meta: {
        ui: {
          visibility: ['model', 'app']
        }
      }
    },
    {
      name: 'app_set_session_state',
      title: 'Toggle Collaboration Session State',
      description: 'App-only tool for toggling collaboration session status or releasing an active lock from the UI.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionActive: { type: 'boolean' },
          releaseWorktreePath: { type: 'string' },
          releaseWorkspaceRoot: { type: 'string' },
          releaseOwnerPeer: { type: 'string' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    }
  ];

  const promptDefinitions = [
    {
      name: 'bridge-worker',
      description: 'Attiva un ciclo controllato lato Claude Desktop per prelevare incarichi da Antigravity.',
      arguments: [{ name: 'workspaceRoot', description: 'Percorso opzionale del repository autorizzato.', required: false }]
    },
    {
      name: 'bridge-inbox',
      description: 'Scarica ed esegue gli incarichi pendenti in coda senza restare in ascolto continuo.',
      arguments: [{ name: 'workspaceRoot', description: 'Percorso opzionale del repository autorizzato.', required: false }]
    },
    {
      name: 'bridge-ask-agy',
      description: 'Invia da Claude Desktop una richiesta mirata ad Antigravity attendendone il risultato.',
      arguments: [
        { name: 'workspaceRoot', description: 'Repository autorizzato target.', required: true },
        { name: 'capability', description: 'Capacità richiesta (es. browser_ui_probe o repo_scan_1m).', required: true },
        { name: 'goal', description: 'Descrizione precisa dell incarico.', required: true }
      ]
    }
  ];

  async function waitForTaskCompletion(taskId, waitMs) {
    const existing = store.getTask(taskId);
    if (existing && (existing.status === 'COMPLETED' || existing.status === 'ESCALATED_CONFLICT')) {
      return existing;
    }

    return new Promise((resolveWait) => {
      const eventName = `task:completed:${taskId}`;
      let timer = null;

      const onDone = () => {
        cleanup();
        resolveWait(store.getTask(taskId));
      };

      const onTimeout = () => {
        cleanup();
        resolveWait(store.getTask(taskId));
      };

      const cleanup = () => {
        eventBus.off(eventName, onDone);
        if (timer) clearTimeout(timer);
      };

      eventBus.on(eventName, onDone);
      const recheck = store.getTask(taskId);
      if (recheck && (recheck.status === 'COMPLETED' || recheck.status === 'ESCALATED_CONFLICT')) {
        cleanup();
        resolveWait(recheck);
        return;
      }
      timer = setTimeout(onTimeout, waitMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  async function waitForQueuedTask({ peerKind, peerId, workspaceRoot, waitMs }) {
    const expiredCheck = store.requeueExpiredClaims();
    if (expiredCheck.requeuedCount > 0 || expiredCheck.abandonedCount > 0) {
      eventBus.emit('board:updated');
    }
    if (!store.isCollaborationSessionActive()) {
      return { status: 'SESSION_COMPLETE', task: null };
    }
    const immediate = store.claimNextTask({ peerKind, peerId, workspaceRoot });
    if (immediate) {
      eventBus.emit('board:updated');
      return { status: 'TASK_CLAIMED', task: immediate };
    }
    if (waitMs <= 0) {
      return { status: 'IDLE_HEARTBEAT', task: null };
    }

    return new Promise((resolveWait) => {
      let timer = null;

      const tryClaim = () => {
        if (!store.isCollaborationSessionActive()) {
          cleanup();
          resolveWait({ status: 'SESSION_COMPLETE', task: null });
          return;
        }
        const claimed = store.claimNextTask({ peerKind, peerId, workspaceRoot });
        if (claimed) {
          cleanup();
          eventBus.emit('board:updated');
          resolveWait({ status: 'TASK_CLAIMED', task: claimed });
        }
      };

      const onTimeout = () => {
        cleanup();
        resolveWait({
          status: store.isCollaborationSessionActive() ? 'IDLE_HEARTBEAT' : 'SESSION_COMPLETE',
          task: null
        });
      };

      const cleanup = () => {
        eventBus.off('task:queued', tryClaim);
        eventBus.off('session:changed', tryClaim);
        if (timer) clearTimeout(timer);
      };

      eventBus.on('task:queued', tryClaim);
      eventBus.on('session:changed', tryClaim);
      tryClaim();
      if (timer === null) {
        timer = setTimeout(onTimeout, waitMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    });
  }

  async function executeToolCall(name, args = {}, sessionCtx = {}) {
    const activePeerKind = sessionCtx.peerKind || defaultPeerKind;
    const activePeerId = sessionCtx.peerId || `${activePeerKind}-client`;

    if (name === 'open_bridge_board' || name === 'bridge_status') {
      const snapshot = {
        ...store.getBoardSnapshot({ workspaceRoot: args.workspaceRoot || null }),
        daemon: getDaemonStatusFn(),
        ...(name === 'open_bridge_board' && activePeerKind === 'antigravity' && typeof getDashboardShareFn === 'function'
          ? { dashboardShare: getDashboardShareFn() }
          : {})
      };
      return buildToolResponse(snapshot);
    }

    if (name === 'bridge_dispatch_task') {
      assertNoSpoofedPeerArg(args.authorPeer, activePeerKind, 'authorPeer');
      const task = store.enqueueTask({
        workspaceRoot: args.workspaceRoot,
        goal: args.goal,
        capability: args.capability || 'blind_diff_review',
        authorPeer: activePeerKind,
        target: args.target || 'auto',
        blindMode: args.blindMode,
        round: args.round ?? 1,
        correlationDepth: args.correlationDepth ?? 1,
        parentTaskId: args.parentTaskId || null,
        worktreePath: args.worktreePath || null,
        allowedFiles: args.allowedFiles || [],
        approvedEquations: args.approvedEquations || [],
        testCommand: args.testCommand || '',
        diffSnapshot: args.diffSnapshot || '',
        contextPack: args.contextPack || '',
        authorNotes: args.authorNotes || ''
      });

      eventBus.emit('task:queued', { taskId: task.taskId, targetPeer: task.targetPeer });
      eventBus.emit('board:updated');

      let wakeup = { wakeupStatus: 'QUEUED' };
      const waitMs = args.wait === true ? clampInt(args.waitSeconds, 1, 45, 45) * 1000 : 0;
      const waitPromise = waitMs > 0 ? waitForTaskCompletion(task.taskId, waitMs) : null;

      if (task.targetPeer === 'antigravity' && typeof wakeAntigravityFn === 'function') {
        wakeup = await wakeAntigravityFn(task);
        if (typeof store.recordWakeupEvent === 'function') {
          store.recordWakeupEvent({
            taskId: task.taskId,
            senderPeer: 'bridge-daemon',
            wakeupStatus: wakeup.wakeupStatus,
            reason: wakeup.reason || null,
            conversationId: wakeup.conversationId || null
          });
          eventBus.emit('board:updated');
        }
      } else if (task.targetPeer === 'claude-desktop' && typeof wakeClaudeFn === 'function') {
        wakeup = await wakeClaudeFn(task);
      }

      const wakeWarning =
        task.targetPeer === 'antigravity' && wakeup.wakeupStatus !== 'DISPATCHED_TO_LS'
          ? `Risveglio automatico di Antigravity non disponibile (${wakeup.reason || wakeup.wakeupStatus}). L'incarico ${task.taskId} è salvato in coda su SQLite e va prelevato manualmente in Antigravity.`
          : null;
      const nextStepHint =
        task.targetPeer === 'claude-desktop' && wakeup.wakeupStatus !== 'DISPATCHED_TO_CLAUDE_CLI'
          ? 'Controlla gli incarichi in coda su claude-bridge'
          : null;

      if (waitPromise) {
        const finalTask = await waitPromise;
        return buildToolResponse({
          task: finalTask,
          wakeupStatus: wakeup.wakeupStatus,
          ...(wakeup.conversationId ? { conversationId: wakeup.conversationId } : {}),
          ...(wakeWarning ? { warning: wakeWarning } : {}),
          ...(nextStepHint ? { nextStepHint } : {})
        });
      }

      return buildToolResponse({
        task,
        wakeupStatus: wakeup.wakeupStatus,
        ...(wakeup.conversationId ? { conversationId: wakeup.conversationId } : {}),
        ...(wakeWarning ? { warning: wakeWarning } : {}),
        ...(nextStepHint ? { nextStepHint } : {})
      });
    }

    if (name === 'bridge_claim_task') {
      assertNoSpoofedPeerArg(args.peerKind, activePeerKind, 'peerKind');
      assertNoSpoofedPeerArg(args.peerId, activePeerId, 'peerId');
      const waitMs = clampInt(args.waitSeconds, 0, 45, 45) * 1000;
      const result = await waitForQueuedTask({
        peerKind: activePeerKind,
        peerId: activePeerId,
        workspaceRoot: args.workspaceRoot || null,
        waitMs
      });
      return buildToolResponse(result);
    }

    if (name === 'bridge_renew_claim') {
      const renewed = store.renewClaimLease({
        taskId: args.taskId,
        peerKind: activePeerKind,
        peerId: activePeerId,
        ttlMs: clampInt(args.ttlSeconds, 10, 3600, 300) * 1000
      });
      eventBus.emit('board:updated');
      return buildToolResponse({ task: renewed });
    }

    if (name === 'bridge_submit_result') {
      assertNoSpoofedPeerArg(args.peerId, activePeerId, 'peerId');
      const updated = store.submitTaskResult({
        taskId: args.taskId,
        peerKind: activePeerKind,
        peerId: activePeerId,
        verdict: args.verdict,
        summary: args.summary || '',
        findings: Array.isArray(args.findings) ? args.findings : [],
        diffSnapshot: typeof args.diffSnapshot === 'string' ? args.diffSnapshot : null,
        testReceipt: args.testReceipt || ''
      });
      eventBus.emit(`task:completed:${updated.taskId}`, updated);
      eventBus.emit('board:updated');
      return buildToolResponse({ task: updated });
    }

    if (name === 'bridge_lock_worktree') {
      assertNoSpoofedPeerArg(args.ownerPeer, activePeerKind, 'ownerPeer');
      const lock = store.manageWorktreeLock({
        action: args.action || 'acquire',
        workspaceRoot: args.workspaceRoot,
        worktreePath: args.worktreePath || args.workspaceRoot,
        ownerPeer: activePeerKind,
        taskId: args.taskId || null,
        ttlSeconds: args.ttlSeconds ?? 900
      });
      eventBus.emit('board:updated');
      return buildToolResponse({ lock });
    }

    if (name === 'app_set_session_state') {
      if (typeof args.sessionActive === 'boolean') {
        store.setCollaborationSessionActive(args.sessionActive);
        eventBus.emit('session:changed', { sessionActive: args.sessionActive });
      }
      if (args.releaseWorkspaceRoot) {
        assertNoSpoofedPeerArg(args.releaseOwnerPeer, activePeerKind, 'releaseOwnerPeer');
        store.manageWorktreeLock({
          action: 'release',
          workspaceRoot: args.releaseWorkspaceRoot,
          worktreePath: args.releaseWorktreePath || args.releaseWorkspaceRoot,
          ownerPeer: activePeerKind
        });
      }
      eventBus.emit('board:updated');
      const snapshot = {
        ...store.getBoardSnapshot(),
        daemon: getDaemonStatusFn()
      };
      return buildToolResponse(snapshot);
    }

    throw Object.assign(new Error(`Unknown tool '${name}'.`), { jsonRpcCode: -32601 });
  }

  function buildPromptMessages(name, args = {}) {
    const wsFilter = args.workspaceRoot ? ` sul workspace "${args.workspaceRoot}"` : '';
    if (name === 'bridge-worker') {
      return {
        description: 'Ciclo worker long-polling per collaborare in tempo reale con Antigravity.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Attiva la modalità worker collaborativo di Claude Bridge${wsFilter}. ` +
                'Chiama bridge_claim_task(waitSeconds: 45). Quando ricevi TASK_CLAIMED, leggi la risorsa bridge://tasks/<taskId>/contract e bridge://tasks/<taskId>/diff (o context-pack), esegui il lavoro richiesto sul worktree indicato senza uscire dal perimetro autorizzato e invia il verdetto strutturato con bridge_submit_result. ' +
                'Fermati subito se status è SESSION_COMPLETE oppure dopo 2 risposte consecutive IDLE_HEARTBEAT.'
            }
          }
        ]
      };
    }
    if (name === 'bridge-inbox') {
      return {
        description: 'Controllo singolo degli incarichi in coda da Antigravity.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Controlla gli incarichi pendenti in Claude Bridge${wsFilter} chiamando bridge_claim_task(waitSeconds: 0). ` +
                'Se ricevi un incarico, leggi bridge://tasks/<taskId>/contract, svolgilo e consegna esito e verdetto tramite bridge_submit_result; altrimenti riporta lo stato corrente tramite bridge_status e fermati.'
            }
          }
        ]
      };
    }
    if (name === 'bridge-ask-agy') {
      return {
        description: 'Delega mirata verso Antigravity con attesa del risultato.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Invia ad Antigravity un incarico tramite bridge_dispatch_task con workspaceRoot="${args.workspaceRoot || ''}", capability="${args.capability || 'browser_ui_probe'}", target="antigravity", goal="${args.goal || ''}", wait=true, waitSeconds=45, quindi riporta il verdetto ricevuto.`
            }
          }
        ]
      };
    }
    throw Object.assign(new Error(`Unknown prompt '${name}'.`), { jsonRpcCode: -32602 });
  }

  /**
   * Handles a single MCP JSON-RPC 2.0 request or notification.
   * @param {Record<string, any>} rpcMsg
   * @param {{ peerKind?: 'antigravity' | 'claude-desktop', peerId?: string }} [sessionCtx]
   * @returns {Promise<{ response: Record<string, any> | null }>}
   */
  async function handleRequest(rpcMsg, sessionCtx = {}) {
    if (!rpcMsg || rpcMsg.jsonrpc !== '2.0' || typeof rpcMsg.method !== 'string') {
      return {
        response: buildJsonRpcError(rpcMsg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.')
      };
    }

    const peerKind = sessionCtx.peerKind || defaultPeerKind;
    const peerId = sessionCtx.peerId || `${peerKind}-client`;
    store.upsertPeerLease({
      peerId,
      hostKind: peerKind,
      capabilities: peerKind === 'antigravity'
        ? ['repo_scan_1m', 'browser_ui_probe', 'multi_agent_arbitration', 'algebraic_math_audit']
        : ['surgical_worktree_code', 'blind_diff_review', 'plan_stress_test']
    });
    store.renewClaimLease({ peerKind, peerId });

    const isNotification = rpcMsg.id === undefined || rpcMsg.id === null;
    const method = rpcMsg.method;
    const params = rpcMsg.params && typeof rpcMsg.params === 'object' ? rpcMsg.params : {};

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return { response: null };
    }

    try {
      if (method === 'initialize') {
        const reqVer = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
        return {
          response: buildJsonRpcResult(rpcMsg.id, {
            protocolVersion: reqVer === '2024-11-05' ? '2024-11-05' : '2025-03-26',
            capabilities: {
              tools: { listChanged: true },
              resources: { subscribe: true, listChanged: true },
              prompts: { listChanged: false }
            },
            serverInfo: {
              name: 'claude-bridge-broker',
              version: '1.0.0'
            }
          })
        };
      }

      if (method === 'ping') {
        return { response: buildJsonRpcResult(rpcMsg.id, {}) };
      }

      if (method === 'tools/list') {
        return { response: buildJsonRpcResult(rpcMsg.id, { tools: toolDefinitions }) };
      }

      if (method === 'tools/call') {
        const toolName = String(params.name || '').trim();
        const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        try {
          let result;
          if (!isNotification && MUTATING_TOOLS.has(toolName)) {
            const nowMs = Date.now();
            pruneIdempotencyCache(nowMs);
            const idemKey = `${peerId}::${toolName}::${String(rpcMsg.id)}`;
            if (idempotencyCache.has(idemKey)) {
              result = await idempotencyCache.get(idemKey).promise;
            } else {
              const execPromise = executeToolCall(toolName, toolArgs, { peerKind, peerId }).catch((err) => {
                idempotencyCache.delete(idemKey);
                throw err;
              });
              idempotencyCache.set(idemKey, { createdAtMs: nowMs, promise: execPromise });
              result = await execPromise;
            }
          } else {
            result = await executeToolCall(toolName, toolArgs, { peerKind, peerId });
          }
          return { response: isNotification ? null : buildJsonRpcResult(rpcMsg.id, result) };
        } catch (toolErr) {
          if (toolErr?.jsonRpcCode === -32601) {
            return {
              response: isNotification ? null : buildJsonRpcError(rpcMsg.id, -32601, toolErr.message)
            };
          }
          const errResult = buildToolResponse(
            { error: toolErr?.message || 'Tool execution failed.', code: toolErr?.code || 'TOOL_ERROR' },
            true
          );
          return { response: isNotification ? null : buildJsonRpcResult(rpcMsg.id, errResult) };
        }
      }

      if (method === 'resources/list') {
        return {
          response: buildJsonRpcResult(rpcMsg.id, {
            resources: [
              {
                uri: APP_RESOURCE_URI,
                name: 'Claude Bridge Board',
                description: 'Pannello interattivo laterale per monitorare incarichi, revisioni cieche e lock worktree.',
                mimeType: 'text/html;profile=mcp-app',
                _meta: {
                  ui: {
                    prefersBorder: false
                  }
                }
              },
              {
                uri: BOARD_SNAPSHOT_URI,
                name: 'Claude Bridge Snapshot',
                description: 'Stato JSON in tempo reale di workspace, peer, incarichi e lock.',
                mimeType: 'application/json'
              }
            ]
          })
        };
      }

      if (method === 'resources/templates/list') {
        return {
          response: buildJsonRpcResult(rpcMsg.id, {
            resourceTemplates: [
              {
                uriTemplate: 'bridge://tasks/{taskId}/contract',
                name: 'Task Contract',
                mimeType: 'application/json'
              },
              {
                uriTemplate: 'bridge://tasks/{taskId}/diff',
                name: 'Task Clean Diff',
                mimeType: 'text/x-diff'
              },
              {
                uriTemplate: 'bridge://tasks/{taskId}/context-pack',
                name: 'Task Context Pack',
                mimeType: 'text/markdown'
              }
            ]
          })
        };
      }

      if (method === 'resources/read') {
        const uri = String(params.uri || '').trim();
        if (uri === APP_RESOURCE_URI) {
          return {
            response: buildJsonRpcResult(rpcMsg.id, {
              contents: [
                {
                  uri: APP_RESOURCE_URI,
                  mimeType: 'text/html;profile=mcp-app',
                  text: loadUiHtmlFn(),
                  _meta: {
                    ui: {
                      prefersBorder: false
                    }
                  }
                }
              ]
            })
          };
        }
        if (uri === BOARD_SNAPSHOT_URI) {
          const snapshot = { ...store.getBoardSnapshot(), daemon: getDaemonStatusFn() };
          return {
            response: buildJsonRpcResult(rpcMsg.id, {
              contents: [
                {
                  uri: BOARD_SNAPSHOT_URI,
                  mimeType: 'application/json',
                  text: JSON.stringify(snapshot, null, 2)
                }
              ]
            })
          };
        }
        const taskMatch = uri.match(/^bridge:\/\/tasks\/([^/]+)\/(contract|diff|context-pack)$/);
        if (taskMatch) {
          const resData = store.readTaskResource(taskMatch[1], taskMatch[2]);
          if (!resData) {
            return { response: buildJsonRpcError(rpcMsg.id, -32002, `Resource not found: ${uri}`) };
          }
          return {
            response: buildJsonRpcResult(rpcMsg.id, {
              contents: [{ uri, mimeType: resData.mimeType, text: resData.text }]
            })
          };
        }
        return { response: buildJsonRpcError(rpcMsg.id, -32002, `Unknown resource URI: ${uri}`) };
      }

      if (method === 'resources/subscribe' || method === 'resources/unsubscribe') {
        return { response: buildJsonRpcResult(rpcMsg.id, {}) };
      }

      if (method === 'prompts/list') {
        return { response: buildJsonRpcResult(rpcMsg.id, { prompts: promptDefinitions }) };
      }

      if (method === 'prompts/get') {
        const promptName = String(params.name || '').trim();
        const promptArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        return { response: buildJsonRpcResult(rpcMsg.id, buildPromptMessages(promptName, promptArgs)) };
      }

      return { response: isNotification ? null : buildJsonRpcError(rpcMsg.id, -32601, `Method not found: ${method}`) };
    } catch (err) {
      if (isNotification) return { response: null };
      const code = typeof err?.jsonRpcCode === 'number' ? err.jsonRpcCode : -32603;
      return { response: buildJsonRpcError(rpcMsg.id, code, err?.message || 'Internal error.') };
    }
  }

  return {
    handleRequest,
    toolDefinitions,
    promptDefinitions
  };
}
