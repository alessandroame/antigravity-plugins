#!/usr/bin/env node

/**
 * Lightweight PreInvocation hook for claude-bridge.
 * Keeps ~/.gemini/antigravity/bridge/ls-lease.json synchronized when Antigravity restarts on a new port.
 * Exits in <5ms with zero network I/O when lsAddress + csrfToken are unchanged.
 */

import { syncLsLeaseFromEnvIfAvailable } from './claude-bridge.mjs';
import { resolveBridgeStateDir } from './bridge-daemon.mjs';

const safetyTimer = setTimeout(() => {
  process.stdout.write('{}\n');
  process.exit(0);
}, 1500);
safetyTimer.unref();

(async () => {
  try {
    const stateDir = resolveBridgeStateDir();
    await syncLsLeaseFromEnvIfAvailable(stateDir);
  } catch {
    // Never block or fail a PreInvocation turn
  } finally {
    process.stdout.write('{}\n');
  }
})();
