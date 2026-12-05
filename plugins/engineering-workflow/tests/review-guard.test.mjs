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
  discoverRepositoryTestFiles,
  extractEditOperations,
  isTestFilePath,
  resolveTurnCommandOutcomes,
  validateSmokeFlowConfig,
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
});
