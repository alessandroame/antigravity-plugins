#!/usr/bin/env node

/**
 * Thin MCP `stdio` <-> Streamable HTTP Proxy for Antigravity and Claude Desktop GUI
 * Auto-spawns `bridge-daemon.mjs` if offline, dispatches JSON-RPC calls concurrently,
 * answers `ping` locally, retries only on connection failures, and reconnects SSE streams.
 */

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ensureBridgeToken,
  resolveBridgeStateDir,
  validateLoopbackLsAddress
} from './bridge-daemon.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = join(__dirname, 'bridge-daemon.mjs');
const SSE_BACKOFF_MS = [250, 500, 1000, 2000];

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

function parseProxyArgs(argv) {
  const opts = {
    peerKind: 'antigravity',
    stateDir: ''
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--peer' && argv[i + 1]) {
      const raw = argv[++i].trim();
      opts.peerKind = raw === 'claude-desktop' ? 'claude-desktop' : 'antigravity';
    } else if (argv[i] === '--state-dir' && argv[i + 1]) {
      opts.stateDir = resolve(argv[++i]);
    }
  }
  return opts;
}

/**
 * Distinguishes connection/socket errors (safe to respawn & retry) from timeouts/aborts (never retry).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableConnectError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {any} */ (err);
  const name = String(e.name || '');
  const message = String(e.message || '');
  if (name === 'TimeoutError' || name === 'AbortError' || /\b(?:timeout|timed out|aborted)\b/i.test(message)) {
    return false;
  }
  const code = String(e.code || e.cause?.code || '');
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ENOTFOUND' ||
    code === 'UND_ERR_SOCKET'
  ) {
    return true;
  }
  return /fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(message);
}

async function checkDaemonHealth(stateDir, token) {
  const infoPath = join(stateDir, 'daemon.json');
  if (!existsSync(infoPath)) return null;
  try {
    const info = JSON.parse(readFileSync(infoPath, 'utf-8'));
    if (!info?.healthUrl || !info?.endpoint) return null;
    const res = await fetch(info.healthUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return null;
    return info;
  } catch {
    return null;
  }
}

async function ensureDaemonRunning(stateDir, peerKind = 'antigravity') {
  mkdirSync(stateDir, { recursive: true });
  const token = ensureBridgeToken(stateDir, peerKind);
  const existing = await checkDaemonHealth(stateDir, token);
  if (existing) return { ...existing, token };

  const lockPath = join(stateDir, 'daemon.spawn.lock');
  let acquiredLock = false;
  try {
    if (existsSync(lockPath)) {
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 10000) {
          unlinkSync(lockPath);
        }
      } catch {
        // Ignore stale lock race
      }
    }
    try {
      const fd = openSync(lockPath, 'wx');
      closeSync(fd);
      acquiredLock = true;
    } catch {
      acquiredLock = false;
    }

    if (acquiredLock) {
      const again = await checkDaemonHealth(stateDir, token);
      if (again) return { ...again, token };
      const child = spawn(
        process.execPath,
        [DAEMON_SCRIPT, '--state-dir', stateDir],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        }
      );
      child.unref();
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const ready = await checkDaemonHealth(stateDir, token);
      if (ready) return { ...ready, token };
      await sleep(60);
    }
  } finally {
    if (acquiredLock) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  throw new Error('Claude Bridge daemon failed to become healthy within 5 seconds.');
}

async function pushAntigravityLeaseIfPresent(daemonInfo) {
  const validAddr = validateLoopbackLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS || '');
  const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!validAddr || !csrfToken) return;
  const adminUrl = daemonInfo.endpoint.replace(/\/mcp$/, '/admin/ls-lease');
  try {
    await fetch(adminUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemonInfo.token}`
      },
      body: JSON.stringify({
        lsAddress: validAddr,
        csrfToken,
        projectId: process.env.ANTIGRAVITY_PROJECT_ID || null
      }),
      signal: AbortSignal.timeout(1500)
    });
  } catch {
    // Non-blocking lease push
  }
}

async function startNotificationRelay(getDaemonInfo, refreshDaemonInfo, peerKind, abortSignal) {
  let attempt = 0;
  while (!abortSignal.aborted) {
    try {
      const daemonInfo = getDaemonInfo();
      const res = await fetch(daemonInfo.endpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${daemonInfo.token}`,
          Accept: 'text/event-stream',
          'X-Bridge-Peer': peerKind
        },
        signal: abortSignal
      });
      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }
      attempt = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!abortSignal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const payload = line.slice(6).trim();
            if (payload) {
              process.stdout.write(`${payload}\n`);
            }
          }
        }
      }
    } catch {
      if (abortSignal.aborted) break;
    }

    const delayMs = SSE_BACKOFF_MS[Math.min(attempt, SSE_BACKOFF_MS.length - 1)];
    attempt += 1;
    await sleep(delayMs);
    if (!abortSignal.aborted) {
      try {
        await refreshDaemonInfo();
      } catch {
        // Retry daemon reconnect on next iteration
      }
    }
  }
}

