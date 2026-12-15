#!/usr/bin/env node

/**
 * Claude Bridge Operational CLI
 * Provides diagnostics (--doctor), multi-project workspace allowlist management,
 * Claude Desktop GUI config discovery/registration (MSIX & Win32), and daemon control.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BridgeStore } from '../core/bridge-store.mjs';
import {
  ensureBridgeToken,
  resolveBridgeStateDir,
  validateLoopbackLsAddress
} from './bridge-daemon.mjs';

let safetyTimer = setTimeout(() => {
  console.error('[FATAL TIMEOUT] claude-bridge.mjs exceeded 45s safety ceiling.');
  process.exit(1);
}, 45000);
safetyTimer.unref();

function ensureDashboardTokenLocal(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const tokenPath = join(stateDir, 'bridge.dashboard.token');
  if (existsSync(tokenPath)) {
    const raw = readFileSync(tokenPath, 'utf-8').trim();
    if (raw.length >= 32) return raw;
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // Windows NTFS ignores POSIX chmod
  }
  return token;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROXY_PATH = resolve(__dirname, 'mcp-stdio-proxy.mjs');

/**
 * Locates the newest embedded `claude.exe` inside a `Claude-Data` profile's `claude-code/` folder.
 * @param {string} claudeDataProfileDir
 * @returns {string | null}
 */
function findEmbeddedClaudeCodeExe(claudeDataProfileDir) {
  const ccRoot = join(claudeDataProfileDir, 'claude-code');
  if (!existsSync(ccRoot)) return null;
  const matches = [];
  try {
    for (const verEnt of readdirSync(ccRoot, { withFileTypes: true })) {
      if (!verEnt.isDirectory()) continue;
      const verDir = join(ccRoot, verEnt.name);
      for (const hashEnt of readdirSync(verDir, { withFileTypes: true })) {
        if (!hashEnt.isDirectory()) continue;
        const exePath = join(verDir, hashEnt.name, 'claude.exe');
        if (existsSync(exePath)) {
          try {
            matches.push({ exePath, mtimeMs: statSync(exePath).mtimeMs });
          } catch {
            matches.push({ exePath, mtimeMs: 0 });
          }
        }
      }
    }
  } catch {
    return null;
  }
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0]?.exePath || null;
}

/**
 * Detects Claude Desktop configuration paths across Windows Store MSIX (`Claude-Data` & legacy), Win32, macOS, and Linux.
 * @param {{ platform?: string, env?: Record<string, string | undefined>, homeDir?: string }} [options]
 */
export function detectClaudeDesktopConfigPaths(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.homeDir || homedir();
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');

    const claudeDataDir = join(localAppData, 'Claude-Data');
    if (existsSync(claudeDataDir)) {
      try {
        for (const ent of readdirSync(claudeDataDir, { withFileTypes: true })) {
          if (ent.isDirectory() && /^claude_/i.test(ent.name)) {
            const profileDir = join(claudeDataDir, ent.name);
            const cfgPath = join(profileDir, 'claude_desktop_config.json');
            candidates.push({
              kind: 'msix-claude-data',
              packageName: ent.name,
              configPath: cfgPath,
              profileDirExists: true,
              exists: existsSync(cfgPath),
              embeddedClaudeCodeExe: findEmbeddedClaudeCodeExe(profileDir)
            });
          }
        }
      } catch {
        // Ignore inaccessible Claude-Data directory
      }
    }

    const packagesDir = join(localAppData, 'Packages');
    if (existsSync(packagesDir)) {
      try {
        for (const ent of readdirSync(packagesDir, { withFileTypes: true })) {
          if (ent.isDirectory() && /^Claude_/i.test(ent.name)) {
            const claudeRoaming = join(packagesDir, ent.name, 'LocalCache', 'Roaming', 'Claude');
            const cfgPath = join(claudeRoaming, 'claude_desktop_config.json');
            let migratedAway = false;
            if (existsSync(claudeRoaming)) {
              try {
                migratedAway = readdirSync(claudeRoaming).some((name) => /^\.user-data-left/i.test(name));
              } catch {
                migratedAway = false;
              }
            }
            candidates.push({
              kind: 'msix',
              packageName: ent.name,
              configPath: cfgPath,
              profileDirExists: existsSync(claudeRoaming) && !migratedAway,
              exists: existsSync(cfgPath) && !migratedAway,
              embeddedClaudeCodeExe: null
            });
          }
        }
      } catch {
        // Ignore inaccessible Packages directory
      }
    }
    const win32Dir = join(appData, 'Claude');
    const win32Cfg = join(win32Dir, 'claude_desktop_config.json');
    candidates.push({
      kind: 'win32',
      packageName: null,
      configPath: win32Cfg,
      profileDirExists: existsSync(win32Dir),
      exists: existsSync(win32Cfg),
      embeddedClaudeCodeExe: null
    });
  } else if (platform === 'darwin') {
    const macDir = join(home, 'Library', 'Application Support', 'Claude');
    const macCfg = join(macDir, 'claude_desktop_config.json');
    candidates.push({
      kind: 'macos',
      packageName: null,
      configPath: macCfg,
      profileDirExists: existsSync(macDir),
      exists: existsSync(macCfg)
    });
  } else {
    const linuxDir = join(home, '.config', 'Claude');
    const linuxCfg = join(linuxDir, 'claude_desktop_config.json');
    candidates.push({
      kind: 'linux',
      packageName: null,
      configPath: linuxCfg,
      profileDirExists: existsSync(linuxDir),
      exists: existsSync(linuxCfg)
    });
  }

  const preferred =
    candidates.find((c) => c.exists) ||
    candidates.find((c) => c.profileDirExists) ||
    candidates[0] ||
    null;

  return { preferred, candidates };
}

