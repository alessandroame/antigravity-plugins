#!/usr/bin/env node

/**
 * Night Shift CLI State & Report Controller
 * Exposes deterministic subcommands around core/night-shift-engine.mjs so
 * autonomous overnight sessions persist atomic state transitions and render
 * compliant Italian morning reports.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  approvePreflight,
  commitApprovedLot,
  createNightShiftSession,
  markLotRolledBack,
  recordDeferredRisk,
  recordGateAttempt,
  recordMediatorDecision,
  renderMorningReport,
  selectNextRunnableLot
} from '../core/night-shift-engine.mjs';

const safetyTimer = setTimeout(() => {
  console.error('[FATAL TIMEOUT] night-shift.mjs exceeded 45s safety ceiling.');
  process.exit(1);
}, 45000);
safetyTimer.unref();

function parseArgValue(argv, flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return undefined;
}

function collectMultiArgValues(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) {
      out.push(argv[i + 1]);
    }
  }
  return out;
}

function parseBoolArg(raw, flagName) {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid boolean value '${raw}' for ${flagName} (expected true|false)`);
}

function readState(statePath) {
  if (!statePath) throw new Error('--state <path> is required');
  const full = resolve(statePath);
  if (!existsSync(full)) {
    throw new Error(`State file not found: ${full}`);
  }
  return JSON.parse(readFileSync(full, 'utf-8'));
}

function writeState(statePath, state) {
  const full = resolve(statePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  return full;
}

function main() {
  const argv = process.argv.slice(2);
  const statePath = parseArgValue(argv, '--state');

  if (argv.includes('--init')) {
    if (!statePath) throw new Error('--state <path> is required with --init');
    const specPath = parseArgValue(argv, '--spec');
    let config;
    if (specPath) {
      config = JSON.parse(readFileSync(resolve(specPath), 'utf-8'));
    } else {
      const lotsJson = parseArgValue(argv, '--lots-json');
      config = {
        goal: parseArgValue(argv, '--goal') || '',
        lots: lotsJson ? JSON.parse(lotsJson) : [],
        branchName: parseArgValue(argv, '--branch'),
        baseBranch: parseArgValue(argv, '--base-branch'),
        worktreePath: parseArgValue(argv, '--worktree'),
        maxFixRoundsPerLot: parseArgValue(argv, '--max-fix-rounds'),
        maxTotalMinutes: parseArgValue(argv, '--max-minutes'),
        preflightMode: argv.includes('--no-preflight') ? 'skipped' : 'required',
        verifyCommands: collectMultiArgValues(argv, '--verify-cmd'),
        rejectionCriteria: collectMultiArgValues(argv, '--reject')
      };
    }
    if (argv.includes('--no-preflight')) {
      config.preflightMode = 'skipped';
    }
    const state = createNightShiftSession(config);
    const savedPath = writeState(statePath, state);
    process.stdout.write(
      JSON.stringify({ ok: true, statePath: savedPath, state, next: selectNextRunnableLot(state) }, null, 2) +
        '\n'
    );
    return;
  }

  if (argv.includes('--approve-preflight')) {
    const current = readState(statePath);
    const verifyCommands = collectMultiArgValues(argv, '--verify-cmd');
    const rejectionCriteria = collectMultiArgValues(argv, '--reject');
    const lotsJson = parseArgValue(argv, '--lots-json');
    const options = {};
    if (verifyCommands.length > 0) options.verifyCommands = verifyCommands;
    if (rejectionCriteria.length > 0) options.rejectionCriteria = rejectionCriteria;
    if (lotsJson) options.lots = JSON.parse(lotsJson);

    const res = approvePreflight(current, options);
    writeState(statePath, res.state);
    process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
    return;
  }

  if (argv.includes('--next-lot')) {
    const current = readState(statePath);
    process.stdout.write(JSON.stringify({ ok: true, ...selectNextRunnableLot(current) }, null, 2) + '\n');
    return;
  }

  if (argv.includes('--record-gate')) {
    const current = readState(statePath);
    const lotId = parseArgValue(argv, '--lot');
    if (!lotId) throw new Error('--lot <id> is required with --record-gate');
    const testsPassed = parseBoolArg(parseArgValue(argv, '--tests-passed'), '--tests-passed');
    const diffTriagePassed = parseBoolArg(parseArgValue(argv, '--triage-passed'), '--triage-passed');
    const testTamperCount = Number(parseArgValue(argv, '--tamper-count') ?? 0);
    const fauxTestCount = Number(parseArgValue(argv, '--faux-count') ?? 0);
    const blindCriticVerdict = parseArgValue(argv, '--critic-verdict') || '';
    const commitSha = parseArgValue(argv, '--commit-sha');
    const note = parseArgValue(argv, '--note');

    const res = recordGateAttempt(current, lotId, {
      testsPassed,
      diffTriagePassed,
      testTamperCount,
      fauxTestCount,
      blindCriticVerdict,
      commitSha,
      note
    });
    writeState(statePath, res.state);
    process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
    return;
  }

  if (argv.includes('--commit-lot')) {
    const current = readState(statePath);
    const lotId = parseArgValue(argv, '--lot');
    if (!lotId) throw new Error('--lot <id> is required with --commit-lot');
    const commitSha = parseArgValue(argv, '--commit-sha') || '';
    const res = commitApprovedLot(current, lotId, commitSha);
    writeState(statePath, res.state);
    process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
    return;
  }

  if (argv.includes('--rollback-lot')) {
    const current = readState(statePath);
    const lotId = parseArgValue(argv, '--lot');
    if (!lotId) throw new Error('--lot <id> is required with --rollback-lot');
    const reason = parseArgValue(argv, '--reason') || '';
    const rawGates = parseArgValue(argv, '--failed-gates') || '';
    const failedGates = rawGates
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    const baseCommitSha = parseArgValue(argv, '--base-commit-sha');

    const res = markLotRolledBack(current, lotId, { reason, failedGates, baseCommitSha });
    writeState(statePath, res.state);
    process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
    return;
  }

  if (argv.includes('--defer-risk')) {
    const current = readState(statePath);
    const title = parseArgValue(argv, '--title') || '';
    const reason = parseArgValue(argv, '--reason') || '';
    const lotId = parseArgValue(argv, '--lot') || null;
    const impact = parseArgValue(argv, '--impact') || '';
    const next = recordDeferredRisk(current, { lotId, title, reason, impact });
    writeState(statePath, next);
    process.stdout.write(JSON.stringify({ ok: true, deferredRiskCount: next.deferredRisks.length }, null, 2) + '\n');
    return;
  }

  if (argv.includes('--record-decision')) {
    const current = readState(statePath);
    const conflict = parseArgValue(argv, '--conflict') || '';
    const resolution = parseArgValue(argv, '--resolution') || '';
    const lotId = parseArgValue(argv, '--lot') || null;
    const rawDomains = parseArgValue(argv, '--domains') || '';
    const domains = rawDomains
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
    const next = recordMediatorDecision(current, { lotId, conflict, resolution, domains });
    writeState(statePath, next);
    process.stdout.write(
      JSON.stringify({ ok: true, mediatorDecisionCount: next.mediatorDecisions.length }, null, 2) + '\n'
    );
    return;
  }

  if (argv.includes('--render-report')) {
    const current = readState(statePath);
    const rendered = renderMorningReport(current);
    const outPath = parseArgValue(argv, '--out');
    if (outPath) {
      const fullOut = resolve(outPath);
      mkdirSync(dirname(fullOut), { recursive: true });
      writeFileSync(fullOut, rendered.markdownReport, 'utf-8');
    }
    if (argv.includes('--json')) {
      process.stdout.write(JSON.stringify({ ok: true, outPath: outPath || null, ...rendered }, null, 2) + '\n');
    } else {
      process.stdout.write(rendered.chatSummary + '\n');
    }
    return;
  }

  console.error(
    'Usage: night-shift.mjs [--init | --approve-preflight | --next-lot | --record-gate | --commit-lot | --rollback-lot | --defer-risk | --record-decision | --render-report] --state <path>'
  );
  process.exit(1);
}

try {
  main();
} catch (err) {
  console.error(`[NIGHT-SHIFT ERROR] ${err.message}`);
  process.exit(1);
}
