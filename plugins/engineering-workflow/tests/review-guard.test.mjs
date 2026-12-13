import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  analyzeGitDiffForReview,
  buildFourMeasureReceipt,
  classifyFileDomain,
  computeReviewDiffHash8,
  discoverRepositoryTestFiles,
  evaluateIndependentAuditNeed,
  extractEditOperations,
  isTestFilePath,
  MAX_BLIND_AUDIT_ROUNDS_PER_TURN,
  resolveTurnCommandOutcomes,
  validateSmokeFlowConfig,
  verifyIndependentAuditInTranscript,
  verifyTranscriptDeliveryGate
} from '../core/review-guard-engine.mjs';
import { collectScopedTurnGitDiff, collectWorkspaceGitDiff } from '../scripts/diff-triage.mjs';
import { buildInjectableProbeExpression } from '../scripts/ui-smoke-runner.mjs';
import { syncPluginsToGlobal } from '../../../scripts/sync-to-global.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const CORE_FILE = resolve(__dirname, '..', 'core', 'review-guard-engine.mjs');
const DELIVERY_HOOK_SCRIPT = resolve(__dirname, '..', 'scripts', 'delivery-gate-hook.mjs');

describe('Review Guard, Test Integrity & Delivery Gate Engine', () => {
  it('maintains 100% headless purity in core/review-guard-engine.mjs', () => {
    const src = readFileSync(CORE_FILE, 'utf-8');
    for (const forbidden of ['window.', 'document.', 'HTMLElement', 'localStorage']) {
      assert.equal(
        src.includes(forbidden),
        false,
        `Forbidden browser global "${forbidden}" leaked into headless core`
      );
    }
  });

  it('auto-discovers all unit test suites across tests/ and plugins/*/tests/', () => {
    const discovered = discoverRepositoryTestFiles(REPO_ROOT);
    assert.ok(
      discovered.length >= 10,
      `Expected at least 10 test suites across repository, found ${discovered.length}`
    );
    const normalized = discovered.map((p) => p.replace(/\\/g, '/'));
    assert.ok(normalized.some((p) => p.endsWith('plugins/ab-bench/tests/bench.test.mjs')));
    assert.ok(normalized.some((p) => p.endsWith('plugins/human-governor/tests/evaluator.test.mjs')));
    assert.ok(normalized.some((p) => p.endsWith('tests/board-engine.test.mjs')));
    assert.ok(normalized.some((p) => p.endsWith('plugins/engineering-workflow/tests/review-guard.test.mjs')));
  });

  it('flags test tampering when existing assertions are deleted or altered alongside production code', () => {
    const tamperedDiff = [
      'diff --git a/src/pricing.mjs b/src/pricing.mjs',
      '@@ -10,2 +10,3 @@',
      '+export function computeTotal(price) {',
      '+  state.lastTotal = price * 0.9;',
      '+  return state.lastTotal;',
      'diff --git a/tests/pricing.test.mjs b/tests/pricing.test.mjs',
      '@@ -5,3 +5,1 @@',
      '-  assert.strictEqual(computeTotal(100), 100);',
      '-  assert.strictEqual(computeTotal(50), 50);'
    ].join('\n');

    const report = analyzeGitDiffForReview(tamperedDiff);
    assert.equal(report.status, 'BLOCK');
    assert.equal(report.testTamperAlerts.length, 1);
    assert.equal(report.testTamperAlerts[0].severity, 'HIGH');
    assert.equal(report.testTamperAlerts[0].removedAssertions, 2);
    assert.ok(report.criticalHighlights.some((h) => h.tag === 'STATE_MUTATION'));
    assert.ok(report.criticalHighlights.some((h) => h.tag === 'PUBLIC_CONTRACT'));
  });

  it('detects tautological faux-tests and assertion-free test blocks', () => {
    const fauxDiff = [
      'diff --git a/tests/faux.test.mjs b/tests/faux.test.mjs',
      '@@ -1,0 +1,4 @@',
      '+it("pretends to verify calculation", () => {',
      '+  const value = 42;',
      '+});',
      'diff --git a/tests/tautology.test.mjs b/tests/tautology.test.mjs',
      '@@ -1,0 +1,3 @@',
      '+it("always passes", () => {',
      '+  assert.ok(true);',
      '+});'
    ].join('\n');

    const report = analyzeGitDiffForReview(fauxDiff);
    assert.equal(report.status, 'BLOCK');
    assert.ok(report.fauxTestAlerts.some((a) => a.type === 'ASSERTION_FREE_TEST'));
    assert.ok(report.fauxTestAlerts.some((a) => a.type === 'TAUTOLOGICAL_ASSERTION'));
  });

  it('blocks unverified post-test code edits and passes once tests run after the final edit', () => {
    const unverifiedSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Fix parser bug' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
      },
      { step_index: 3, status: 'DONE', content: 'Command exited with code 0.' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: 'c:/project/src/parser.mjs' } }]
      }
    ];

    const blocked = verifyTranscriptDeliveryGate(unverifiedSteps);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.missingCodeVerification, true);
    assert.equal(blocked.lastCodeEditStep, 4);
    assert.equal(blocked.lastPassingTestStep, 2);

    const verifiedSteps = [
      ...unverifiedSteps,
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test tests/parser.test.mjs' } }]
      },
      { step_index: 6, status: 'DONE', content: 'Command exited with code 0.' }
    ];

    const passed = verifyTranscriptDeliveryGate(verifiedSteps);
    assert.equal(passed.ok, true);
    assert.equal(passed.missingCodeVerification, false);
    assert.equal(passed.testIntegrityViolation, false);
  });

  it('blocks delivery in verifyTranscriptDeliveryGate when existing test assertions are weakened alongside production code edits', () => {
    const tamperedTurnSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Fix turn rate calculation' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'edit_file',
            args: {
              Path: 'c:/project/src/physics.mjs',
              Target: 'return rate * 1.0;',
              Replacement: 'return rate * 0.5;'
            }
          },
          {
            name: 'edit_file',
            args: {
              Path: '"c:/project/tests/physics.test.mjs"',
              Target: JSON.stringify('  assert.equal(computeTurnRate(10), 10);\n});'),
              Replacement: JSON.stringify('  assert.equal(computeTurnRate(10), 5);\n});')
            }
          }
        ]
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
      },
      { step_index: 4, status: 'DONE', content: 'Command exited with code 0.' }
    ];

    // Even though npm test passed after the edit, test tampering blocks delivery
    const blocked = verifyTranscriptDeliveryGate(tamperedTurnSteps);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.testIntegrityViolation, true);
    assert.equal(blocked.tamperedTestDetails.length, 1);
    assert.ok(blocked.reasonIt.includes('manomissione non autorizzata'));

    // When the user explicitly authorizes test threshold realignment, delivery passes
    const approvedSteps = [
      {
        step_index: 1,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: 'Riallinea la soglia del test physics.test.mjs al nuovo modello'
      },
      ...tamperedTurnSteps.slice(1)
    ];
    const allowed = verifyTranscriptDeliveryGate(approvedSteps);
    assert.equal(allowed.ok, true);
    assert.equal(allowed.testIntegrityViolation, false);
  });

  it('requires UI geometry probe or smoke runner after UI edits (.css/.html) and ignores cognitive docs', () => {
    const uiUnprobed = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Adjust HUD layout' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: 'c:/app/ui/dashboard.css' } }]
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
      }
    ];

    const uiVerdict = verifyTranscriptDeliveryGate(uiUnprobed);
    assert.equal(uiVerdict.ok, false);
    assert.equal(uiVerdict.missingUiVerification, true);

    const uiProbed = [
      ...uiUnprobed,
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'chrome-devtools', ToolName: 'evaluate_script' } }]
      }
    ];
    assert.equal(verifyTranscriptDeliveryGate(uiProbed).ok, true);

    const docsOnly = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/memory-sync' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: 'c:/repo/MEMORY.md' } }]
      }
    ];
    assert.equal(verifyTranscriptDeliveryGate(docsOnly).ok, true);
  });

  it('enforces the 1-retry circuit breaker in delivery-gate-hook.mjs Stop mode', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ag-delivery-gate-'));
    try {
      const transcriptFile = join(tempDir, 'transcript.jsonl');
      const lines = [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Edit file' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'edit_file', args: { Path: 'c:/app/core/engine.mjs' } }]
        })
      ];
      writeFileSync(transcriptFile, lines.join('\n') + '\n', 'utf-8');

      const payload = JSON.stringify({
        conversationId: 'test-conv-cb',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: transcriptFile
      });

      const firstRun = spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
        input: payload,
        encoding: 'utf-8',
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: tempDir }
      });
      assert.equal(firstRun.status, 0);
      const firstJson = JSON.parse(firstRun.stdout.trim());
      assert.equal(firstJson.decision, 'continue');
      assert.ok(firstJson.reason.includes('[DELIVERY-GATE]'));

      // Second invocation with identical edit signature must trip circuit breaker and allow stop
      const secondRun = spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
        input: payload,
        encoding: 'utf-8',
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: tempDir }
      });
      assert.equal(secondRun.status, 0);
      assert.deepEqual(JSON.parse(secondRun.stdout.trim()), {});
    } finally {
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  it('validates smoke-flow configs, builds injectable geometry probe IIFE, and computes 4-measure receipts', () => {
    const valid = validateSmokeFlowConfig({
      baseUrl: 'http://127.0.0.1:8080',
      viewports: [
        { name: 'mobile', width: 360, height: 800 },
        { name: 'raspberry', width: 800, height: 480 }
      ],
      flows: [
        {
          name: 'toggle-layer',
          path: '/',
          steps: [{ action: 'click', selector: '#btn-layer' }],
          assertVisibleSelector: '#panel-active'
        }
      ]
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.normalized.viewports.length, 2);

    const expr = buildInjectableProbeExpression();
    assert.ok(expr.includes('function runUiGeometryProbe'));
    assert.equal(expr.includes('export function'), false);

    const receipt = buildFourMeasureReceipt([
      {
        viewport: 'mobile (360x800)',
        flow: 'toggle-layer',
        beforeProbe: { pass: true, primaryCanvasRatio: 0.68, violations: [] },
        afterProbe: { pass: true, primaryCanvasRatio: 0.64, violations: [] },
        consoleErrors: [],
        interactionSucceeded: true
      }
    ]);
    assert.equal(receipt.overallPass, true);
    assert.equal(receipt.measures.screenBudget.percentFree, 64);
    assert.equal(receipt.measures.geometryProbe.violationsCount, 0);
  });

  it('collects newly created untracked modules and tests in collectWorkspaceGitDiff before staging', () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'diff-triage-untracked-'));
    try {
      const git = (args) => {
        const res = spawnSync('git', args, { cwd: tempRepo, encoding: 'utf-8', windowsHide: true });
        assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      };

      git(['init']);
      git(['config', 'user.name', 'Test User']);
      git(['config', 'user.email', 'test@example.com']);
      writeFileSync(join(tempRepo, 'README.md'), '# Init\n', 'utf-8');
      git(['add', 'README.md']);
      git(['commit', '-m', 'chore: initial commit']);

      mkdirSync(join(tempRepo, 'src'), { recursive: true });
      mkdirSync(join(tempRepo, 'tests'), { recursive: true });
      writeFileSync(
        join(tempRepo, 'src', 'new.mjs'),
        'export function updateState(state, v) {\n  state.last = v;\n  return state;\n}\n',
        'utf-8'
      );
      writeFileSync(
        join(tempRepo, 'tests', 'new.test.mjs'),
        `it("tautological untracked test", () => {\n  ${'assert'}.ok(true);\n});\n`,
        'utf-8'
      );

      const diffText = collectWorkspaceGitDiff(tempRepo);
      const report = analyzeGitDiffForReview(diffText);
      assert.equal(report.status, 'BLOCK');
      assert.ok(report.fauxTestAlerts.some((a) => a.type === 'TAUTOLOGICAL_ASSERTION' && a.file === 'tests/new.test.mjs'));
      assert.ok(report.criticalHighlights.some((h) => h.tag === 'STATE_MUTATION' && h.file === 'src/new.mjs'));
    } finally {
      if (existsSync(tempRepo)) {
        rmSync(tempRepo, { recursive: true, force: true });
      }
    }
  });

  it('tracks C# (.cs), xUnit Assert.*, dotnet test, PascalCase *Tests.cs without false-matching Latest.kt, and awaits in-flight subagents', () => {
    assert.equal(isTestFilePath('src/ParagliderSim.Tests/AuditInvariantsTests.cs'), true);
    assert.equal(isTestFilePath('app/src/WeatherNerdTest.kt'), true);
    assert.equal(isTestFilePath('app/src/Latest.kt'), false);
    assert.equal(isTestFilePath('src/Domain/Contest.cs'), false);
    assert.equal(classifyFileDomain('src/ParagliderSim.Core/Aero/MultiStripFlightEngine.cs'), 'code');

    const csUnverified = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T15:00:00Z', content: 'Fix C# solver' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: 'c:/sim/src/Core/Solver.cs' } }]
      }
    ];
    const v1 = verifyTranscriptDeliveryGate(csUnverified);
    assert.equal(v1.ok, false);
    assert.equal(v1.missingCodeVerification, true);

    const csTested = [
      ...csUnverified,
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test tests/Core.Tests' } }]
      },
      { step_index: 4, status: 'DONE', content: 'Command exited with code 0.' }
    ];
    assert.equal(verifyTranscriptDeliveryGate(csTested).ok, true);

    // Post-edit in-flight subagent must skip Stop hook with awaiting_subagent_wakeup
    const awaitingSubagent = [
      ...csTested,
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"anti-ricettoni"' } }]
      },
      {
        step_index: 6,
        type: 'GENERIC',
        content: 'Created the following subagent:\n{"conversationId": "11111111-2222-4333-8444-555555555555"}'
      }
    ];
    const vWait = verifyTranscriptDeliveryGate(awaitingSubagent);
    assert.equal(vWait.ok, true);
    assert.equal(vWait.skippedReason, 'awaiting_subagent_wakeup');
  });

  it('scopes Stop-hook git diff strictly to turn-touched files and transitions cleanly from Stage 1 (tests) to Stage 2 (anti-ricettoni)', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-two-stage-stop-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src', 'Aero'), { recursive: true });
      mkdirSync(join(repoDir, 'src', 'Other'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);

      const aeroFile = join(repoDir, 'src', 'Aero', 'FlightEngine.cs');
      const staleDirtyFile = join(repoDir, 'src', 'Other', 'OldDirty.cs');
      writeFileSync(aeroFile, 'public class FlightEngine { public double Compute(double a) => a; }\n', 'utf-8');
      writeFileSync(staleDirtyFile, 'public class OldDirty { public double X => 1.0; }\n', 'utf-8');
      git(['add', 'src/Aero/FlightEngine.cs', 'src/Other/OldDirty.cs']);
      git(['commit', '-m', 'chore: init']);

      // Simulate stale dirty file from an older session + fresh Aero edit in current turn
      writeFileSync(staleDirtyFile, 'public class OldDirty { public double X => 0.37 * 1.42; }\n', 'utf-8');
      writeFileSync(aeroFile, 'public class FlightEngine { public double Compute(double a) => a * 0.63; }\n', 'utf-8');

      const scoped = collectScopedTurnGitDiff(repoDir, {
        candidatePaths: [aeroFile]
      });
      assert.ok(scoped.includes('src/Aero/FlightEngine.cs'));
      assert.equal(scoped.includes('OldDirty.cs'), false);

      // Verify 2-stage Stop hook progression: Stage 1 (missing test) -> Stage 2 (anti-ricettoni escalation)
      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const step1And2 = [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-05T16:00:00Z',
          content: 'Adjust flight engine'
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'edit_file', args: { Path: aeroFile } }]
        })
      ];
      writeFileSync(transcriptFile, step1And2.join('\n') + '\n', 'utf-8');

      const hookEnv = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_CONFIG_PATH: join(tempRoot, 'nonexistent-config.json'),
        ANTIGRAVITY_FORCE_ANTI_RICETTONI: '1'
      };
      const hookInput = JSON.stringify({
        conversationId: 'conv-2stage',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        workspacePaths: [repoDir],
        transcriptPath: transcriptFile
      });

      // Stop #1 -> Stage 1 demands tests
      const stop1 = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
          input: hookInput,
          encoding: 'utf-8',
          env: hookEnv
        }).stdout.trim()
      );
      assert.equal(stop1.decision, 'continue');
      assert.ok(stop1.reason.includes('[DELIVERY-GATE]'));

      // Agent runs dotnet test (green), no new edits -> Stop #2 must NOT be silenced by Stage 1's key; it triggers Stage 2!
      const withPassingTest = [
        ...step1And2,
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test' } }]
        }),
        JSON.stringify({ step_index: 4, status: 'DONE', content: 'Command exited with code 0.' })
      ];
      writeFileSync(transcriptFile, withPassingTest.join('\n') + '\n', 'utf-8');

      const stop2 = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
          input: hookInput,
          encoding: 'utf-8',
          env: hookEnv
        }).stdout.trim()
      );
      assert.equal(stop2.decision, 'continue');
      assert.ok(stop2.reason.includes('[ANTI-RICETTONI POST-EDIT]'));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('prunes disabled and removed plugin subagents from global agents dir during syncPluginsToGlobal', () => {
    const tempSync = mkdtempSync(join(tmpdir(), 'ag-agent-prune-'));
    try {
      const fakeRepo = join(tempSync, 'repo');
      const globalPlugins = join(tempSync, 'global-plugins');
      const globalSkills = join(tempSync, 'global-skills');
      const globalAgents = join(tempSync, 'global-agents');
      const globalConfig = join(tempSync, 'config.json');
      const stateFile = join(tempSync, 'sync-state.json');
      const bootstrapFile = join(tempSync, 'CLOUD_BOOTSTRAP.md');

      mkdirSync(join(fakeRepo, 'plugins', 'alpha-plugin', 'agents'), { recursive: true });
      mkdirSync(join(fakeRepo, 'scripts'), { recursive: true });
      writeFileSync(join(fakeRepo, 'package.json'), JSON.stringify({ name: 'antigravity-plugins' }), 'utf-8');
      writeFileSync(join(fakeRepo, 'scripts', 'validate.mjs'), '// stub\n', 'utf-8');
      writeFileSync(
        join(fakeRepo, 'plugins', 'alpha-plugin', 'plugin.json'),
        JSON.stringify({ name: 'alpha-plugin', version: '1.0.0' }),
        'utf-8'
      );
      writeFileSync(join(fakeRepo, 'plugins', 'alpha-plugin', 'agents', 'alpha-auditor.md'), '# Agent\n', 'utf-8');

      // User-created custom agent must be preserved
      mkdirSync(globalAgents, { recursive: true });
      writeFileSync(join(globalAgents, 'custom-user-agent.md'), '# User Agent\n', 'utf-8');

      syncPluginsToGlobal({
        repoRoot: fakeRepo,
        globalPluginsDir: globalPlugins,
        globalSkillsDir: globalSkills,
        globalAgentsDir: globalAgents,
        globalConfigFile: globalConfig,
        cloudBootstrapFile: bootstrapFile,
        stateFile,
        quiet: true
      });
      assert.equal(existsSync(join(globalAgents, 'alpha-auditor.md')), true);
      assert.equal(existsSync(join(globalAgents, 'custom-user-agent.md')), true);

      // Disable alpha-plugin in config.json -> alpha-auditor.md must be pruned while custom-user-agent.md survives
      writeFileSync(
        globalConfig,
        JSON.stringify({ plugins: { 'alpha-plugin': { enabled: false } } }),
        'utf-8'
      );
      const res2 = syncPluginsToGlobal({
        repoRoot: fakeRepo,
        globalPluginsDir: globalPlugins,
        globalSkillsDir: globalSkills,
        globalAgentsDir: globalAgents,
        globalConfigFile: globalConfig,
        cloudBootstrapFile: bootstrapFile,
        stateFile,
        quiet: true
      });
      assert.equal(res2.prunedDisabledAgentsCount >= 1, true);
      assert.equal(existsSync(join(globalAgents, 'alpha-auditor.md')), false);
      assert.equal(existsSync(join(globalAgents, 'custom-user-agent.md')), true);
    } finally {
      rmSync(tempSync, { recursive: true, force: true });
    }
  });

  it('resolves parallel tool calls, background task-<id> outcomes, awaiting_task_wakeup, and multi-block args.Edits', () => {
    const parallelFailSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Run tests' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/core.mjs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'update_focus', args: { focus: 'Running unit tests' } },
          { name: 'run_command', args: { CommandLine: 'npm test' } }
        ]
      },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\nAssertionError' }
    ];
    const vParallel = verifyTranscriptDeliveryGate(parallelFailSteps);
    assert.equal(vParallel.ok, false);
    assert.equal(vParallel.missingCodeVerification, true);

    const bgPendingSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Run bg tests' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/core.mjs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test' } }] },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Tool is running as a background task with task id: conv-1/task-5' }
    ];
    const vPending = verifyTranscriptDeliveryGate(bgPendingSteps);
    assert.equal(vPending.skippedReason, 'awaiting_task_wakeup');

    const bgFailedSteps = [
      ...bgPendingSteps,
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content: '[Message] sender=conv-1/task-5 content=Task id "conv-1/task-5" finished with result:\nCommand exited with code 1.\nFailed! - Failed: 2'
      }
    ];
    const vBgFailed = verifyTranscriptDeliveryGate(bgFailedSteps);
    assert.equal(vBgFailed.ok, false);
    assert.equal(vBgFailed.missingCodeVerification, true);
    assert.equal(resolveTurnCommandOutcomes(bgFailedSteps.slice(1))[0].outcome, 'fail');

    const multiEditsSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Fix math' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { Path: 'src/math.mjs', Target: 'a', Replacement: 'b' } },
          {
            name: 'edit_file',
            args: {
              Path: 'tests/math.test.mjs',
              Edits: JSON.stringify([{ Target: '  assert.equal(fn(1), 10);', Replacement: '  assert.equal(fn(1), 5);' }])
            }
          }
        ]
      },
      { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
    ];
    const ext = extractEditOperations(multiEditsSteps[1].tool_calls[1]);
    assert.equal(ext.ops.length, 1);
    const vMulti = verifyTranscriptDeliveryGate(multiEditsSteps);
    assert.equal(vMulti.ok, false);
    assert.equal(vMulti.testIntegrityViolation, true);
  });

  it('triggers STAGE_2_ANTI_RICETTONI from behavioral retry loops even when final diff has zero static smells', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-behavioral-stage2-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src', 'Aero'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const aeroFile = join(repoDir, 'src', 'Aero', 'PitchSolver.cs');
      writeFileSync(aeroFile, 'public class PitchSolver { public double Compute(double a) => a * 0.5; }\n', 'utf-8');
      git(['add', 'src/Aero/PitchSolver.cs']);
      git(['commit', '-m', 'chore: init']);
      // Final diff uses clean constant 0.25 (zero static smells), but reached via 3 retry cycles
      writeFileSync(aeroFile, 'public class PitchSolver { public double Compute(double a) => a * 0.25; }\n', 'utf-8');

      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const steps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T16:00:00Z', content: 'Fix pitch solver' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test' } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\nFailed! - Failed: 1' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: aeroFile, Target: 'a * 0.5', Replacement: 'a * 0.4' } }] },
        { step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test' } }] },
        { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\nFailed! - Failed: 1' },
        { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: aeroFile, Target: 'a * 0.4', Replacement: 'a * 0.3' } }] },
        { step_index: 8, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test' } }] },
        { step_index: 9, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\nFailed! - Failed: 1' },
        { step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: aeroFile, Target: 'a * 0.3', Replacement: 'a * 0.25' } }] },
        { step_index: 11, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'dotnet test' } }] },
        { step_index: 12, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
      ];
      writeFileSync(transcriptFile, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      const hookEnv = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_CONFIG_PATH: join(tempRoot, 'nonexistent-config.json'),
        ANTIGRAVITY_FORCE_ANTI_RICETTONI: '1'
      };
      const hookInput = JSON.stringify({
        conversationId: 'conv-behavioral-stage2',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        workspacePaths: [repoDir],
        transcriptPath: transcriptFile
      });

      const run1 = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], { input: hookInput, encoding: 'utf-8', env: hookEnv }).stdout.trim()
      );
      assert.equal(run1.decision, 'continue');
      assert.ok(run1.reason.includes('[ANTI-RICETTONI POST-EDIT]'));
      assert.ok(run1.reason.includes('convergenza tentativi'));

      // Second identical stop hits circuit breaker
      const run2 = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], { input: hookInput, encoding: 'utf-8', env: hookEnv }).stdout.trim()
      );
      assert.deepEqual(run2, {});
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('ignores non-terminal still-running notices, avoids false-fail on stdout exit-code text, handles negative exit codes, and preserves combined Stage-1 reasons', () => {
    // 1. Background task-5 with "still running" notice stays pending (awaiting_task_wakeup)
    const stillRunningSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Run long tests' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/core.mjs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Tool is running as a background task with task id: conv-9/task-5' },
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content: 'Task id "conv-9/task-5" is still running after 30s.'
      }
    ];
    const vStillRunning = verifyTranscriptDeliveryGate(stillRunningSteps);
    assert.equal(vStillRunning.skippedReason, 'awaiting_task_wakeup');
    assert.equal(resolveTurnCommandOutcomes(stillRunningSteps.slice(1))[0].outcome, 'pending');

    // 2. Passing run with "exit code 2" inside stdout must pass; negative exit code -1 must fail
    const stdoutMentionPass = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Verify CLI' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/cli.mjs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\nCommand output:\nok 1 - returns exit code 2 on invalid input' }
    ];
    assert.equal(verifyTranscriptDeliveryGate(stdoutMentionPass).ok, true);

    const negExitFail = [
      ...stdoutMentionPass.slice(0, 4),
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code -1.\nCrash' }
    ];
    assert.equal(verifyTranscriptDeliveryGate(negExitFail).ok, false);

    // 3. Combined Stage-1 violation: missingCodeVerification + scopedDiff MEDIUM tamper via shell
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-stage1-merge-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      mkdirSync(join(repoDir, 'tests'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const appFile = join(repoDir, 'src', 'calc.mjs');
      const testFile = join(repoDir, 'tests', 'calc.test.mjs');
      writeFileSync(appFile, 'export const fn = (x) => x;\n', 'utf-8');
      writeFileSync(testFile, 'it("t", () => {\n  assert.equal(fn(1), 1);\n});\n', 'utf-8');
      git(['add', 'src/calc.mjs', 'tests/calc.test.mjs']);
      git(['commit', '-m', 'chore: init']);

      // Simulate shell script modifying both app and test (MEDIUM severity) + unverified UI edit
      writeFileSync(appFile, 'export const fn = (x) => x * 2;\n', 'utf-8');
      writeFileSync(testFile, 'it("t", () => {\n  assert.equal(fn(1), 2);\n});\n', 'utf-8');
      const uiFile = join(repoDir, 'src', 'ui.css');
      writeFileSync(uiFile, '.btn { color: red; }\n', 'utf-8');

      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const trSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T16:00:00Z', content: 'Update calc and ui' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node scripts/patch.mjs' } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: uiFile } }] },
        { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'OK' }
      ];
      writeFileSync(transcriptFile, trSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      const hookOut = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-stage1-merge',
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
            workspacePaths: [repoDir],
            transcriptPath: transcriptFile
          }),
          encoding: 'utf-8',
          env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir }
        }).stdout.trim()
      );
      assert.equal(hookOut.decision, 'continue');
      assert.ok(hookOut.reason.includes('manomissione non autorizzata'));
      assert.ok(hookOut.reason.includes('sonda geometrica'));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('collects .html and .css in collectScopedTurnGitDiff and triggers UI Blind UX Auditor when >= 80 lines without audit', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-blind-ui-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'ui'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const htmlFile = join(repoDir, 'ui', 'widget.html');
      const cssFile = join(repoDir, 'ui', 'widget.css');
      writeFileSync(htmlFile, '<div>init</div>\n', 'utf-8');
      writeFileSync(cssFile, '.box { display: block; }\n', 'utf-8');
      git(['add', 'ui/widget.html', 'ui/widget.css']);
      git(['commit', '-m', 'chore: init ui']);

      const bigHtml = Array.from({ length: 155 }, (_, i) => `<div class="row-${i}">Row ${i}</div>`).join('\n') + '\n';
      writeFileSync(htmlFile, bigHtml, 'utf-8');
      writeFileSync(cssFile, '.box { display: grid; gap: 8px; }\n', 'utf-8');

      const scoped = collectScopedTurnGitDiff(repoDir, { candidatePaths: [htmlFile, cssFile] });
      assert.ok(scoped.includes('ui/widget.html'), 'collectScopedTurnGitDiff should include .html');
      assert.ok(scoped.includes('ui/widget.css'), 'collectScopedTurnGitDiff should include .css');
      assert.notEqual(computeReviewDiffHash8(scoped), '00000000');

      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const trSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T18:00:00Z', content: 'Redesign widget UI' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: htmlFile } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'call_mcp_tool', args: { ToolName: 'evaluate_script' } }] },
        { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'pass: true' }
      ];
      writeFileSync(transcriptFile, trSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      const hookOut = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-blind-ui',
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
            workspacePaths: [repoDir],
            transcriptPath: transcriptFile
          }),
          encoding: 'utf-8',
          env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir }
        }).stdout.trim()
      );
      assert.equal(hookOut.decision, 'continue');
      assert.ok(hookOut.reason.includes('[BLIND-AUDIT UI]'));
      assert.ok(hookOut.reason.includes('Blind UX Auditor'));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('avoids false positives on routine 2-file <80-line diffs with ERROR_HANDLING and honors explicit bypass', () => {
    const routineDiff = [
      'diff --git a/src/a.mjs b/src/a.mjs',
      '--- a/src/a.mjs',
      '+++ b/src/a.mjs',
      '@@ -1,2 +1,5 @@',
      '+try {',
      '+  doWork();',
      '+} catch (err) { throw err; }',
      'diff --git a/src/b.mjs b/src/b.mjs',
      '--- a/src/b.mjs',
      '+++ b/src/b.mjs',
      '@@ -1,2 +1,3 @@',
      '+export const helper = (x) => x + 1;'
    ].join('\n');
    const report = analyzeGitDiffForReview(routineDiff);
    const need = evaluateIndependentAuditNeed(report, { userPromptText: 'Aggiungi gestione errori su a e b' });
    assert.equal(need.requiresIndependentAudit, false);

    const substantialDiff = [
      'diff --git a/src/a.mjs b/src/a.mjs',
      '--- a/src/a.mjs',
      '+++ b/src/a.mjs',
      '@@ -1,1 +1,2 @@',
      '+export const unsafe = (x) => eval(x);'
    ].join('\n');
    const unsafeReport = analyzeGitDiffForReview(substantialDiff);
    assert.equal(evaluateIndependentAuditNeed(unsafeReport, { userPromptText: 'Aggiorna parser' }).requiresIndependentAudit, true);
    assert.equal(
      evaluateIndependentAuditNeed(unsafeReport, { userPromptText: 'Aggiorna parser senza review-diff' }).requiresIndependentAudit,
      false
    );
    assert.equal(
      evaluateIndependentAuditNeed(unsafeReport, { userPromptText: 'Aggiorna parser senza blind-critic' }).requiresIndependentAudit,
      false
    );
    // Mixed-intent prompts mentioning "controlla" or "senza modificare D" must NOT bypass real substantial diffs
    assert.equal(
      evaluateIndependentAuditNeed(unsafeReport, { userPromptText: 'Controlla e correggi parser.mjs' }).requiresIndependentAudit,
      true
    );
    assert.equal(
      evaluateIndependentAuditNeed(unsafeReport, { userPromptText: 'Aggiorna parser.mjs senza modificare D' }).requiresIndependentAudit,
      true
    );
    assert.equal(
      evaluateIndependentAuditNeed(unsafeReport, { userPromptText: 'commit e push' }).bypassReason,
      'ops_confirm'
    );
  });

  it('enforces 3-step UUID correlation, rejects send_message/pre-edit/cross-domain, and blocks RICHIEDE_FIX', () => {
    const uuidValid = '11111111-1111-4111-8111-111111111111';
    const uuidPreEdit = '22222222-2222-4222-8222-222222222222';
    const uuidCross = '33333333-3333-4333-8333-333333333333';

    // 1. Subagent spawned BEFORE maxEditStep (step 2 < maxEditStep 4) + send_message after -> rejected
    const staleSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Refactor modules' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'BLIND_AUDIT_VERDICT: SCOPE: CODE' } }] },
      { step_index: 3, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidPreEdit }) },
      { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }] },
      { step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'send_message', args: { Recipient: uuidPreEdit, Message: 'Re-check' } }] },
      { step_index: 6, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:00:00Z sender=${uuidPreEdit} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` }
    ];
    assert.equal(verifyIndependentAuditInTranscript(staleSteps, 4, { requiredScope: 'CODE' }).invoked, false);

    // 2. Cross-domain substitution (anti-ricettoni / Blind Tone Auditor) rejected for UI/CODE
    const crossSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Update UI' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'ui/app.html' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'anti-ricettoni', Role: 'Anti-Ricettoni', Prompt: 'Check' } }] },
      { step_index: 4, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidCross }) },
      { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:00:00Z sender=${uuidCross} content=ANTI_RICETTONI_VERDICT: PASS` }
    ];
    const crossCheck = verifyIndependentAuditInTranscript(crossSteps, 2, { requiredScope: 'UI' });
    assert.equal(crossCheck.invoked, false);
    assert.equal(crossCheck.rejectedReason, 'cross_domain_rejected');

    // 3. Valid post-edit Blind Diff Critic returning RICHIEDE_FIX -> blocks with RICHIEDE_FIX
    const fixSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Refactor core' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/core.mjs' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Check diff' } }] },
      { step_index: 4, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidValid }) },
      { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:01:00Z sender=${uuidValid} content=BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE\n- bug in src/core.mjs#L10` }
    ];
    assert.equal(verifyIndependentAuditInTranscript(fixSteps, 2, { requiredScope: 'CODE' }).verdict, 'RICHIEDE_FIX');

    // 4. Valid post-edit Blind Diff Critic returning APPROVATO -> APPROVATO
    const passSteps = [
      ...fixSteps.slice(0, 4),
      { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:01:00Z sender=${uuidValid} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` }
    ];
    assert.equal(verifyIndependentAuditInTranscript(passSteps, 2, { requiredScope: 'CODE' }).verdict, 'APPROVATO');

    // 5. Sticky RICHIEDE_FIX even if a second parallel auditor runs or approves without a newer edit
    const stickyFixSteps = [
      ...fixSteps,
      { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Second check' } }] },
      { step_index: 7, type: 'GENERIC', content: JSON.stringify({ conversationId: '55555555-5555-4555-8555-555555555555' }) }
    ];
    const stickyCheck = verifyIndependentAuditInTranscript(stickyFixSteps, 2, { requiredScope: 'CODE' });
    assert.equal(stickyCheck.verdict, 'RICHIEDE_FIX');
    assert.equal(stickyCheck.pending, false);

    // 6. Post-response cross-domain rejection (e.g. research returning SCOPE: TONE) resets invoked to false
    const toneUuid = '66666666-6666-4666-8666-666666666666';
    const postCrossSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Refactor core' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/core.mjs' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit' } }] },
      { step_index: 4, type: 'GENERIC', content: JSON.stringify({ conversationId: toneUuid }) },
      { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:02:00Z sender=${toneUuid} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: TONE` }
    ];
    const postCrossCheck = verifyIndependentAuditInTranscript(postCrossSteps, 2, { requiredScope: 'CODE' });
    assert.equal(postCrossCheck.invoked, false);
    assert.equal(postCrossCheck.rejectedReason, 'cross_domain_rejected');
  });

  it('reads childTranscript PLANNER_RESPONSE fallback when truncated_fields includes content without matching step-0 prompt placeholders', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-child-fallback-'));
    try {
      const childUuid = '77777777-7777-4777-8777-777777777777';
      const childLogDir = join(tempRoot, childUuid, '.system_generated', 'logs');
      mkdirSync(childLogDir, { recursive: true });
      const childSteps = [
        {
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          content: 'Mandato: restituisci BLIND_AUDIT_VERDICT: APPROVATO | RICHIEDE_FIX | SCOPE: CODE\nBLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE'
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE\n- Bug reale in src/a.mjs#L12'
        }
      ];
      writeFileSync(join(childLogDir, 'transcript.jsonl'), childSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      const parentSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Refactor core' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }] },
        { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Check' } }] },
        { step_index: 4, type: 'GENERIC', content: JSON.stringify({ conversationId: childUuid }) },
        {
          step_index: 5,
          type: 'SYSTEM_MESSAGE',
          truncated_fields: ['content'],
          content: `[Message] timestamp=2026-12-05T18:03:00Z sender=${childUuid} content=<truncated>`
        }
      ];
      const check = verifyIndependentAuditInTranscript(parentSteps, 2, { requiredScope: 'CODE', brainDir: tempRoot });
      assert.equal(check.invoked, true);
      assert.equal(check.verdict, 'RICHIEDE_FIX');
      assert.equal(check.matchedScope, 'CODE');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('preserves prior APPROVATO if a second auditor replies without verdict and keeps hook silent while auditor is pending', () => {
    const uuidOk = '88888888-8888-4888-8888-888888888888';
    const uuidNoise = '99999999-9999-4999-8999-999999999999';
    const twoAuditors = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Refactor core' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Check' } }] },
      { step_index: 4, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidOk }) },
      { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:04:00Z sender=${uuidOk} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` },
      { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Extra check' } }] },
      { step_index: 7, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidNoise }) },
      { step_index: 8, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T18:04:10Z sender=${uuidNoise} content=Nota informativa senza riga verdetto` }
    ];
    const check = verifyIndependentAuditInTranscript(twoAuditors, 2, { requiredScope: 'CODE' });
    assert.equal(check.verdict, 'APPROVATO');
    assert.equal(check.subagentId, uuidOk);

    // End-to-end hook check while Blind Diff Critic is pending (awaiting reactive wakeup)
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-blind-pending-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });
      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const appFile = join(repoDir, 'src', 'app.mjs');
      writeFileSync(appFile, 'export const a = 1;\n', 'utf-8');
      git(['add', 'src/app.mjs']);
      git(['commit', '-m', 'chore: init']);
      writeFileSync(appFile, 'export const a = (x) => eval(x);\n', 'utf-8');

      const pendingUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const pendingSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T19:10:00Z', content: 'Update app' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: appFile } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
        { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Check diff' } }] },
        { step_index: 7, type: 'GENERIC', content: JSON.stringify({ conversationId: pendingUuid }) }
      ];
      writeFileSync(transcriptFile, pendingSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      assert.equal(verifyIndependentAuditInTranscript(pendingSteps, 2, { requiredScope: 'CODE' }).pending, true);
      const hookOut = JSON.parse(
        spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-blind-pending',
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
            workspacePaths: [repoDir],
            transcriptPath: transcriptFile
          }),
          encoding: 'utf-8',
          env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir }
        }).stdout.trim()
      );
      assert.deepEqual(hookOut, {});
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('skips delivery gate inside new blind auditor subagent sessions and avoids double-blocking when anti-ricettoni covered all files', () => {
    for (const marker of ['Blind UX Auditor', 'Blind Skill Auditor', 'Blind Tone & Integrity Auditor', 'telemetry-chart-critic']) {
      const subagentSteps = [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: `Agisci come ${marker} in sola lettura` },
        { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'src/a.mjs' } }] }
      ];
      assert.equal(verifyTranscriptDeliveryGate(subagentSteps).skippedReason, 'subagent_session');
    }

    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-no-double-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      const agentsDir = join(tempRoot, 'agents');
      mkdirSync(join(repoDir, 'physics'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(join(agentsDir, 'anti-ricettoni.md'), '# stub\n', 'utf-8');

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const physFile = join(repoDir, 'physics', 'aero.mjs');
      writeFileSync(physFile, 'export const lift = (v) => v * v;\n', 'utf-8');
      git(['add', 'physics/aero.mjs']);
      git(['commit', '-m', 'chore: init physics']);

      const updated = Array.from({ length: 155 }, (_, i) => `export const c${i} = (x) => x + 0.37 * ${i + 1};`).join('\n') + '\n';
      writeFileSync(physFile, updated, 'utf-8');

      const uuidAr = '44444444-4444-4444-8444-444444444444';
      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const trSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T19:00:00Z', content: 'Aggiorna modello aerodinamico' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: physFile } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
        { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'anti-ricettoni', Role: 'Auditor', Prompt: 'POST-EDIT' } }] },
        { step_index: 7, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidAr }) },
        { step_index: 8, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T19:01:00Z sender=${uuidAr} content=ANTI_RICETTONI_VERDICT: PASS | MODE: POST-EDIT` }
      ];
      writeFileSync(transcriptFile, trSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      const hookRaw = spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-no-double',
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          workspacePaths: [repoDir],
          transcriptPath: transcriptFile
        }),
        encoding: 'utf-8',
        env: {
          ...process.env,
          ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
          ANTIGRAVITY_AGENTS_DIR: agentsDir,
          ANTIGRAVITY_FORCE_ANTI_RICETTONI: '1'
        }
      }).stdout.trim();
      assert.deepEqual(JSON.parse(hookRaw), {});
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('extracts blind verdict from send_message in child transcript and prefers scoped child verdict over unscoped truncated preview', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-child-msg-'));
    try {
      const brainDir = join(tempRoot, 'brain');
      const uuidMsg = '55555555-5555-4555-8555-555555555555';
      const uuidLegacy = '66666666-6666-4666-8666-666666666666';
      for (const id of [uuidMsg, uuidLegacy]) {
        mkdirSync(join(brainDir, id, '.system_generated', 'logs'), { recursive: true });
      }

      // Case A: child sends verdict via send_message tool call with empty PLANNER_RESPONSE.content
      const childStepsMsg = [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'System' },
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Audit diff' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content: '',
          tool_calls: [
            {
              name: 'send_message',
              args: { Recipient: 'parent-1', Message: 'BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE\nDetails here' }
            }
          ]
        }
      ];
      writeFileSync(
        join(brainDir, uuidMsg, '.system_generated', 'logs', 'transcript.jsonl'),
        childStepsMsg.map((s) => JSON.stringify(s)).join('\n') + '\n',
        'utf-8'
      );

      const parentMsgSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Update core' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit' } }] },
        { step_index: 5, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidMsg }) },
        {
          step_index: 6,
          type: 'SYSTEM_MESSAGE',
          truncated_fields: ['content'],
          content: `[Message] timestamp=2026-12-05T19:10:00Z sender=${uuidMsg} content=Truncated header without verdict...`
        }
      ];
      const resMsg = verifyIndependentAuditInTranscript(parentMsgSteps, 2, { requiredScope: 'CODE', brainDir });
      assert.equal(resMsg.verdict, 'RICHIEDE_FIX');
      assert.equal(resMsg.matchedScope, 'CODE');

      // Case B: truncated parent preview has unscoped APPROVATO, while child transcript has scoped RICHIEDE_FIX | SCOPE: TONE (wait -> SCOPE: UI vs CODE)
      // Actually use APPROVATO | SCOPE: CODE vs TONE to verify child record wins over unscoped legacyMatch
      const childStepsScoped = [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'System' },
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Audit diff' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: 'BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE\nFound bug.' }
      ];
      writeFileSync(
        join(brainDir, uuidLegacy, '.system_generated', 'logs', 'transcript.jsonl'),
        childStepsScoped.map((s) => JSON.stringify(s)).join('\n') + '\n',
        'utf-8'
      );
      const parentTruncatedSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Update core' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit' } }] },
        { step_index: 5, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidLegacy }) },
        {
          step_index: 6,
          type: 'SYSTEM_MESSAGE',
          truncated_fields: ['content'],
          content: `[Message] timestamp=2026-12-05T19:11:00Z sender=${uuidLegacy} content=BLIND_AUDIT_VERDICT: APPROVATO`
        }
      ];
      const resScoped = verifyIndependentAuditInTranscript(parentTruncatedSteps, 2, { requiredScope: 'CODE', brainDir });
      assert.equal(resScoped.verdict, 'RICHIEDE_FIX');
      assert.equal(resScoped.matchedScope, 'CODE');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('does not steal resultSteps[0] UUID from an ineligible subagent when eligible sibling resultStep is missing', () => {
    const uuidExplorer = '77777777-7777-4777-8777-777777777777';
    const steps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Refactor' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Explorer', Prompt: 'Read logs' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit diff' } }
        ]
      },
      { step_index: 5, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidExplorer }) }
    ];
    const res = verifyIndependentAuditInTranscript(steps, 2, { requiredScope: 'CODE' });
    assert.equal(res.invoked, false);
    assert.equal(res.subagentId, null);
  });

  it('tracks lastNonTestCommandStep for shell-only edits and blocks auditors invoked before the shell command', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-shell-edit-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const targetFile = join(repoDir, 'src', 'engine.mjs');
      writeFileSync(targetFile, 'export const run = () => 1;\n', 'utf-8');
      git(['add', 'src/engine.mjs']);
      git(['commit', '-m', 'chore: init']);

      const bigBody = Array.from({ length: 155 }, (_, i) => `export const f${i} = (x) => x + ${i};`).join('\n') + '\n';
      writeFileSync(targetFile, bigBody, 'utf-8');

      const uuidEarlyAuditor = '88888888-8888-4888-8888-888888888888';
      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const trSteps = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T19:20:00Z', content: 'Refactor engine via script' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit early' } }] },
        { step_index: 3, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidEarlyAuditor }) },
        { step_index: 4, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-05T19:21:00Z sender=${uuidEarlyAuditor} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` },
        { step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node scripts/gen-engine.mjs' } }] },
        { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
        { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
      ];
      writeFileSync(transcriptFile, trSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

      const gateVerdict = verifyTranscriptDeliveryGate(trSteps);
      assert.equal(gateVerdict.lastNonTestCommandStep, 5);

      const hookRaw = spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-shell-only-edit',
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          workspacePaths: [repoDir],
          transcriptPath: transcriptFile
        }),
        encoding: 'utf-8',
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir }
      }).stdout.trim();
      const hookOut = JSON.parse(hookRaw);
      assert.equal(hookOut.decision, 'continue');
      assert.match(hookOut.reason, /\[BLIND-AUDIT CODE\]/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('enforces MAX_BLIND_AUDIT_ROUNDS_PER_TURN (2 rounds), blocks no-edit rerolls, still enforces Stage 1 tests after Round 2 fixes, and resets on a new user turn', () => {
    assert.equal(MAX_BLIND_AUDIT_ROUNDS_PER_TURN, 2);
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-blind-2round-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });

      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const targetFile = join(repoDir, 'src', 'engine.mjs');
      writeFileSync(targetFile, 'export const run = () => 1;\n', 'utf-8');
      git(['add', 'src/engine.mjs']);
      git(['commit', '-m', 'chore: init']);

      const bigBody = Array.from({ length: 155 }, (_, i) => `export const f${i} = (x) => x + ${i};`).join('\n') + '\n';
      writeFileSync(targetFile, bigBody, 'utf-8');

      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const runHook = (steps, convId = 'conv-2round-cap') => {
        writeFileSync(transcriptFile, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');
        const out = spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: convId,
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
            workspacePaths: [repoDir],
            transcriptPath: transcriptFile
          }),
          encoding: 'utf-8',
          env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir }
        }).stdout.trim();
        return JSON.parse(out);
      };

      // Stop #1: Edit E1 + green npm test -> requests Blind Diff Critic (Round 1/2)
      const baseTurn = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T04:00:00Z', content: 'Refactor engine core' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: targetFile } }] },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
      ];
      const stop1 = runHook(baseTurn);
      assert.equal(stop1.decision, 'continue');
      assert.match(stop1.reason, /\[BLIND-AUDIT CODE\] \(Round 1\/2\)/);

      // Stop #2: Round 1 Blind Diff Critic returns RICHIEDE_FIX -> still blocks (1/2)
      const uuidR1 = '11111111-2222-4333-8444-555555555551';
      const afterR1 = [
        ...baseTurn,
        { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit R1' } }] },
        { step_index: 7, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidR1 }) },
        { step_index: 8, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-10T04:01:00Z sender=${uuidR1} content=BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE` }
      ];
      const checkR1 = verifyIndependentAuditInTranscript(afterR1, 2, { requiredScope: 'CODE' });
      assert.equal(checkR1.completedRoundsInTurn, 1);
      assert.equal(checkR1.maxRoundsReached, false);
      assert.equal(checkR1.verdict, 'RICHIEDE_FIX');

      const stop2 = runHook(afterR1);
      assert.equal(stop2.decision, 'continue');
      assert.match(stop2.reason, /\[BLIND-AUDIT RICHIEDE_FIX\] \(Round 1\/2\)/);

      // No-edit reroll spoof: read-only commands (including common inspection commands like Get-Content, rg, node -e)
      // + 2nd Blind Diff Critic APPROVATO without editing MUST NOT increment round count or clear RICHIEDE_FIX
      const uuidReroll = '11111111-2222-4333-8444-555555555599';
      const rerollSteps = [
        ...afterR1,
        { step_index: 9, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'Get-Content src/engine.mjs; rg "f0" src/engine.mjs; node -e "console.log(1)"' } }] },
        { step_index: 10, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
        { step_index: 11, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit reroll' } }] },
        { step_index: 12, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidReroll }) },
        { step_index: 13, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-10T04:01:30Z sender=${uuidReroll} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` }
      ];
      const checkReroll = verifyIndependentAuditInTranscript(rerollSteps, 2, { requiredScope: 'CODE' });
      assert.equal(checkReroll.completedRoundsInTurn, 1);
      assert.equal(checkReroll.maxRoundsReached, false);
      assert.equal(checkReroll.verdict, 'RICHIEDE_FIX');

      // Compound or redirected mutations (e.g. git diff > out.mjs, Get-Content; Set-Content, rm -f validate.mjs) DO count as mutations between rounds
      for (const mutCmd of [
        'git diff > out.mjs',
        'Get-Content src/engine.mjs; Set-Content src/engine.mjs "x"',
        'git status && node scripts/mutate.mjs',
        'rm -f validate.mjs'
      ]) {
        const mutSteps = [
          ...afterR1,
          { step_index: 9, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: mutCmd } }] },
          { step_index: 10, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
          { step_index: 11, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit after cmd' } }] },
          { step_index: 12, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidReroll }) },
          { step_index: 13, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-10T04:01:30Z sender=${uuidReroll} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` }
        ];
        const checkMut = verifyIndependentAuditInTranscript(mutSteps, 2, { requiredScope: 'CODE' });
        assert.equal(checkMut.completedRoundsInTurn, 2, `Expected mutation detection for: ${mutCmd}`);
      }

      // Pre-edit auditor before E1 MUST NOT burn Round 1 on the post-edit Round 1 RICHIEDE_FIX
      const uuidPreEdit = '11111111-2222-4333-8444-555555555500';
      const preEditBeforeR1 = [
        { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T04:00:00Z', content: 'Refactor engine core' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Pre-edit check' } }] },
        { step_index: 3, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidPreEdit }) },
        { step_index: 4, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-10T04:00:10Z sender=${uuidPreEdit} content=BLIND_AUDIT_VERDICT: APPROVATO | SCOPE: CODE` },
        { step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: targetFile } }] },
        { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
      ];
      assert.equal(verifyIndependentAuditInTranscript(preEditBeforeR1, 5, { requiredScope: 'CODE' }).completedRoundsInTurn, 0);
      const preEditWithPostR1 = [
        ...preEditBeforeR1,
        { step_index: 9, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Post-edit R1' } }] },
        { step_index: 10, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidR1 }) },
        { step_index: 11, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-10T04:00:30Z sender=${uuidR1} content=BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE` }
      ];
      const checkPrePlusPost = verifyIndependentAuditInTranscript(preEditWithPostR1, 5, { requiredScope: 'CODE' });
      assert.equal(checkPrePlusPost.completedRoundsInTurn, 1);
      assert.equal(checkPrePlusPost.maxRoundsReached, false);
      assert.equal(checkPrePlusPost.verdict, 'RICHIEDE_FIX');
      const stopPrePlusPost = runHook(preEditWithPostR1, 'conv-pre-edit-plus-r1');
      assert.equal(stopPrePlusPost.decision, 'continue');
      assert.match(stopPrePlusPost.reason, /\[BLIND-AUDIT RICHIEDE_FIX\] \(Round 1\/2\)/);

      // Genuine Round 2: Edit E2 + green npm test + Round 2 Blind Diff Critic returning RICHIEDE_FIX -> hits cap (2/2)
      const uuidR2 = '11111111-2222-4333-8444-555555555552';
      const afterR2 = [
        ...afterR1,
        { step_index: 9, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: targetFile } }] },
        { step_index: 10, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 11, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 12, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
        { step_index: 13, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit R2' } }] },
        { step_index: 14, type: 'GENERIC', content: JSON.stringify({ conversationId: uuidR2 }) },
        { step_index: 15, type: 'SYSTEM_MESSAGE', content: `[Message] timestamp=2026-12-10T04:02:00Z sender=${uuidR2} content=BLIND_AUDIT_VERDICT: RICHIEDE_FIX | SCOPE: CODE` }
      ];
      const checkR2 = verifyIndependentAuditInTranscript(afterR2, 9, { requiredScope: 'CODE' });
      assert.equal(checkR2.completedRoundsInTurn, 2);
      assert.equal(checkR2.maxRoundsReached, true);
      assert.equal(checkR2.verdict, 'RICHIEDE_FIX');

      // Path A: Immediate delivery with residual notes is allowed once 2 rounds completed and Stage 1 tests passed
      assert.deepEqual(runHook(afterR2), {});

      // Path B: Post-Round-2 code fix E3 without re-running tests MUST STILL trigger Stage 1 block
      const afterR2FixNoTests = [
        ...afterR2,
        { step_index: 16, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: targetFile } }] },
        { step_index: 17, type: 'GENERIC', status: 'DONE', content: 'OK' }
      ];
      const stopPathB = runHook(afterR2FixNoTests);
      assert.equal(stopPathB.decision, 'continue');
      assert.match(stopPathB.reason, /\[DELIVERY-GATE\]/);

      // Path B2: Once tests pass after E3, delivery unlocks WITHOUT demanding a 3rd Blind Diff Critic
      const afterR2FixWithTests = [
        ...afterR2FixNoTests,
        { step_index: 18, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 19, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
      ];
      assert.deepEqual(runHook(afterR2FixWithTests), {});

      // New explicit user turn resets completedRoundsInTurn to 0
      const newTurnSteps = [
        ...afterR2FixWithTests,
        { step_index: 20, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T04:05:00Z', content: 'Refactor second module' },
        { step_index: 21, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: targetFile } }] },
        { step_index: 22, type: 'GENERIC', status: 'DONE', content: 'OK' },
        { step_index: 23, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 24, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
      ];
      const checkNewTurn = verifyIndependentAuditInTranscript(newTurnSteps, 21, { requiredScope: 'CODE' });
      assert.equal(checkNewTurn.completedRoundsInTurn, 0);
      assert.equal(checkNewTurn.maxRoundsReached, false);
      assert.equal(checkNewTurn.invoked, false);

      const stopNewTurn = runHook(newTurnSteps);
      assert.equal(stopNewTurn.decision, 'continue');
      assert.match(stopNewTurn.reason, /\[BLIND-AUDIT CODE\] \(Round 1\/2\)/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('clears pending subagent state in verifyTranscriptDeliveryGate and verifyIndependentAuditInTranscript when manage_subagents kills a stalled critic', () => {
    const stalledUuid = 'deadbeef-dead-4bee-8bee-deadbeef0001';
    const extraUuid = 'deadbeef-dead-4bee-8bee-deadbeef0002';
    const killByIdSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Audit core' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'src/engine.mjs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' },
      { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit' } }] },
      { step_index: 7, type: 'GENERIC', content: JSON.stringify({ conversationId: stalledUuid }) },
      { step_index: 8, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [stalledUuid] } }] },
      { step_index: 9, type: 'GENERIC', status: 'DONE', content: 'Killed.' }
    ];

    const gateKill = verifyTranscriptDeliveryGate(killByIdSteps);
    assert.equal(gateKill.skippedReason, null);
    assert.equal(gateKill.ok, true);

    const auditKill = verifyIndependentAuditInTranscript(killByIdSteps, 2, { requiredScope: 'CODE' });
    assert.equal(auditKill.pending, false);
    assert.equal(auditKill.completedRoundsInTurn, 0);

    const killAllSteps = [
      ...killByIdSteps.slice(0, 7),
      { step_index: 8, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Blind Diff Critic', Prompt: 'Audit 2' } }] },
      { step_index: 9, type: 'GENERIC', content: JSON.stringify({ conversationId: extraUuid }) },
      { step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill_all' } }] },
      { step_index: 11, type: 'GENERIC', status: 'DONE', content: 'All killed.' }
    ];
    const gateKillAll = verifyTranscriptDeliveryGate(killAllSteps);
    assert.equal(gateKillAll.skippedReason, null);
    assert.equal(gateKillAll.ok, true);

    const auditKillAll = verifyIndependentAuditInTranscript(killAllSteps, 2, { requiredScope: 'CODE' });
    assert.equal(auditKillAll.pending, false);
    assert.equal(auditKillAll.invoked, false);
    assert.equal(auditKillAll.subagentId, null);
    assert.equal(auditKillAll.completedRoundsInTurn, 0);
    assert.equal(auditKillAll.killedPostEditCount, 2);

    // End-to-end Stop hook check: Stop #1 requests critic -> critic hangs and is killed via manage_subagents -> Stop #2 still requests replacement critic (and retries once)
    const tempRoot = mkdtempSync(join(tmpdir(), 'ag-kill-e2e-'));
    try {
      const repoDir = join(tempRoot, 'repo');
      const analyticsDir = join(tempRoot, 'analytics');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      mkdirSync(analyticsDir, { recursive: true });
      const git = (args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      git(['init']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      const appFile = join(repoDir, 'src', 'engine.mjs');
      writeFileSync(appFile, 'export const a = 1;\n', 'utf-8');
      git(['add', 'src/engine.mjs']);
      git(['commit', '-m', 'chore: init']);
      writeFileSync(appFile, Array.from({ length: 155 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n', 'utf-8');

      const transcriptFile = join(tempRoot, 'transcript.jsonl');
      const runHookSteps = (steps) => {
        writeFileSync(transcriptFile, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');
        return JSON.parse(
          spawnSync(process.execPath, [DELIVERY_HOOK_SCRIPT], {
            input: JSON.stringify({
              conversationId: 'conv-kill-e2e',
              terminationReason: 'NO_TOOL_CALL',
              fullyIdle: true,
              workspacePaths: [repoDir],
              transcriptPath: transcriptFile
            }),
            encoding: 'utf-8',
            env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir }
          }).stdout.trim()
        );
      };

      const preSpawn = killByIdSteps.slice(0, 5);
      const stop1 = runHookSteps(preSpawn);
      assert.equal(stop1.decision, 'continue');
      assert.match(stop1.reason, /\[BLIND-AUDIT CODE\] \(Round 1\/2\)/);

      const stopAfterKill = runHookSteps(killByIdSteps);
      assert.equal(stopAfterKill.decision, 'continue');
      assert.match(stopAfterKill.reason, /\[BLIND-AUDIT CODE\] \(Round 1\/2\)/);

      // Stopping a third time with zero further action respects the 1-retry stage breaker
      assert.deepEqual(runHookSteps(killByIdSteps), {});
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('requires >= 4 files or >= 150 changed lines (or UNSAFE_SINK) for independent blind audit', () => {
    const threeFiles100Lines = [
      'diff --git a/src/a.mjs b/src/a.mjs',
      '--- a/src/a.mjs',
      '+++ b/src/a.mjs',
      '@@ -1,1 +1,34 @@',
      ...Array.from({ length: 34 }, (_, i) => `+export const a${i} = ${i};`),
      'diff --git a/src/b.mjs b/src/b.mjs',
      '--- a/src/b.mjs',
      '+++ b/src/b.mjs',
      '@@ -1,1 +1,33 @@',
      ...Array.from({ length: 33 }, (_, i) => `+export const b${i} = ${i};`),
      'diff --git a/src/c.mjs b/src/c.mjs',
      '--- a/src/c.mjs',
      '+++ b/src/c.mjs',
      '@@ -1,1 +1,33 @@',
      ...Array.from({ length: 33 }, (_, i) => `+export const c${i} = ${i};`)
    ].join('\n');
    const need3 = evaluateIndependentAuditNeed(analyzeGitDiffForReview(threeFiles100Lines), {
      userPromptText: 'Aggiorna tre moduli'
    });
    assert.equal(need3.prodAndUiFiles.length, 3);
    assert.equal(need3.prodAndUiChangedLines, 100);
    assert.equal(need3.requiresIndependentAudit, false);

    const fourFilesSmall = [
      'diff --git a/src/a.mjs b/src/a.mjs',
      '--- a/src/a.mjs',
      '+++ b/src/a.mjs',
      '@@ -1,1 +1,2 @@',
      '+export const a = 1;',
      'diff --git a/src/b.mjs b/src/b.mjs',
      '--- a/src/b.mjs',
      '+++ b/src/b.mjs',
      '@@ -1,1 +1,2 @@',
      '+export const b = 2;',
      'diff --git a/src/c.mjs b/src/c.mjs',
      '--- a/src/c.mjs',
      '+++ b/src/c.mjs',
      '@@ -1,1 +1,2 @@',
      '+export const c = 3;',
      'diff --git a/src/d.mjs b/src/d.mjs',
      '--- a/src/d.mjs',
      '+++ b/src/d.mjs',
      '@@ -1,1 +1,2 @@',
      '+export const d = 4;'
    ].join('\n');
    assert.equal(
      evaluateIndependentAuditNeed(analyzeGitDiffForReview(fourFilesSmall), {
        userPromptText: 'Aggiorna quattro moduli'
      }).requiresIndependentAudit,
      true
    );

    const oneFile150Lines = [
      'diff --git a/src/big.mjs b/src/big.mjs',
      '--- a/src/big.mjs',
      '+++ b/src/big.mjs',
      '@@ -1,1 +1,150 @@',
      ...Array.from({ length: 150 }, (_, i) => `+export const x${i} = ${i};`)
    ].join('\n');
    assert.equal(
      evaluateIndependentAuditNeed(analyzeGitDiffForReview(oneFile150Lines), {
        userPromptText: 'Aggiungi modulo ampio'
      }).requiresIndependentAudit,
      true
    );
  });

  it('accepts passing custom CDP scripts emitting geometry telemetry for Stage 1 UI verification, while rejecting non-telemetry or failing runs', () => {
    const baseUiSteps = [
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Aggiungi link' },
      { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'ui/views/spot.js' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.' }
    ];

    const passingCustomProbe = verifyTranscriptDeliveryGate([
      ...baseUiSteps,
      { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node scratch/verify-links-cdp.mjs' } }] },
      { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n{"viewport":"360x800","violations":0,"overflowX":0}' }
    ]);
    assert.equal(passingCustomProbe.ok, true);

    const noTelemetryProbe = verifyTranscriptDeliveryGate([
      ...baseUiSteps,
      { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node scratch/verify-links-cdp.mjs' } }] },
      { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\ndone' }
    ]);
    assert.equal(noTelemetryProbe.ok, false);

    const failedTelemetryProbe = verifyTranscriptDeliveryGate([
      ...baseUiSteps,
      { step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node scratch/verify-links-cdp.mjs' } }] },
      { step_index: 7, type: 'GENERIC', status: 'ERROR', content: 'Command exited with code 1.\n{"viewport":"360x800","violations":2}' }
    ]);
    assert.equal(failedTelemetryProbe.ok, false);
  });
});