/**
 * Merges the `claude-bridge` stdio proxy entry into `claude_desktop_config.json` without clobbering existing servers.
 */
export function mergeClaudeDesktopConfig(existingConfig, { command, args }) {
  const base =
    existingConfig && typeof existingConfig === 'object' && !Array.isArray(existingConfig)
      ? { ...existingConfig }
      : {};
  const existingServers =
    base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
      ? { ...base.mcpServers }
      : {};

  existingServers['claude-bridge'] = { command, args };
  return {
    ...base,
    mcpServers: existingServers
  };
}

function readJsonOrEmpty(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

async function queryDaemonHealth(stateDir) {
  const infoPath = join(stateDir, 'daemon.json');
  if (!existsSync(infoPath)) return { running: false, info: null };
  try {
    const info = JSON.parse(readFileSync(infoPath, 'utf-8'));
    const token = ensureBridgeToken(stateDir, 'antigravity');
    const res = await fetch(info.healthUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return { running: false, info };
    const health = await res.json();
    return { running: true, info, health };
  } catch {
    return { running: false, info: null };
  }
}

/**
 * Persists a fresh Antigravity Language Server lease from environment variables
 * (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`) into `ls-lease.json` and pushes it
 * to a running daemon so Claude Desktop wakeup survives outside Antigravity MCP spawn env.
 */
export async function syncLsLeaseFromEnvIfAvailable(stateDir) {
  const validAddr = validateLoopbackLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS || '');
  const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!validAddr || !csrfToken) {
    return { synced: false, reason: 'env_missing_or_non_loopback' };
  }

  mkdirSync(stateDir, { recursive: true });
  const projectId = (process.env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
  const leasePath = join(stateDir, 'ls-lease.json');
  if (existsSync(leasePath)) {
    try {
      const existing = JSON.parse(readFileSync(leasePath, 'utf-8'));
      if (
        existing?.lsAddress === validAddr &&
        existing?.csrfToken === csrfToken &&
        (existing?.projectId || null) === projectId
      ) {
        return { synced: true, unchanged: true, lsAddress: validAddr, pushedToDaemon: false };
      }
    } catch {
      // Rewrite malformed lease file
    }
  }

  const lease = {
    lsAddress: validAddr,
    csrfToken,
    projectId,
    updatedAtMs: Date.now()
  };
  writeFileSync(leasePath, `${JSON.stringify(lease, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(leasePath, 0o600);
  } catch {
    // Windows NTFS ignores POSIX chmod; ACLs remain user-scoped
  }

  let pushedToDaemon = false;
  const infoPath = join(stateDir, 'daemon.json');
  if (existsSync(infoPath)) {
    try {
      const info = JSON.parse(readFileSync(infoPath, 'utf-8'));
      const token = ensureBridgeToken(stateDir, 'antigravity');
      if (info?.endpoint) {
        const res = await fetch(info.endpoint.replace(/\/mcp$/, '/admin/ls-lease'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify(lease),
          signal: AbortSignal.timeout(1500)
        });
        pushedToDaemon = res.ok;
      }
    } catch {
      pushedToDaemon = false;
    }
  }

  return { synced: true, lsAddress: validAddr, pushedToDaemon };
}

function parseCliArgs(argv) {
  const opts = {
    doctor: false,
    status: false,
    listWorkspaces: false,
    allowWorkspace: '',
    removeWorkspace: '',
    label: '',
    installClaudeDesktop: false,
    refreshLsLease: false,
    dashboard: false,
    lan: false,
    lanOff: false,
    lanPort: 8765,
    chatOff: false,
    chatOn: false,
    claudeWakeupOn: false,
    claudeWakeupOff: false,
    revokeSessions: false,
    waitTask: '',
    timeoutSeconds: 180,
    stopDaemon: false,
    dryRun: false,
    confirm: false,
    json: false,
    stateDir: '',
    configPath: '',
    proxyPath: DEFAULT_PROXY_PATH
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--doctor') opts.doctor = true;
    else if (arg === '--status') opts.status = true;
    else if (arg === '--list-workspaces') opts.listWorkspaces = true;
    else if (arg === '--allow-workspace' && argv[i + 1]) opts.allowWorkspace = argv[++i];
    else if (arg === '--remove-workspace' && argv[i + 1]) opts.removeWorkspace = argv[++i];
    else if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--install-claude-desktop') opts.installClaudeDesktop = true;
    else if (arg === '--refresh-ls-lease') opts.refreshLsLease = true;
    else if (arg === '--dashboard') opts.dashboard = true;
    else if (arg === '--lan') opts.lan = true;
    else if (arg === '--lan-off') opts.lanOff = true;
    else if (arg === '--chat-off') opts.chatOff = true;
    else if (arg === '--chat-on') opts.chatOn = true;
    else if (arg === '--claude-wakeup-on') opts.claudeWakeupOn = true;
    else if (arg === '--claude-wakeup-off') opts.claudeWakeupOff = true;
    else if (arg === '--revoke-sessions') opts.revokeSessions = true;
    else if (arg === '--lan-port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) opts.lanPort = p;
    }
    else if (arg === '--wait-task' && argv[i + 1]) opts.waitTask = argv[++i];
    else if (arg === '--timeout-seconds' && argv[i + 1]) {
      opts.timeoutSeconds = Math.min(Math.max(Number(argv[++i]) || 180, 5), 300);
    }
    else if (arg === '--stop-daemon') opts.stopDaemon = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--confirm') opts.confirm = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--state-dir' && argv[i + 1]) opts.stateDir = resolve(argv[++i]);
    else if (arg === '--config-path' && argv[i + 1]) opts.configPath = resolve(argv[++i]);
    else if (arg === '--proxy-path' && argv[i + 1]) opts.proxyPath = resolve(argv[++i]);
  }
  return opts;
}

async function runCli(argv) {
  const opts = parseCliArgs(argv);
  const stateDir = resolveBridgeStateDir(opts.stateDir);
  const dbPath = join(stateDir, 'bridge.sqlite');

  if (!opts.stopDaemon) {
    await syncLsLeaseFromEnvIfAvailable(stateDir);
  }

  if (opts.refreshLsLease) {
    const res = await syncLsLeaseFromEnvIfAvailable(stateDir);
    console.log(
      opts.json
        ? JSON.stringify(res, null, 2)
        : res.synced
          ? `Lease Antigravity aggiornato: ${res.lsAddress} (push demone: ${res.pushedToDaemon ? 'si' : 'no'})`
          : `Variabili ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN assenti o non loopback (${res.reason}).`
    );
    return;
  }

  if (opts.allowWorkspace) {
    const store = new BridgeStore({ dbPath });
    try {
      const ws = store.allowWorkspace(opts.allowWorkspace, { label: opts.label });
      console.log(
        opts.json
          ? JSON.stringify({ allowed: ws }, null, 2)
          : `Workspace autorizzato: ${ws.canonicalRoot} (id: ${ws.workspaceId})`
      );
    } finally {
      store.close();
    }
    return;
  }

  if (opts.removeWorkspace) {
    const store = new BridgeStore({ dbPath });
    try {
      const res = store.removeWorkspace(opts.removeWorkspace);
      console.log(
        opts.json
          ? JSON.stringify(res, null, 2)
          : res.removed
            ? `Workspace rimosso: ${res.workspaceId}`
            : 'Nessun workspace corrispondente trovato.'
      );
    } finally {
      store.close();
    }
    return;
  }

  if (opts.listWorkspaces) {
    const store = new BridgeStore({ dbPath });
    try {
      const list = store.listWorkspaces({ onlyEnabled: false });
      console.log(
        opts.json
          ? JSON.stringify({ workspaces: list }, null, 2)
          : list.length === 0
            ? 'Nessun workspace autorizzato.'
            : list.map((w) => `- ${w.canonicalRoot} (${w.workspaceId})`).join('\n')
      );
    } finally {
      store.close();
    }
    return;
  }

  if (opts.stopDaemon) {
    const status = await queryDaemonHealth(stateDir);
    if (!status.running || !status.info?.endpoint) {
      console.log(opts.json ? JSON.stringify({ stopped: false, reason: 'not_running' }) : 'Demone non attivo.');
      return;
    }
    const token = ensureBridgeToken(stateDir, 'antigravity');
    const shutdownUrl = status.info.endpoint.replace(/\/mcp$/, '/admin/shutdown');
    await fetch(shutdownUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000)
    });
    console.log(opts.json ? JSON.stringify({ stopped: true }) : 'Demone Claude Bridge arrestato.');
    return;
  }

  if (opts.installClaudeDesktop) {
    const detection = detectClaudeDesktopConfigPaths();
    const targetConfigPath = opts.configPath || detection.preferred?.configPath;
    if (!targetConfigPath) {
      console.error('Impossibile individuare il percorso di configurazione di Claude Desktop.');
      process.exit(1);
    }

    const proxyArgs = [resolve(opts.proxyPath), '--peer', 'claude-desktop'];
    if (opts.stateDir) {
      proxyArgs.push('--state-dir', stateDir);
    }
    const existing = readJsonOrEmpty(targetConfigPath);
    const merged = mergeClaudeDesktopConfig(existing, {
      command: process.execPath,
      args: proxyArgs
    });

    if (opts.dryRun || !opts.confirm) {
      const preview = {
        dryRun: true,
        requiresConfirmFlag: !opts.confirm,
        configPath: targetConfigPath,
        detectedKind: detection.preferred?.kind || 'custom',
        mergedConfig: merged
      };
      console.log(
        opts.json
          ? JSON.stringify(preview, null, 2)
          : `Anteprima configurazione Claude Desktop (${preview.detectedKind}: ${targetConfigPath}):\n${JSON.stringify(merged, null, 2)}\nEsegui con --confirm per applicare la scrittura con backup.`
      );
      return;
    }

    mkdirSync(dirname(targetConfigPath), { recursive: true });
    let backupPath = null;
    if (existsSync(targetConfigPath)) {
      backupPath = `${targetConfigPath}.bak.${Date.now()}`;
      copyFileSync(targetConfigPath, backupPath);
    }
    writeFileSync(targetConfigPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf-8');

    let codeTabRegistered = false;
    const embeddedExe = !opts.configPath ? detection.preferred?.embeddedClaudeCodeExe : null;
    if (embeddedExe && existsSync(embeddedExe)) {
      spawnSync(embeddedExe, ['mcp', 'remove', '--scope', 'user', 'claude-bridge'], {
        windowsHide: true,
        timeout: 5000
      });
      const addRes = spawnSync(
        embeddedExe,
        [
          'mcp',
          'add-json',
          '--scope',
          'user',
          'claude-bridge',
          JSON.stringify({ type: 'stdio', command: process.execPath, args: proxyArgs })
        ],
        { encoding: 'utf-8', windowsHide: true, timeout: 8000 }
      );
      codeTabRegistered = addRes.status === 0;
    }

    console.log(
      opts.json
        ? JSON.stringify(
            {
              installed: true,
              configPath: targetConfigPath,
              backupPath,
              codeTabRegistered
            },
            null,
            2
          )
        : `Configurazione Claude Desktop aggiornata: ${targetConfigPath}${backupPath ? ` (backup: ${backupPath})` : ''}${codeTabRegistered ? ' · Scheda Code (--scope user): registrata' : ''}`
    );
    return;
  }

  if (opts.revokeSessions) {
    const daemon = await queryDaemonHealth(stateDir);
    if (daemon.running && daemon.info?.endpoint) {
      const agyToken = ensureBridgeToken(stateDir, 'antigravity');
      const res = await fetch(daemon.info.endpoint.replace(/\/mcp$/, '/admin/revoke-dashboard-sessions'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${agyToken}` },
        signal: AbortSignal.timeout(3000)
      });
      const out = await res.json().catch(() => ({ ok: res.ok }));
      console.log(opts.json ? JSON.stringify(out, null, 2) : `Sessioni dashboard revocate (${out.revokedCount ?? 0}).`);
      return;
    }
    const store = new BridgeStore({ dbPath });
    try {
      const revokedCount = store.revokeAllDashboardSessions();
      console.log(opts.json ? JSON.stringify({ ok: true, revokedCount }) : `Sessioni dashboard revocate su SQLite (${revokedCount}).`);
    } finally {
      store.close();
    }
    return;
  }

  if (opts.claudeWakeupOn || opts.claudeWakeupOff) {
    const daemon = await queryDaemonHealth(stateDir);
    if (!daemon.running || !daemon.info?.endpoint) {
      const msg = 'Demone Claude Bridge non attivo. Avvia prima una sessione MCP.';
      console.log(opts.json ? JSON.stringify({ ok: false, error: msg }) : msg);
      process.exitCode = 1;
      return;
    }
    const agyToken = ensureBridgeToken(stateDir, 'antigravity');
    const res = await fetch(daemon.info.endpoint.replace(/\/mcp$/, '/admin/claude-wakeup'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agyToken}`
      },
      body: JSON.stringify({ enabled: Boolean(opts.claudeWakeupOn) }),
      signal: AbortSignal.timeout(3000)
    });
    const out = await res.json().catch(() => ({ ok: res.ok, claudeWakeupEnabled: Boolean(opts.claudeWakeupOn) }));
    if (!res.ok) process.exitCode = 1;
    console.log(
      opts.json
        ? JSON.stringify(out, null, 2)
        : out.claudeWakeupEnabled
          ? 'Risveglio automatico Claude attivo (opt-in, solo analisi plan_stress_test/blind_diff_review, max 1 processo, 6/ora).'
          : 'Risveglio automatico Claude disattivato.'
    );
    return;
  }

  if (opts.chatOff || opts.chatOn) {
    const daemon = await queryDaemonHealth(stateDir);
    if (!daemon.running || !daemon.info?.endpoint) {
      const store = new BridgeStore({ dbPath });
      try {
        store.setWebChatEnabled(Boolean(opts.chatOn), 'cli-admin');
      } finally {
        store.close();
      }
      console.log(opts.json ? JSON.stringify({ ok: true, webChatEnabled: Boolean(opts.chatOn), daemonRunning: false }) : `Chat web ${opts.chatOn ? 'riattivata' : 'disabilitata'} su SQLite.`);
      return;
    }
    const agyToken = ensureBridgeToken(stateDir, 'antigravity');
    const res = await fetch(daemon.info.endpoint.replace(/\/mcp$/, '/admin/web-chat'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agyToken}`
      },
      body: JSON.stringify({ enabled: Boolean(opts.chatOn) }),
      signal: AbortSignal.timeout(3000)
    });
    const out = await res.json().catch(() => ({ ok: res.ok, webChatEnabled: Boolean(opts.chatOn) }));
    console.log(
      opts.json
        ? JSON.stringify(out, null, 2)
        : `Chat web ${out.webChatEnabled ? 'attiva' : 'disabilitata (kill switch)'}.`
    );
    return;
  }

  if (opts.dashboard) {
    const daemon = await queryDaemonHealth(stateDir);
    if (!daemon.running || !daemon.info?.port) {
      const errOut = {
        running: false,
        error: 'Demone Claude Bridge non attivo. Avvia una sessione MCP o apri la board prima di richiedere la dashboard.'
      };
      console.log(opts.json ? JSON.stringify(errOut, null, 2) : errOut.error);
      process.exitCode = 1;
      return;
    }
    const agyToken = ensureBridgeToken(stateDir, 'antigravity');
    if (opts.lanOff) {
      const res = await fetch(daemon.info.endpoint.replace(/\/mcp$/, '/admin/dashboard-lan'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${agyToken}`
        },
        body: JSON.stringify({ enabled: false }),
        signal: AbortSignal.timeout(3000)
      });
      const out = await res.json().catch(() => ({ ok: res.ok }));
      console.log(opts.json ? JSON.stringify(out, null, 2) : 'Accesso LAN della dashboard disattivato.');
      return;
    }

    const dashToken = ensureDashboardTokenLocal(stateDir);
    const localUrl = `http://127.0.0.1:${daemon.info.port}/dashboard#token=${dashToken}`;

    if (opts.lan) {
      const res = await fetch(daemon.info.endpoint.replace(/\/mcp$/, '/admin/dashboard-lan'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${agyToken}`
        },
        body: JSON.stringify({ enabled: true, port: opts.lanPort }),
        signal: AbortSignal.timeout(3000)
      });
      const lanData = await res.json().catch(() => ({}));
      if (!res.ok || !lanData?.port) {
        const msg = lanData?.error || `Impossibile attivare il listener LAN (HTTP ${res.status}).`;
        console.log(opts.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
        process.exitCode = 1;
        return;
      }
      const lanUrls = (lanData.lanAddresses || []).map(
        (ip) => `http://${ip}:${lanData.port}/dashboard#token=${dashToken}`
      );
      const out = {
        running: true,
        localUrl,
        lanEnabled: true,
        lanPort: lanData.port,
        lanAddresses: lanData.lanAddresses || [],
        lanUrls,
        url: lanUrls[0] || localUrl
      };
      console.log(
        opts.json
          ? JSON.stringify(out, null, 2)
          : [
              `Dashboard LAN attiva (sola lettura, /mcp resta su 127.0.0.1):`,
              ...lanUrls.map((u) => `- Smartphone/LAN: ${u}`),
              `- Locale PC: ${localUrl}`
            ].join('\n')
      );
      return;
    }

    console.log(
      opts.json
        ? JSON.stringify({ running: true, port: daemon.info.port, url: localUrl }, null, 2)
        : localUrl
    );
    return;
  }

  if (opts.waitTask) {
    const terminalStatuses = new Set(['COMPLETED', 'ESCALATED_CONFLICT', 'FAILED_ABANDONED']);
    const timeoutMs = Math.min(Math.max(Number(opts.timeoutSeconds) || 180, 5), 300) * 1000;
    clearTimeout(safetyTimer);
    safetyTimer = setTimeout(() => {
      console.error(`[FATAL TIMEOUT] --wait-task ${opts.waitTask} exceeded ${timeoutMs / 1000}s.`);
      process.exit(2);
    }, timeoutMs + 5000);
    safetyTimer.unref();

    const readTaskOnce = () => {
      const s = new BridgeStore({ dbPath });
      try {
        return s.getTask(opts.waitTask);
      } finally {
        s.close();
      }
    };

    const initial = readTaskOnce();
    if (!initial) {
      console.error(`Task '${opts.waitTask}' non trovato.`);
      process.exitCode = 1;
      return;
    }
    if (terminalStatuses.has(initial.status)) {
      console.log(JSON.stringify({ completed: true, task: initial }, null, 2));
      return;
    }

    const daemon = await queryDaemonHealth(stateDir);
    const deadlineMs = Date.now() + timeoutMs;

    const finishOrNull = () => {
      const current = readTaskOnce();
      if (current && terminalStatuses.has(current.status)) {
        console.log(JSON.stringify({ completed: true, task: current }, null, 2));
        return true;
      }
      return false;
    };

    if (daemon.running && daemon.info?.endpoint) {
      const token = ensureBridgeToken(stateDir, 'antigravity');
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), Math.max(1000, deadlineMs - Date.now()));
      abortTimer.unref();
      try {
        const res = await fetch(daemon.info.endpoint, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${token}`,
            'X-Bridge-Peer': 'antigravity'
          },
          signal: ac.signal
        });
        if (res.ok && res.body) {
          const reader = res.body.getReader();
          while (Date.now() < deadlineMs) {
            if (finishOrNull()) {
              ac.abort();
              clearTimeout(abortTimer);
              return;
            }
            const { done } = await reader.read();
            if (done) break;
            if (finishOrNull()) {
              ac.abort();
              clearTimeout(abortTimer);
              return;
            }
          }
        }
      } catch {
        // Fallback to final check on abort/disconnect
      } finally {
        clearTimeout(abortTimer);
      }
    }

    if (finishOrNull()) return;
    const latest = readTaskOnce();
    console.log(JSON.stringify({ completed: false, timedOut: true, task: latest }, null, 2));
    process.exitCode = 2;
    return;
  }

  if (opts.status) {
    const store = new BridgeStore({ dbPath });
    try {
      const daemon = await queryDaemonHealth(stateDir);
      const snapshot = store.getBoardSnapshot();
      const out = { stateDir, daemon, ...snapshot };
      console.log(
        opts.json
          ? JSON.stringify(out, null, 2)
          : `Claude Bridge Status\n- Demone: ${daemon.running ? `attivo (porta ${daemon.info.port})` : 'spento'}\n- Workspace autorizzati: ${snapshot.workspaces.length}\n- Incarichi: coda=${snapshot.counts.queued}, in_corso=${snapshot.counts.inProgress}, completati=${snapshot.counts.completed}`
      );
    } finally {
      store.close();
    }
    return;
  }

  // Default: --doctor
  const store = new BridgeStore({ dbPath });
  try {
    const detection = detectClaudeDesktopConfigPaths();
    const daemon = await queryDaemonHealth(stateDir);
    const workspaces = store.listWorkspaces();
    const cfgPath = detection.preferred?.configPath;
    let bridgeRegisteredInClaude = false;
    if (cfgPath && existsSync(cfgPath)) {
      try {
        const parsed = readJsonOrEmpty(cfgPath);
        bridgeRegisteredInClaude = Boolean(parsed?.mcpServers?.['claude-bridge']);
      } catch {
        bridgeRegisteredInClaude = false;
      }
    }

    const report = {
      nodeVersion: process.version,
      sqliteAvailable: true,
      stateDir,
      proxyPath: resolve(opts.proxyPath),
      claudeDesktop: {
        detectedKind: detection.preferred?.kind || 'not-found',
        packageName: detection.preferred?.packageName || null,
        configPath: cfgPath || null,
        configExists: Boolean(detection.preferred?.exists),
        profileDirExists: Boolean(detection.preferred?.profileDirExists),
        bridgeRegistered: bridgeRegisteredInClaude,
        embeddedClaudeCodeExe: detection.preferred?.embeddedClaudeCodeExe || null
      },
      daemonRunning: daemon.running,
      daemonPort: daemon.info?.port || null,
      lsLeaseEnvPresent: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
      lsLeaseFilePresent: existsSync(join(stateDir, 'ls-lease.json')),
      allowlistedWorkspacesCount: workspaces.length,
      allowlistedWorkspaces: workspaces.map((w) => w.canonicalRoot)
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        [
          `Diagnostica Claude Bridge (Node ${report.nodeVersion}, node:sqlite OK)`,
          `- Claude Desktop: ${report.claudeDesktop.detectedKind} (${report.claudeDesktop.configPath || 'non trovato'})`,
          `- Voce 'claude-bridge' configurata: ${bridgeRegisteredInClaude ? 'si' : 'no'}`,
          `- Demone locale: ${report.daemonRunning ? `attivo su porta ${report.daemonPort}` : 'in attesa (avvio automatico al primo collegamento MCP)'}`,
          `- Lease Antigravity su disco (ls-lease.json): ${report.lsLeaseFilePresent ? 'presente' : 'assente'}`,
          `- Workspace autorizzati: ${report.allowlistedWorkspacesCount}`
        ].join('\n')
      );
    }
  } finally {
    store.close();
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`[claude-bridge] Error: ${err?.message || err}`);
    process.exit(1);
  });
}
