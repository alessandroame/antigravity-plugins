import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateMarkdownHygiene } from '../../../scripts/validate.mjs';
import {
  LOT_STATUSES,
  approvePreflight,
  commitApprovedLot,
  createNightShiftSession,
  markLotRolledBack,
  recordDeferredRisk,
  recordGateAttempt,
  recordMediatorDecision,
  renderMorningReport,
  selectNextRunnableLot,
  validateLotDag
} from '../core/night-shift-engine.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, '..', 'scripts', 'night-shift.mjs');

function makeSampleLots() {
  return [
    {
      id: 'lot-1',
      title: 'Core engine isolation',
      scopeFiles: ['core/engine.mjs'],
      dependsOn: []
    },
    {
      id: 'lot-2',
      title: 'CLI controller wiring',
      scopeFiles: ['scripts/cli.mjs'],
      dependsOn: ['lot-1']
    },
    {
      id: 'lot-3',
      title: 'UI report binding',
      scopeFiles: ['ui/report.mjs'],
      dependsOn: ['lot-2']
    },
    {
      id: 'lot-4',
      title: 'Independent docs update',
      scopeFiles: ['README.md'],
      dependsOn: []
    }
  ];
}

describe('Night Shift Headless Orchestration Engine', () => {
  it('rejects protected branches (main, master, HEAD) and cyclic or unknown DAG dependencies', () => {
    const cycleCheck = validateLotDag([
      { id: 'a', title: 'Lot A', dependsOn: ['b'] },
      { id: 'b', title: 'Lot B', dependsOn: ['a'] }
    ]);
    assert.equal(cycleCheck.valid, false);
    assert.ok(cycleCheck.errors.some((e) => /cycle/i.test(e)));

    const unknownDepCheck = validateLotDag([
      { id: 'a', title: 'Lot A', dependsOn: ['missing'] }
    ]);
    assert.equal(unknownDepCheck.valid, false);
    assert.ok(unknownDepCheck.errors.some((e) => /unknown dependency/i.test(e)));

    for (const protectedBranch of ['main', 'master', 'HEAD']) {
      assert.throws(
        () =>
          createNightShiftSession({
            goal: 'Refactor flight loop',
            branchName: protectedBranch,
            lots: makeSampleLots()
          }),
        /Protected branch/i
      );
    }
  });

  it('enforces Pre-Flight gate before execution and allows immediate start with skipped mode', () => {
    const now = Date.UTC(2026, 10, 28, 22, 0, 0);
    const gated = createNightShiftSession(
      {
        goal: 'Overnight refactor',
        lots: makeSampleLots(),
        preflightMode: 'required'
      },
      now
    );
    assert.equal(gated.preflightApproved, false);
    assert.equal(gated.unattended, false);
    assert.equal(gated.branchName, 'night/2026-11-28-overnight-refactor');

    const beforeApproval = selectNextRunnableLot(gated, now + 1000);
    assert.equal(beforeApproval.action, 'AWAIT_PREFLIGHT');
    assert.equal(beforeApproval.lot, null);
    assert.equal(beforeApproval.done, false);

    const approved = approvePreflight(gated, {}, now + 5000);
    assert.equal(approved.state.preflightApproved, true);
    assert.equal(approved.state.unattended, true);
    assert.equal(approved.next.action, 'RUN_LOT');
    assert.equal(approved.next.lot.id, 'lot-1');

    const skipped = createNightShiftSession(
      {
        goal: 'Fast unattended run',
        lots: makeSampleLots(),
        preflightMode: 'skipped'
      },
      now
    );
    assert.equal(skipped.preflightApproved, true);
    assert.equal(skipped.unattended, true);
    assert.equal(selectNextRunnableLot(skipped, now + 1000).action, 'RUN_LOT');
  });

  it('rejects recordGateAttempt before Pre-Flight approval and when dependencies are unsatisfied', () => {
    const now = Date.UTC(2026, 10, 28, 22, 0, 0);
    const preflightPending = createNightShiftSession(
      {
        goal: 'Guard state transitions',
        lots: makeSampleLots(),
        preflightMode: 'required'
      },
      now
    );

    assert.throws(
      () =>
        recordGateAttempt(preflightPending, 'lot-1', {
          testsPassed: true,
          diffTriagePassed: true,
          blindCriticVerdict: 'APPROVATO'
        }),
      /Pre-Flight/i
    );

    const approved = approvePreflight(preflightPending, {}, now + 1000).state;
    assert.throws(
      () =>
        recordGateAttempt(approved, 'lot-2', {
          testsPassed: true,
          diffTriagePassed: true,
          blindCriticVerdict: 'APPROVATO'
        }),
      /unsatisfied dependencies/i
    );
  });

  it('enforces all 3 gates and commits cleanly via commitApprovedLot without duplicating gateHistory', () => {
    const now = Date.UTC(2026, 10, 28, 22, 0, 0);
    let session = createNightShiftSession(
      {
        goal: 'Three gate enforcement',
        lots: [{ id: 'lot-1', title: 'Core fix', dependsOn: [] }],
        preflightMode: 'skipped',
        maxFixRoundsPerLot: 3
      },
      now
    );

    const tamperFail = recordGateAttempt(
      session,
      'lot-1',
      {
        testsPassed: true,
        diffTriagePassed: true,
        testTamperCount: 1,
        fauxTestCount: 0,
        blindCriticVerdict: 'APPROVATO'
      },
      now + 1000
    );
    assert.equal(tamperFail.decision, 'RETRY_FIX');
    assert.deepEqual(tamperFail.failedGates, ['test-integrity']);
    session = tamperFail.state;

    const criticFail = recordGateAttempt(
      session,
      'lot-1',
      {
        testsPassed: true,
        diffTriagePassed: true,
        testTamperCount: 0,
        fauxTestCount: 0,
        blindCriticVerdict: 'RICHIEDE_FIX'
      },
      now + 2000
    );
    assert.equal(criticFail.decision, 'RETRY_FIX');
    assert.deepEqual(criticFail.failedGates, ['blind-critic']);
    session = criticFail.state;

    const readyToCommit = recordGateAttempt(
      session,
      'lot-1',
      {
        testsPassed: true,
        diffTriagePassed: true,
        testTamperCount: 0,
        fauxTestCount: 0,
        blindCriticVerdict: 'APPROVATO'
      },
      now + 3000
    );
    assert.equal(readyToCommit.decision, 'READY_TO_COMMIT');
    assert.equal(readyToCommit.state.lots[0].status, LOT_STATUSES.READY_TO_COMMIT);
    const historyLenBeforeCommit = readyToCommit.state.lots[0].gateHistory.length;

    assert.throws(
      () => commitApprovedLot(readyToCommit.state, 'lot-1', 'x', now + 3500),
      /Invalid commit SHA/i
    );

    const completed = commitApprovedLot(readyToCommit.state, 'lot-1', 'abc12345def', now + 4000);
    assert.equal(completed.decision, 'COMPLETED');
    assert.equal(completed.state.lots[0].status, LOT_STATUSES.COMPLETED);
    assert.equal(completed.state.lots[0].commitSha, 'abc12345def');
    assert.equal(completed.state.lots[0].gateHistory.length, historyLenBeforeCommit);

    // Direct 1-step completion also validates SHA cleanly
    const singleStep = createNightShiftSession(
      {
        goal: 'Single step commit test',
        lots: [{ id: 'lot-a', title: 'Direct lot', dependsOn: [] }],
        preflightMode: 'skipped'
      },
      now
    );
    const directDone = recordGateAttempt(
      singleStep,
      'lot-a',
      {
        testsPassed: true,
        diffTriagePassed: true,
        blindCriticVerdict: 'APPROVATO',
        commitSha: '1234567'
      },
      now + 5000
    );
    assert.equal(directDone.decision, 'COMPLETED');
    assert.equal(directDone.state.lots[0].gateHistory.length, 1);
  });

  it('triggers 2-round fix circuit breaker (RETRY_FIX on round 1 -> ROLLBACK_AND_CONTINUE on round 2)', () => {
    const now = Date.UTC(2026, 10, 28, 22, 0, 0);
    const session = createNightShiftSession(
      {
        goal: 'Circuit breaker verification',
        lots: makeSampleLots(),
        preflightMode: 'skipped',
        maxFixRoundsPerLot: 2
      },
      now
    );

    const round1 = recordGateAttempt(
      session,
      'lot-1',
      {
        testsPassed: false,
        diffTriagePassed: true,
        blindCriticVerdict: 'RICHIEDE_FIX',
        note: 'Unit test assertion failed'
      },
      now + 1000
    );
    assert.equal(round1.decision, 'RETRY_FIX');
    assert.equal(round1.fixRoundsUsed, 1);
    assert.equal(round1.remainingRounds, 1);

    const round2 = recordGateAttempt(
      round1.state,
      'lot-1',
      {
        testsPassed: false,
        diffTriagePassed: true,
        blindCriticVerdict: 'RICHIEDE_FIX',
        note: 'Still failing after fix round'
      },
      now + 2000
    );
    assert.equal(round2.decision, 'ROLLBACK_AND_CONTINUE');
    assert.equal(round2.fixRoundsUsed, 2);
    assert.equal(round2.remainingRounds, 0);
  });

  it('rejects rollback of COMPLETED lots, keeps commitSha null on rollback, and cascades to IN_PROGRESS downstream lots', () => {
    const now = Date.UTC(2026, 10, 28, 22, 0, 0);
    let session = createNightShiftSession(
      {
        goal: 'Rollback guards and cascade',
        lots: makeSampleLots(),
        preflightMode: 'skipped'
      },
      now
    );

    // Simulate lot-2 already IN_PROGRESS before rolling back lot-1
    session.lots[1].status = LOT_STATUSES.IN_PROGRESS;
    const rb = markLotRolledBack(
      session,
      'lot-1',
      {
        reason: 'Blind Diff Critic flagged P0 state leak',
        failedGates: ['blind-critic'],
        baseCommitSha: 'feedface99'
      },
      now + 5000
    );
    assert.deepEqual(rb.skippedIds, ['lot-2', 'lot-3']);
    assert.equal(rb.state.lots[0].commitSha, null);
    assert.equal(rb.state.lots[0].rollbackBaseSha, 'feedface99');

    const statusMap = new Map(rb.state.lots.map((l) => [l.id, l.status]));
    assert.equal(statusMap.get('lot-1'), LOT_STATUSES.ROLLED_BACK);
    assert.equal(statusMap.get('lot-2'), LOT_STATUSES.SKIPPED_DEPENDENCY);
    assert.equal(statusMap.get('lot-3'), LOT_STATUSES.SKIPPED_DEPENDENCY);
    assert.equal(statusMap.get('lot-4'), LOT_STATUSES.PENDING);

    const reportWithRb = renderMorningReport(rb.state, now + 6000);
    assert.ok(reportWithRb.markdownReport.includes('| `lot-1` | Core engine isolation | ROLLBACK | 0/2 | — |'));

    const next = selectNextRunnableLot(rb.state, now + 6000);
    assert.equal(next.action, 'RUN_LOT');
    assert.equal(next.lot.id, 'lot-4');

    const completedLot4 = recordGateAttempt(
      rb.state,
      'lot-4',
      {
        testsPassed: true,
        diffTriagePassed: true,
        blindCriticVerdict: 'APPROVATO',
        commitSha: '11223344'
      },
      now + 7000
    ).state;
    assert.throws(
      () => markLotRolledBack(completedLot4, 'lot-4', { reason: 'Should fail' }),
      /already completed/i
    );
  });

  it('stops cleanly when wall-clock time budget is reached and reports pending lots accurately', () => {
    const startMs = Date.UTC(2026, 10, 28, 22, 0, 0);
    let session = createNightShiftSession(
      {
        goal: 'Time budget cap',
        lots: makeSampleLots(),
        preflightMode: 'skipped',
        maxTotalMinutes: 60
      },
      startMs
    );

    const unfinishedReport = renderMorningReport(session, startMs + 5 * 60000);
    assert.ok(unfinishedReport.markdownReport.includes('# Report Mattutino Night Shift — INCOMPLETO'));
    assert.ok(unfinishedReport.markdownReport.includes('| `lot-1` | Core engine isolation | IN ATTESA | 0/2 | — | Non avviato |'));
    assert.equal(unfinishedReport.markdownReport.includes('Superati test, diff-triage e revisore cieco'), false);

    const withinBudget = selectNextRunnableLot(session, startMs + 59 * 60000);
    assert.equal(withinBudget.action, 'RUN_LOT');

    const overBudget = selectNextRunnableLot(session, startMs + 60 * 60000);
    assert.equal(overBudget.action, 'STOP_TIME_BUDGET');
    assert.equal(overBudget.done, true);
    assert.equal(overBudget.exitReason, 'TIME_BUDGET_EXCEEDED');

    session = recordGateAttempt(
      session,
      'lot-1',
      {
        testsPassed: true,
        diffTriagePassed: true,
        blindCriticVerdict: 'APPROVATO',
        commitSha: 'abcdef12'
      },
      startMs + 10 * 60000
    ).state;

    const timeoutReport = renderMorningReport(session, startMs + 61 * 60000);
    assert.ok(timeoutReport.markdownReport.includes('# Report Mattutino Night Shift — INTERROTTO PER BUDGET TEMPO'));
    assert.ok(timeoutReport.markdownReport.includes('| `lot-2` | CLI controller wiring | IN ATTESA | 0/2 | — | Non avviato |'));
    assert.ok(timeoutReport.markdownReport.includes('| `lot-1` | Core engine isolation | COMPLETATO | 0/2 | `abcdef12` | Superati test, diff-triage e revisore cieco |'));
  });

  it('renders Morning Report passing validateMarkdownHygiene with 0 errors and complete Git commands', () => {
    const now = Date.UTC(2026, 10, 28, 22, 0, 0);
    let session = createNightShiftSession(
      {
        goal: 'Render report compliance',
        branchName: 'night/2026-11-28-report-check',
        baseBranch: 'main',
        worktreePath: '/tmp/wt-night-shift',
        lots: [
          { id: 'lot-1', title: 'Isolate parser', dependsOn: [] },
          { id: 'lot-2', title: 'Bind renderer', dependsOn: ['lot-1'] }
        ],
        preflightMode: 'skipped'
      },
      now
    );

    session = recordMediatorDecision(
      session,
      {
        lotId: 'lot-1',
        conflict: 'Streaming vs batch parse',
        resolution: 'Line-buffered pure parser for deterministic tests',
        domains: ['Performance', 'Testability']
      },
      now + 1000
    );
    session = recordDeferredRisk(
      session,
      {
        lotId: 'lot-2',
        title: 'Public schema change',
        reason: 'Breaking downstream consumers requires explicit human approval',
        impact: 'API v2 clients'
      },
      now + 2000
    );
    session = recordGateAttempt(
      session,
      'lot-1',
      {
        testsPassed: true,
        diffTriagePassed: true,
        blindCriticVerdict: 'APPROVATO',
        commitSha: '112233445566'
      },
      now + 3000
    ).state;
    session = markLotRolledBack(
      session,
      'lot-2',
      { reason: 'Deferred schema risk', failedGates: ['blind-critic'] },
      now + 4000
    ).state;

    const report = renderMorningReport(session, now + 5000);
    assert.equal(report.stats.completedCount, 1);
    assert.equal(report.stats.rolledBackCount, 1);
    assert.equal(report.stats.deferredRiskCount, 1);
    assert.equal(report.stats.mediatorDecisionCount, 1);

    assert.deepEqual(validateMarkdownHygiene(report.markdownReport, 'NIGHT_REPORT.md'), []);
    assert.deepEqual(validateMarkdownHygiene(report.chatSummary, 'chatSummary.md'), []);
    assert.ok(report.markdownReport.includes('git log --oneline main..night/2026-11-28-report-check'));
    assert.ok(report.markdownReport.includes('git merge --no-ff night/2026-11-28-report-check'));
    assert.ok(report.markdownReport.includes('git worktree remove "/tmp/wt-night-shift"'));
    assert.ok(report.markdownReport.includes('Streaming vs batch parse'));
    assert.ok(report.markdownReport.includes('Public schema change'));
  });

  it('executes full CLI lifecycle end-to-end with --record-gate and --commit-lot in an isolated temp directory', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'night-shift-cli-'));
    try {
      const statePath = join(tempDir, 'state.json');
      const reportPath = join(tempDir, 'docs', 'NIGHT_REPORT.md');
      const lotsJson = JSON.stringify([
        { id: 'lot-1', title: 'First lot', dependsOn: [] },
        { id: 'lot-2', title: 'Second lot', dependsOn: ['lot-1'] },
        { id: 'lot-3', title: 'Third independent lot', dependsOn: [] }
      ]);

      const runCli = (args) =>
        JSON.parse(
          execFileSync(process.execPath, [CLI_PATH, ...args], {
            cwd: tempDir,
            encoding: 'utf-8'
          })
        );

      const initRes = runCli([
        '--init',
        '--state',
        statePath,
        '--goal',
        'CLI end to end test',
        '--lots-json',
        lotsJson,
        '--branch',
        'night/2026-11-28-cli-e2e'
      ]);
      assert.equal(initRes.ok, true);
      assert.equal(initRes.next.action, 'AWAIT_PREFLIGHT');

      const approveRes = runCli(['--approve-preflight', '--state', statePath]);
      assert.equal(approveRes.next.action, 'RUN_LOT');
      assert.equal(approveRes.next.lot.id, 'lot-1');

      const decisionRes = runCli([
        '--record-decision',
        '--state',
        statePath,
        '--lot',
        'lot-1',
        '--conflict',
        'Cache vs direct read',
        '--resolution',
        'Pure stateless read',
        '--domains',
        'Architecture,Safety'
      ]);
      assert.equal(decisionRes.mediatorDecisionCount, 1);

      const gate1Res = runCli([
        '--record-gate',
        '--state',
        statePath,
        '--lot',
        'lot-1',
        '--tests-passed',
        'true',
        '--triage-passed',
        'true',
        '--critic-verdict',
        'APPROVATO'
      ]);
      assert.equal(gate1Res.decision, 'READY_TO_COMMIT');

      const commit1Res = runCli([
        '--commit-lot',
        '--state',
        statePath,
        '--lot',
        'lot-1',
        '--commit-sha',
        'deadbeef01'
      ]);
      assert.equal(commit1Res.decision, 'COMPLETED');
      assert.equal(commit1Res.state.lots[0].gateHistory.length, 1);

      const next2 = runCli(['--next-lot', '--state', statePath]);
      assert.equal(next2.lot.id, 'lot-2');

      const rb2 = runCli([
        '--rollback-lot',
        '--state',
        statePath,
        '--lot',
        'lot-2',
        '--reason',
        'Exhausted 2 fix rounds',
        '--failed-gates',
        'tests,blind-critic'
      ]);
      assert.equal(rb2.rolledBackLotId, 'lot-2');

      const riskRes = runCli([
        '--defer-risk',
        '--state',
        statePath,
        '--lot',
        'lot-2',
        '--title',
        'Breaking config migration',
        '--reason',
        'Requires user confirmation',
        '--impact',
        'Existing user settings'
      ]);
      assert.equal(riskRes.deferredRiskCount, 1);

      const next3 = runCli(['--next-lot', '--state', statePath]);
      assert.equal(next3.lot.id, 'lot-3');

      const gate3Res = runCli([
        '--record-gate',
        '--state',
        statePath,
        '--lot',
        'lot-3',
        '--tests-passed',
        'true',
        '--triage-passed',
        'true',
        '--critic-verdict',
        'APPROVATO'
      ]);
      assert.equal(gate3Res.decision, 'READY_TO_COMMIT');

      const commit3Res = runCli([
        '--commit-lot',
        '--state',
        statePath,
        '--lot',
        'lot-3',
        '--commit-sha',
        'cafebabe03'
      ]);
      assert.equal(commit3Res.decision, 'COMPLETED');

      const doneCheck = runCli(['--next-lot', '--state', statePath]);
      assert.equal(doneCheck.done, true);
      assert.equal(doneCheck.exitReason, 'COMPLETED_WITH_ROLLBACKS');

      mkdirSync(dirname(reportPath), { recursive: true });
      const reportRes = runCli([
        '--render-report',
        '--state',
        statePath,
        '--out',
        reportPath,
        '--json'
      ]);
      assert.equal(reportRes.stats.completedCount, 2);
      assert.equal(reportRes.stats.rolledBackCount, 1);
      assert.equal(existsSync(reportPath), true);
      const savedReport = readFileSync(reportPath, 'utf-8');
      assert.ok(savedReport.includes('Breaking config migration'));
      assert.ok(savedReport.includes('Cache vs direct read'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