async function main() {
  const opts = parseProxyArgs(process.argv.slice(2));
  const stateDir = resolveBridgeStateDir(opts.stateDir);
  let daemonInfo = await ensureDaemonRunning(stateDir, opts.peerKind);
  if (opts.peerKind === 'antigravity') {
    await pushAntigravityLeaseIfPresent(daemonInfo);
  }

  let sessionId = '';
  let clientInitialized = false;
  let cachedInitParams = {};
  let initGate = Promise.resolve();
  let respawnPromise = null;
  const pendingRequests = new Set();

  const refreshDaemonInfo = async () => {
    if (!respawnPromise) {
      respawnPromise = ensureDaemonRunning(stateDir, opts.peerKind).finally(() => {
        respawnPromise = null;
      });
    }
    daemonInfo = await respawnPromise;
    return daemonInfo;
  };

  const sseAbort = new AbortController();
  const relayPromise = startNotificationRelay(
    () => daemonInfo,
    refreshDaemonInfo,
    opts.peerKind,
    sseAbort.signal
  );

  const isSessionLostResponse = (status, text) => {
    if (status !== 400) return false;
    try {
      const body = JSON.parse(text);
      return body?.error?.code === -32000 && /Mcp-Session-Id/i.test(String(body?.error?.message || ''));
    } catch {
      return false;
    }
  };

  const silentReinitialize = async () => {
    const res = await fetch(daemonInfo.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemonInfo.token}`,
        'X-Bridge-Peer': opts.peerKind
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'proxy-reinit',
        method: 'initialize',
        params: cachedInitParams
      }),
      signal: AbortSignal.timeout(5000)
    });
    const nextSid = res.headers.get('mcp-session-id');
    if (!res.ok || !nextSid) {
      throw new Error(`Bridge session re-initialization failed (HTTP ${res.status}).`);
    }
    sessionId = nextSid;
  };

  // Shared lock: concurrent requests that all lost the session trigger ONE re-initialize.
  let reinitPromise = null;
  const reinitializeShared = () => {
    if (!reinitPromise) {
      reinitPromise = silentReinitialize().finally(() => {
        reinitPromise = null;
      });
    }
    return reinitPromise;
  };

  const postJsonRpc = async (parsed, { isInit = false, retriedSession = false } = {}) => {
    const usedSessionId = sessionId;
    const res = await fetch(daemonInfo.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemonInfo.token}`,
        'X-Bridge-Peer': opts.peerKind,
        ...(usedSessionId && !isInit ? { 'Mcp-Session-Id': usedSessionId } : {})
      },
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(50000)
    });
    const nextSid = res.headers.get('mcp-session-id');
    if (nextSid) sessionId = nextSid;
    if (isInit && res.ok) {
      clientInitialized = true;
    }
    if (res.status === 202) return;
    const text = await res.text();

    // Daemon restarted behind a live proxy: HTTP 400 "Missing or invalid Mcp-Session-Id".
    // Re-initialize once (or reuse a re-init a concurrent request already did) and retry once.
    if (!isInit && !retriedSession && clientInitialized && isSessionLostResponse(res.status, text)) {
      if (sessionId === usedSessionId) {
        await reinitializeShared();
      }
      return postJsonRpc(parsed, { isInit, retriedSession: true });
    }

    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  };

  const forwardLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        })}\n`
      );
      return;
    }

    if (parsed && parsed.method === 'ping' && parsed.id !== undefined && parsed.id !== null) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: {} })}\n`);
      return;
    }

    const isInit = Boolean(parsed && parsed.method === 'initialize');
    if (isInit) {
      cachedInitParams = parsed.params && typeof parsed.params === 'object' ? parsed.params : {};
    } else {
      await initGate;
    }

    try {
      await postJsonRpc(parsed, { isInit });
    } catch (err) {
      if (!isRetryableConnectError(err)) {
        if (parsed && parsed.id !== undefined && parsed.id !== null) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32002, message: err?.message || 'Bridge request failed without retry.' }
            })}\n`
          );
        }
        return;
      }

      const alive = await checkDaemonHealth(stateDir, daemonInfo.token);
      if (alive) {
        if (parsed && parsed.id !== undefined && parsed.id !== null) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32002, message: err?.message || 'Bridge request failed.' }
            })}\n`
          );
        }
        return;
      }

      await refreshDaemonInfo();
      if (!isInit && clientInitialized) {
        try {
          await reinitializeShared();
        } catch {
          // postJsonRpc below retries the re-initialize once on a session-lost response
        }
      }
      await postJsonRpc(parsed, { isInit });
    }
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let previewMethod = '';
    try {
      previewMethod = JSON.parse(line)?.method || '';
    } catch {
      previewMethod = '';
    }
    const task = forwardLine(line).catch((err) => {
      console.error(`[mcp-stdio-proxy] Request relay error: ${err?.message || err}`);
    });
    if (previewMethod === 'initialize') {
      initGate = task;
    }
    pendingRequests.add(task);
    task.finally(() => pendingRequests.delete(task));
  });

  rl.on('close', async () => {
    await Promise.allSettled([...pendingRequests]);
    sseAbort.abort();
    await Promise.race([relayPromise, sleep(150)]);
    process.exit(0);
  });
}

const isDirectEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  main().catch((err) => {
    console.error(`[mcp-stdio-proxy] Fatal error: ${err?.message || err}`);
    process.exit(1);
  });
}
