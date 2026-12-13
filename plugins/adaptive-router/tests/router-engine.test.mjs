import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  PROMPT_ARCHETYPES,
  applyOfficialDocsCalibration,
  classifyPromptRoute,
  cleanPollutedModelRegistry,
  clearProviderQuotaExhaustion,
  createDefaultCapabilityRegistry,
  detectOrchestratorContext,
  discoverCapabilitiesFromTranscript,
  evaluateMixedSessionOrchestratorHint,
  evaluateProviderQuotaPools,
  evaluateUiModelAlignment,
  extractExplicitReasoningMode,
  extractLatestTurnSettingsChange,
  extractModelBaseFamily,
  extractModelProvider,
  extractPreToolCallFromPayload,
  formatHumanModelLabel,
  importSwarmModelsCatalog,
  inferModeCapability,
  inferModelCapability,
  isQuotaExhaustionError,
  normalizeCanonicalModelId,
  normalizeProviderFilter,
  normalizeRoleClass,
  recordProviderQuotaExhaustion,
  resolveActiveUiModelFromTranscript,
  resolveLutRoute,
  resolvePreToolSubagentRouting,
  resolveRuntimeModelSlug,
  resolveSafeSubagentModel,
  sanitizeModelSelectionName
} from '../core/router-engine.mjs';
import { probeBuiltinChecksumDrift, scanBrainForCapabilities } from '../scripts/model-router.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = join(__dirname, '..', 'scripts', 'model-router.mjs');
const PRE_HOOK_SCRIPT = join(__dirname, '..', 'scripts', 'router-pre-hook.mjs');
const PRE_TOOL_HOOK_SCRIPT = join(__dirname, '..', 'scripts', 'router-pre-tool-hook.mjs');

describe('Adaptive Model & Effort Router Engine', () => {
  it('routes LOW, MEDIUM, and HIGH prompts with 100% accuracy across 20 benchmark cases', () => {
    const dataset = [
      // LOW (6 cases)
      { expected: 'LOW', model: 'flash_lite', effort: 'low', prompt: 'esegui i test' },
      { expected: 'LOW', model: 'flash_lite', effort: 'low', prompt: 'correggi il typo nel titolo di README.md' },
      { expected: 'LOW', model: 'flash_lite', effort: 'low', prompt: 'dove si trova il file validate.mjs?' },
      { expected: 'LOW', model: 'flash_lite', effort: 'low', prompt: '/memory-sync' },
      { expected: 'LOW', model: 'flash_lite', effort: 'low', prompt: 'rinomina la variabile maxT in maxTracks' },
      { expected: 'LOW', model: 'flash_lite', effort: 'low', prompt: 'aggiorna la versione a 1.2.1' },

      // MEDIUM (6 cases)
      {
        expected: 'MEDIUM',
        model: 'flash',
        effort: 'medium',
        prompt: "/how-its-made come funziona il calcolo dell'ETA in collector.mjs?"
      },
      {
        expected: 'MEDIUM',
        model: 'flash',
        effort: 'medium',
        prompt: 'spiegami il flusso di validazione del frontmatter YAML in scripts/validate.mjs'
      },
      {
        expected: 'MEDIUM',
        model: 'flash',
        effort: 'medium',
        prompt: 'aggiungi un test unitario per normalizePromptText quando riceve null o booleani'
      },
      {
        expected: 'MEDIUM',
        model: 'flash',
        effort: 'medium',
        prompt: 'gestisci il caso di file vuoto in parseTranscriptContent restituendo 0 token'
      },
      {
        expected: 'MEDIUM',
        model: 'flash',
        effort: 'medium',
        prompt: 'estendi il parser CLI di triage.mjs per supportare il flag --json'
      },
      {
        expected: 'MEDIUM',
        model: 'flash',
        effort: 'medium',
        prompt: 'correggi il bug sul path con spazi nella funzione normalizePath di bench.mjs'
      },

      // HIGH (8 cases, including readonly-start and micro-edit keyword edge cases)
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          'progetta un nuovo plugin per selezionare in base al prompt il miglior modello AI e il livello High/Medium/Low bilanciando UX, latenza e casi limite'
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          "rifattorizza l'architettura di sincronizzazione tra sync-to-global.mjs, eta-injector.mjs e validate.mjs per evitare race condition su Windows"
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          'come conviene strutturare il sistema di auto-apprendimento continuo tra session-miner, mapek e pattern-harvester riducendo i falsi positivi?'
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          'analizza il problema di regressione multi-file per cui i subagent vengono contati come sessioni umane in governor-hook.mjs e session-backfill.mjs'
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          'fai un piano per ottimizzare il consumo di token su tutte le regole e skill del repository mantenendo la compatibilità con il validatore'
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          "valuta i pro e contro tra usare Connect-RPC locale o un hook PreInvocation per modulare l'effort del modello nell'interfaccia utente"
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          "Come mai il parser va in race condition con la cache sulla vista mobile e quale strategia conviene per risolvere l'errore?"
      },
      {
        expected: 'HIGH',
        model: 'pro',
        effort: 'high',
        prompt:
          'Esegui la rifattorizzazione del motore core, rinomina le API nei plugin e ottimizza il fallback della cache sulla dashboard'
      }
    ];

    for (const item of dataset) {
      const res = classifyPromptRoute(item.prompt);
      assert.equal(res.tier, item.expected, `Failed tier on prompt: "${item.prompt}" (got ${res.tier})`);
      assert.equal(res.subagentModel, item.model, `Failed model on prompt: "${item.prompt}"`);
      assert.equal(res.effort, item.effort, `Failed effort on prompt: "${item.prompt}"`);
    }
  });

  it('infers capabilities of future unknown models and effort modes at day zero', () => {
    const ultra = inferModelCapability('Gemini 4.0 Ultra Thinking');
    assert.equal(ultra.tier, 'HIGH');
    assert.equal(ultra.effort, 'high');
    assert.equal(ultra.confidence, 'lexical');

    const haiku = inferModelCapability('Claude 5 Haiku Instant');
    assert.equal(haiku.tier, 'LOW');
    assert.equal(haiku.effort, 'low');
    assert.equal(haiku.confidence, 'lexical');

    const sonnet = inferModelCapability('Claude 4.5 Sonnet Standard');
    assert.equal(sonnet.tier, 'MEDIUM');
    assert.equal(sonnet.effort, 'medium');

    const opaque = inferModelCapability('Project-Nebula-X9');
    assert.equal(opaque.tier, 'MEDIUM');
    assert.equal(opaque.confidence, 'fallback');

    assert.equal(inferModeCapability('Ultra-Deep Reasoning').mappedTier, 'HIGH');
    assert.equal(inferModeCapability('Minimal Instant').mappedTier, 'LOW');
    assert.equal(inferModeCapability('Adaptive Auto').mappedTier, 'MEDIUM');
  });

  it('empirically recalibrates an opaque model once >= 5 samples are collected', () => {
    // Initially opaque codename -> MEDIUM fallback
    const initial = inferModelCapability('Nebula-V2', { samples: 2, avgDurationMs: 68000, avgOutputTokens: 2500 });
    assert.equal(initial.tier, 'MEDIUM');
    assert.equal(initial.confidence, 'fallback');

    // After 5 samples showing deep reasoning duration (68s) -> promoted to HIGH
    const calibratedHigh = inferModelCapability('Nebula-V2', {
      samples: 5,
      avgDurationMs: 68000,
      avgOutputTokens: 2500,
      errorRate: 0
    });
    assert.equal(calibratedHigh.tier, 'HIGH');
    assert.equal(calibratedHigh.confidence, 'empirical');

    // Fast model (< 18s, low tokens, low error rate) after 6 samples -> calibrated to LOW
    const calibratedLow = inferModelCapability('Nebula-Sprinter', {
      samples: 6,
      avgDurationMs: 11000,
      avgOutputTokens: 320,
      errorRate: 0.01
    });
    assert.equal(calibratedLow.tier, 'LOW');
    assert.equal(calibratedLow.confidence, 'empirical');
  });

  it('auto-discovers new models and modes from transcript <USER_SETTINGS_CHANGE> and PLANNER_RESPONSE', () => {
    const sampleTranscript = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-11-07T12:00:00.000Z',
        content:
          '<USER_SETTINGS_CHANGE>\nChanged `Model Selection` from `Gemini 2.5 Flash` to `Gemini 4.0 Ultra`.\nChanged `Thinking Level` from `Medium` to `Extended Max`.\n</USER_SETTINGS_CHANGE>\n<USER_REQUEST>Progetta il nuovo archivio</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        model: 'claude-5-haiku-mini',
        output_tokens: 280,
        created_at: '2026-11-07T12:00:12.000Z',
        tool_calls: [{ name: 'view_file' }]
      })
    ].join('\n');

    const res = discoverCapabilitiesFromTranscript(sampleTranscript);
    assert.ok(res.newlyDiscoveredModels.includes('Gemini 4.0 Ultra'));
    assert.ok(res.newlyDiscoveredModels.includes('claude-5-haiku-mini'));
    assert.ok(res.newlyDiscoveredModes.includes('Extended Max'));

    assert.equal(res.registry.models['gemini 4.0 ultra'].tier, 'HIGH');
    assert.equal(res.registry.models['claude-5-haiku-mini'].tier, 'LOW');
    assert.equal(res.registry.effortModes['extended max'].mappedTier, 'HIGH');
  });

  it('applies circuit-breaker fallback to inherit when a subagent tier is deprecated', () => {
    const reg = createDefaultCapabilityRegistry();
    assert.equal(resolveSafeSubagentModel('LOW', reg), 'flash_lite');

    reg.subagentTiers.flash_lite.status = 'deprecated';
    assert.equal(resolveSafeSubagentModel('LOW', reg), 'inherit');
  });

  it('detects UI model overprovisioning and underprovisioning mismatches', () => {
    const over = evaluateUiModelAlignment('LOW', 'Gemini 3.0 Ultra Pro');
    assert.equal(over.mismatchType, 'OVERPROVISIONED_UI_MODEL');
    assert.equal(over.uiModelTier, 'HIGH');

    const under = evaluateUiModelAlignment('HIGH', 'Claude 4 Haiku Mini');
    assert.equal(under.mismatchType, 'UNDERPROVISIONED_UI_MODEL');
    assert.equal(under.uiModelTier, 'LOW');

    const aligned = evaluateUiModelAlignment('MEDIUM', 'Gemini 2.5 Flash');
    assert.equal(aligned.mismatchType, 'NONE');
  });

  it('scans a brain directory end-to-end and executes CLI commands cleanly', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-test-'));
    try {
      const brainDir = join(tmpRoot, 'brain');
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      const convLogDir = join(brainDir, 'conv-123', '.system_generated', 'logs');
      mkdirSync(convLogDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });

      writeFileSync(join(builtinDir, '.checksum'), 'sha256-future-v99\n', 'utf-8');
      writeFileSync(
        join(convLogDir, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-11-07T12:10:00.000Z',
          content:
            '<USER_SETTINGS_CHANGE>Changed `Model Selection` from `Default` to `Gemini 5.0 Deep Reasoner`.</USER_SETTINGS_CHANGE><USER_REQUEST>Test</USER_REQUEST>'
        }) + '\n',
        'utf-8'
      );

      const scanRes = scanBrainForCapabilities({ brainDir, analyticsDir, builtinDir });
      assert.equal(scanRes.scannedTranscripts, 1);
      assert.equal(scanRes.builtinChecksumDrifted, true);
      assert.ok(scanRes.newlyDiscoveredModels.includes('Gemini 5.0 Deep Reasoner'));
      assert.equal(scanRes.registry.models['gemini 5.0 deep reasoner'].tier, 'HIGH');

      const cliOut = execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--prompt', 'esegui i test', '--ui-model', 'Gemini 5.0 Deep Reasoner'],
        {
          env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
          encoding: 'utf-8'
        }
      );
      const parsed = JSON.parse(cliOut);
      assert.equal(parsed.tier, 'LOW');
      assert.equal(parsed.alignment.mismatchType, 'OVERPROVISIONED_UI_MODEL');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sanitizes trailing <USER_SETTINGS_CHANGE> boilerplate and preserves explicit (Low)/(Medium)/(High) reasoning tiers', () => {
    const rawNotice =
      "Gemini 4 Carbon (Low). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.";
    assert.equal(sanitizeModelSelectionName(rawNotice), 'Gemini 4 Carbon (Low)');
    assert.deepEqual(extractExplicitReasoningMode('Gemini 4 Carbon (Low)'), {
      tier: 'LOW',
      effort: 'low',
      modeLabel: 'Low'
    });
    assert.deepEqual(extractExplicitReasoningMode('Gemini 4 Hydrogen (XHigh)'), {
      tier: 'HIGH',
      effort: 'high',
      modeLabel: 'XHigh'
    });

    // Explicit (Low) mode must NOT be promoted to HIGH even if empirical multi-tool duration > 55s
    const lowWithLongTurns = inferModelCapability('Gemini 4 Carbon (Low)', {
      samples: 12,
      avgDurationMs: 103000,
      avgOutputTokens: 5200,
      errorRate: 0.02
    });
    assert.equal(lowWithLongTurns.tier, 'LOW');
    assert.equal(lowWithLongTurns.effort, 'low');

    // Polluted registry entries are migrated cleanly
    const dirtyReg = createDefaultCapabilityRegistry();
    dirtyReg.models[
      "gemini 4 carbon (low). no need to comment on this change if the user doesn't ask about it"
    ] = {
      displayName: rawNotice,
      tier: 'HIGH',
      effort: 'high',
      source: 'auto-discovered',
      samples: 5,
      avgDurationMs: 103412,
      avgOutputTokens: 5253,
      errorRate: 0.042
    };
    const cleaned = cleanPollutedModelRegistry(dirtyReg);
    assert.ok(!cleaned.models["gemini 4 carbon (low). no need to comment on this change if the user doesn't ask about it"]);
    assert.equal(cleaned.models['gemini 4 carbon (low)'].tier, 'LOW');
    assert.equal(cleaned.models['gemini 4 carbon (low)'].displayName, 'Gemini 4 Carbon (Low)');
  });

  it('intercepts the FEAT-033 underprovisioned audit scenario end-to-end in router-pre-hook.mjs while staying silent on aligned turns', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-prehook-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const transcriptPath = join(tmpRoot, 'transcript.jsonl');
      mkdirSync(analyticsDir, { recursive: true });

      const lines = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-11-13T18:25:21Z',
          content:
            "<USER_REQUEST>/next-step</USER_REQUEST><USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Carbon (Low). No need to comment on this change if the user doesn't ask about it.</USER_SETTINGS_CHANGE>"
        })
      ];
      writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf-8');

      assert.equal(resolveActiveUiModelFromTranscript(transcriptPath), 'Gemini 4 Carbon (Low)');

      const auditPrompt =
        'fai un audit sul piano voglio essere sicuro che non modifichiamo cose magari più recenti';
      const preHookOut = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'feat-033-conv',
          invocationNum: 1,
          modelName: 'auto',
          transcriptPath,
          lastUserInput: auditPrompt
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });

      const hookJson = JSON.parse(preHookOut);
      assert.ok(Array.isArray(hookJson.injectSteps), 'Expected injectSteps on UNDERPROVISIONED_UI_MODEL');
      assert.match(
        hookJson.injectSteps[0].systemMessage.systemMessage,
        /UNDERPROVISIONED_UI_MODEL/
      );
      assert.match(
        hookJson.injectSteps[0].systemMessage.systemMessage,
        /Gemini 4 Carbon \(Low\)/
      );

      // Aligned LOW turn ("esegui i test") on Low mode -> silent {}
      const alignedOut = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'feat-033-conv',
          invocationNum: 1,
          modelName: 'auto',
          transcriptPath,
          lastUserInput: 'esegui i test'
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });
      assert.deepEqual(JSON.parse(alignedOut), {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tracks PreInvocation contract hash across builtin .checksum updates and emits a one-time notice when the hook contract changes', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-harness-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      const hooksDocDir = join(builtinDir, 'skills', 'agy-customizations', 'docs');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(hooksDocDir, { recursive: true });

      const hooksV1 = [
        '# Lifecycle Hooks',
        '### 4. `PreInvocation` Contract',
        'Output: `injectSteps` and `terminationBehavior`.',
        '### 5. `PostInvocation` Contract'
      ].join('\n');
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1\n', 'utf-8');
      writeFileSync(join(hooksDocDir, 'hooks.md'), hooksV1, 'utf-8');

      const reg = createDefaultCapabilityRegistry();
      const firstProbe = probeBuiltinChecksumDrift(reg, builtinDir);
      assert.equal(firstProbe.drifted, true);
      assert.equal(Boolean(reg.pendingHarnessUpgradeNotice), false);

      // Routine checksum bump WITHOUT PreInvocation contract change -> no false-positive alert
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v2\n', 'utf-8');
      const secondProbe = probeBuiltinChecksumDrift(reg, builtinDir);
      assert.equal(secondProbe.drifted, true);
      assert.equal(secondProbe.contractChanged, false);
      assert.equal(Boolean(reg.pendingHarnessUpgradeNotice), false);

      // Checksum bump WITH PreInvocation contract change (e.g. modelOverride added!) -> triggers one-time notice
      const hooksV3 = [
        '# Lifecycle Hooks',
        '### 4. `PreInvocation` Contract',
        'Output: `injectSteps`, `terminationBehavior`, and `modelOverride` (`thinkingLevel`).',
        '### 5. `PostInvocation` Contract'
      ].join('\n');
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v3\n', 'utf-8');
      writeFileSync(join(hooksDocDir, 'hooks.md'), hooksV3, 'utf-8');

      const thirdProbe = probeBuiltinChecksumDrift(reg, builtinDir);
      assert.equal(thirdProbe.drifted, true);
      assert.equal(thirdProbe.contractChanged, true);
      assert.equal(thirdProbe.preInvocationModelOverrideSupported, true);
      assert.ok(reg.pendingHarnessUpgradeNotice);
      writeFileSync(
        join(analyticsDir, 'model-capabilities.json'),
        JSON.stringify(reg, null, 2) + '\n',
        'utf-8'
      );

      // First PreInvocation turn surfaces the harness update notice once
      const firstTurnOut = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-upgrade',
          invocationNum: 1,
          modelName: 'Gemini 4 Carbon (Medium)',
          lastUserInput: 'dove si trova validate.mjs?'
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });
      const firstTurnJson = JSON.parse(firstTurnOut);
      assert.ok(Array.isArray(firstTurnJson.injectSteps));
      assert.match(firstTurnJson.injectSteps[0].systemMessage.systemMessage, /HARNESS_CONTRACT_UPDATED/);

      // Second PreInvocation turn stays silent (already notified)
      const secondTurnOut = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-upgrade',
          invocationNum: 1,
          modelName: 'Gemini 4 Carbon (Medium)',
          lastUserInput: 'dove si trova validate.mjs?'
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });
      assert.deepEqual(JSON.parse(secondTurnOut), {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes canonical model IDs, formats human labels, and emits immediate inline user_markdown on model or mode changes', () => {
    assert.equal(
      normalizeCanonicalModelId('Gemini 4 Carbon (Medium)'),
      normalizeCanonicalModelId('gemini-4-carbon-medium')
    );
    assert.equal(
      normalizeCanonicalModelId('Claude Sonnet 5.5 (High)'),
      normalizeCanonicalModelId('claude-sonnet-5-5-high')
    );
    assert.equal(
      normalizeCanonicalModelId('Gemini 3.8 Flash (Low)'),
      normalizeCanonicalModelId('gemini-3.8-flash-low')
    );
    assert.equal(formatHumanModelLabel('gemini-4-carbon-medium'), 'Gemini 4 Carbon (Medium)');
    assert.equal(formatHumanModelLabel('claude-opus-5-5-high'), 'Claude Opus 5.5 (High)');
    assert.equal(formatHumanModelLabel('gemini-4-hydrogen-xhigh'), 'Gemini 4 Hydrogen (XHigh)');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-notify-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const transcriptPath = join(tmpRoot, 'transcript.jsonl');
      mkdirSync(analyticsDir, { recursive: true });

      // Turn 1: starts quietly with default model (no <USER_SETTINGS_CHANGE>) -> silent {}
      writeFileSync(
        transcriptPath,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>esegui i test</USER_REQUEST>'
        }) + '\n',
        'utf-8'
      );
      assert.equal(extractLatestTurnSettingsChange(transcriptPath), null);

      const t1Out = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-notify',
          invocationNum: 1,
          modelName: 'gemini-4-carbon-low',
          transcriptPath,
          lastUserInput: 'esegui i test'
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });
      assert.deepEqual(JSON.parse(t1Out), {});

      // Mid-turn or next-turn switch from Low to High (even on invocationNum: 2) -> immediate user_markdown!
      const t2Out = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-notify',
          invocationNum: 2,
          modelName: 'gemini-4-carbon-high',
          transcriptPath,
          lastUserInput: 'esegui i test'
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });
      const t2Json = JSON.parse(t2Out);
      assert.ok(Array.isArray(t2Json.injectSteps));
      assert.equal(t2Json.injectSteps[0].systemMessage.systemMessage, '');
      assert.match(
        t2Json.injectSteps[0].systemMessage.metadata.user_markdown,
        /Gemini 4 Carbon \(Low\).*->.*Gemini 4 Carbon \(High\)/
      );

      // Subsequent invocation on the same High model (even in display format) -> no duplicate banner!
      const t3Out = execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-notify',
          invocationNum: 3,
          modelName: 'Gemini 4 Carbon (High)',
          transcriptPath,
          lastUserInput: 'esegui i test'
        }),
        env: { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir },
        encoding: 'utf-8'
      });
      assert.deepEqual(JSON.parse(t3Out), {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('imports the Gemini UI roster from swarm models, flags uncalibrated new families once, and resolves the 6-archetype LUT after official-docs calibration', () => {
    const swarmPayload = {
      models: [
        'claude-opus-5-5-high',
        'gemini-3.8-flash-low',
        'gemini-3.8-flash-medium',
        'gemini-3.8-flash-high',
        'gemini-4-argon-low',
        'gemini-4-argon-medium',
        'gemini-4-argon-high',
        'gemini-4-carbon-low',
        'gemini-4-carbon-medium',
        'gemini-4-carbon-high',
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-medium',
        'gemini-4-hydrogen-high',
        'gemini-4-hydrogen-xhigh',
        'gemini-pro-orchestrator',
        'gemini-pro-orchestrator-argon'
      ],
      display_names: {
        'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
        'gemini-3.8-flash-low': 'Gemini 3.8 Flash (Low)',
        'gemini-3.8-flash-medium': 'Gemini 3.8 Flash (Medium)',
        'gemini-3.8-flash-high': 'Gemini 3.8 Flash (High)',
        'gemini-4-argon-low': 'Gemini 4 Argon (Low)',
        'gemini-4-argon-medium': 'Gemini 4 Argon (Medium)',
        'gemini-4-argon-high': 'Gemini 4 Argon (High)',
        'gemini-4-carbon-low': 'Gemini 4 Carbon (Low)',
        'gemini-4-carbon-medium': 'Gemini 4 Carbon (Medium)',
        'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
        'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
        'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen (Medium)',
        'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
        'gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen (XHigh)',
        'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
        'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)'
      },
      quotas: {
        'gemini-4-carbon-high': { quota_remaining: '91%', quota_resets: '2026-11-13T23:25:04Z' }
      }
    };

    // Filter to Gemini UI families only (excluding Claude Opus per user preference)
    let reg = createDefaultCapabilityRegistry();
    const importRes = importSwarmModelsCatalog(reg, swarmPayload, { providerFilter: 'gemini-ui' });
    reg = importRes.registry;

    assert.equal(importRes.rosterChanged, true);
    assert.ok(!reg.availableRoster.includes('claude-opus-5-5-high'));
    assert.ok(reg.availableRoster.includes('gemini-4-hydrogen-xhigh'));
    assert.ok(reg.availableRoster.includes('gemini-pro-orchestrator'));
    assert.equal(reg.pendingDocCalibration.required, true);
    assert.ok(reg.pendingDocCalibration.uncalibratedFamilies.includes('Gemini 4 Hydrogen'));

    // Apply one-time official-docs calibration
    reg = applyOfficialDocsCalibration(reg, {
      sourceDocs: ['antigravity.google/docs', 'gemini-api-guides/latest-model.md'],
      calibratedFamilies: {
        'Gemini 4 Hydrogen': {
          roleClass: 'FAST_EXECUTION',
          officialSummaryIt: 'Successore rapido 2.5x di 3.8 Flash con modalità fino a XHigh per task operativi e subagent.'
        },
        'Gemini 4 Argon': {
          roleClass: 'EFFICIENT_CODING',
          officialSummaryIt: 'Modello frontier efficiente per sviluppo software quotidiano, feature e test.'
        },
        'Gemini 4 Carbon': {
          roleClass: 'FRONTIER_HEAVYWEIGHT',
          officialSummaryIt: 'Modello frontier massimo per architettura, audit avversariale e debugging complesso.'
        },
        'Orchestrator (Carbon)': {
          roleClass: 'DYNAMIC_ORCHESTRATOR',
          officialSummaryIt: 'Orchestratore dinamico Carbon+Hydrogen (-24% quota, -19% latenza) per piani multi-file.'
        },
        'Orchestrator (Argon)': {
          roleClass: 'DYNAMIC_ORCHESTRATOR',
          officialSummaryIt: 'Orchestratore dinamico Argon+Hydrogen per flussi multi-step efficienti.'
        },
        'Gemini 3.8 Flash': {
          roleClass: 'LEGACY_FAST',
          officialSummaryIt: 'Modello rapido di generazione precedente.'
        }
      },
      archetypeTargets: {
        R1_MECHANICAL_OPS: {
          primaryUiModel: 'Gemini 4 Hydrogen (Low)',
          alternativeUiModel: 'Gemini 3.8 Flash (Low)',
          subagentModel: 'flash_lite',
          subagentType: 'self'
        },
        R2_QUICK_LOOKUP_MICROEDIT: {
          primaryUiModel: 'Gemini 4 Hydrogen (Low)',
          alternativeUiModel: 'Gemini 3.8 Flash (Low)',
          subagentModel: 'flash_lite',
          subagentType: 'research'
        },
        R3_CODE_INSPECTION: {
          primaryUiModel: 'Gemini 4 Hydrogen (Medium)',
          alternativeUiModel: 'Gemini 4 Argon (Low)',
          subagentModel: 'flash',
          subagentType: 'research'
        },
        R4_SINGLE_MODULE_DEV: {
          primaryUiModel: 'Gemini 4 Argon (Medium)',
          alternativeUiModel: 'Gemini 4 Hydrogen (High)',
          subagentModel: 'flash',
          subagentType: 'self'
        },
        R5_MULTI_FILE_REFACTOR: {
          primaryUiModel: 'Orchestrator (Carbon)',
          alternativeUiModel: 'Gemini 4 Argon (High)',
          subagentModel: 'pro',
          subagentType: 'self'
        },
        R6_DEEP_ARCH_TRADEOFF: {
          primaryUiModel: 'Gemini 4 Carbon (High)',
          alternativeUiModel: 'Gemini 4 Hydrogen (XHigh)',
          subagentModel: 'pro',
          subagentType: 'research'
        }
      }
    });

    assert.equal(reg.pendingDocCalibration.required, false);
    assert.equal(Object.keys(PROMPT_ARCHETYPES).length, 6);

    // R6 audit on Hydrogen Low -> triggers 1-click UPGRADE recommending Gemini 4 Carbon (High) + subagent 'pro'
    const r6OnLow = classifyPromptRoute(
      'fai un audit sul piano voglio essere sicuro che non modifichiamo cose magari più recenti',
      { registry: reg, activeUiModel: 'gemini-4-hydrogen-low' }
    );
    assert.equal(r6OnLow.archetypeId, 'R6_DEEP_ARCH_TRADEOFF');
    assert.equal(r6OnLow.lutRoute.recommendedUiModel, 'Gemini 4 Carbon (High)');
    assert.equal(r6OnLow.lutRoute.executionSubagentModel, 'pro');
    assert.equal(r6OnLow.lutRoute.switchAction, 'ASK_1CLICK_UPGRADE');

    // R5 multi-file refactor on Orchestrator (Carbon) -> ALREADY ALIGNED (no popup!)
    const r5OnOrch = classifyPromptRoute(
      "rifattorizza l'architettura tra sync-to-global.mjs, eta-injector.mjs e validate.mjs",
      { registry: reg, activeUiModel: 'gemini-pro-orchestrator' }
    );
    assert.equal(r5OnOrch.archetypeId, 'R5_MULTI_FILE_REFACTOR');
    assert.equal(r5OnOrch.lutRoute.switchAction, 'NONE');

    // R1 mechanical ops ("commit e push" / "esegui i test") on Carbon High -> SILENT NONE (zero popup!)
    const r1OnCarbonHigh = resolveLutRoute('R1_MECHANICAL_OPS', reg, 'gemini-4-carbon-high');
    assert.equal(r1OnCarbonHigh.switchAction, 'NONE');

    // Now simulate a future unknown model appearing in swarm catalog ("gemini-5-xenon-high") -> re-triggers one-time doc calibration!
    const futureRes = importSwarmModelsCatalog(
      reg,
      {
        models: [...swarmPayload.models, 'gemini-5-xenon-high'],
        display_names: { ...swarmPayload.display_names, 'gemini-5-xenon-high': 'Gemini 5 Xenon (High)' }
      },
      { providerFilter: 'gemini-ui' }
    );
    assert.equal(futureRes.rosterChanged, true);
    assert.equal(futureRes.registry.pendingDocCalibration.required, true);
    assert.ok(futureRes.registry.pendingDocCalibration.uncalibratedFamilies.includes('Gemini 5 Xenon'));
  });

  it('executes end-to-end LUT hook & CLI lifecycle: one-time roster calibration notice, 2nd-turn 0-click downgrade hint, and session snooze', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-lut-e2e-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      mkdirSync(analyticsDir, { recursive: true });
      const env = { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir };

      const swarmFile = join(tmpRoot, 'swarm-models.json');
      writeFileSync(
        swarmFile,
        JSON.stringify({
          models: [
            'gemini-4-hydrogen-low',
            'gemini-4-argon-medium',
            'gemini-4-carbon-high',
            'gemini-pro-orchestrator'
          ],
          display_names: {
            'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
            'gemini-4-argon-medium': 'Gemini 4 Argon (Medium)',
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'gemini-pro-orchestrator': 'Orchestrator (Carbon)'
          }
        }),
        'utf-8'
      );

      // 1. Sync swarm models -> marks uncalibrated families
      const syncOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--sync-swarm-models', swarmFile], {
          env,
          encoding: 'utf-8'
        })
      );
      assert.equal(syncOut.rosterChanged, true);
      assert.ok(syncOut.uncalibratedFamilies.includes('Gemini 4 Hydrogen'));

      // 2. First PreInvocation turn injects CALIBRATE_MODEL_ROSTER_ONCE once, second turn is silent
      const t1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-cal',
            invocationNum: 1,
            modelName: 'gemini-pro-orchestrator',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(t1.injectSteps));
      assert.match(t1.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);

      const t2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-cal',
            invocationNum: 1,
            modelName: 'gemini-pro-orchestrator',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(t2, {});

      // 3. Apply calibration via CLI + inspect --lut Markdown output
      const calFile = join(tmpRoot, 'calibration.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['antigravity.google/docs'],
          calibratedFamilies: {
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Veloce.' },
            'Gemini 4 Argon': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Coding.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Architettura.' },
            'Orchestrator (Carbon)': { roleClass: 'DYNAMIC_ORCHESTRATOR', officialSummaryIt: 'Dinamico.' }
          },
          archetypeTargets: {
            R2_QUICK_LOOKUP_MICROEDIT: {
              primaryUiModel: 'Gemini 4 Hydrogen (Low)',
              alternativeUiModel: 'Gemini 3.8 Flash (Low)',
              subagentModel: 'flash_lite',
              subagentType: 'research'
            },
            R6_DEEP_ARCH_TRADEOFF: {
              primaryUiModel: 'Gemini 4 Carbon (High)',
              alternativeUiModel: 'Gemini 4 Hydrogen (XHigh)',
              subagentModel: 'pro',
              subagentType: 'research'
            }
          }
        }),
        'utf-8'
      );
      const calOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--apply-calibration', calFile], {
          env,
          encoding: 'utf-8'
        })
      );
      assert.equal(calOut.calibrated, true);
      assert.equal(calOut.pendingDocCalibration.required, false);

      const lutMd = execFileSync(process.execPath, [CLI_SCRIPT, '--lut'], {
        env,
        encoding: 'utf-8'
      });
      assert.match(lutMd, /Matrice LUT a 6 Archetipi/);
      assert.match(lutMd, /Gemini 4 Hydrogen \(Low\)/);

      // 4. 0-click downgrade hint fires only on the 2nd consecutive lightweight R2 turn on Carbon (High)
      const light1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-over',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'dove si trova il file validate.mjs?'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(light1, {});

      const light2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-over',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'correggi il typo nel titolo di README.md'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(light2.injectSteps));
      assert.match(
        light2.injectSteps[0].systemMessage.metadata.user_markdown,
        /Consigliato nel selettore: \*\*Gemini 4 Hydrogen \(Low\)\*\*/
      );
      assert.match(
        light2.injectSteps[0].systemMessage.metadata.user_markdown,
        /Orchestrator \(Carbon\)/
      );

      // 5. Session snooze suppresses 1-click upgrade popup
      execFileSync(process.execPath, [CLI_SCRIPT, '--snooze-session', 'conv-snoozed'], {
        env,
        encoding: 'utf-8'
      });
      const snoozedOut = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-snoozed',
            invocationNum: 1,
            modelName: 'gemini-4-hydrogen-low',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(snoozedOut, {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('detects builtin .checksum drift and newly selected uncalibrated Gemini families immediately on Turn 1 of PreInvocation', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-turn1-detect-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-initial', 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      // Baseline calibrated registry with Carbon/Argon/Hydrogen and initial checksum
      const calFile = join(tmpRoot, 'calibration.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['antigravity.google/docs'],
          calibratedFamilies: {
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Veloce.' },
            'Gemini 4 Argon': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Coding.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Architettura.' }
          }
        }),
        'utf-8'
      );
      execFileSync(process.execPath, [CLI_SCRIPT, '--apply-calibration', calFile], {
        env,
        encoding: 'utf-8'
      });

      // 1. User selects a newly released server-side Gemini family ("Gemini 4 Neon") -> fires IMMEDIATELY on Turn 1
      const neonTurn1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-neon-t1',
            invocationNum: 1,
            modelName: 'gemini-4-neon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(neonTurn1.injectSteps));
      assert.match(neonTurn1.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);
      assert.match(neonTurn1.injectSteps[0].systemMessage.systemMessage, /Gemini 4 Neon/);

      // Second turn on the same uncalibrated family stays silent (no repeated spam)
      const neonTurn2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-neon-t1',
            invocationNum: 1,
            modelName: 'gemini-4-neon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(neonTurn2, {});

      // 2. Antigravity IDE updates builtin/.checksum -> fires IMMEDIATELY on Turn 1 even with a calibrated model
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v2-updated', 'utf-8');
      const driftTurn1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-drift-t1',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(driftTurn1.injectSteps));
      assert.match(driftTurn1.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);

      // Next turn after drift notice is silent again
      const driftTurn2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-drift-t1',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(driftTurn2, {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes roleClass variants, classifies Orchestrator (Carbon/Argon) lexically, and avoids false mismatches on R2 and R6', () => {
    assert.equal(normalizeRoleClass('dynamic-orchestrator'), 'DYNAMIC_ORCHESTRATOR');
    assert.equal(normalizeRoleClass('DYNAMIC_ORCHESTRATOR'), 'DYNAMIC_ORCHESTRATOR');
    assert.equal(normalizeRoleClass('frontier-reasoning'), 'FRONTIER_HEAVYWEIGHT');
    assert.equal(normalizeRoleClass('balanced-coding'), 'EFFICIENT_CODING');
    assert.equal(normalizeRoleClass('fast-workhorse'), 'FAST_EXECUTION');
    assert.equal(normalizeRoleClass('lightweight-tier'), 'FAST_EXECUTION');
    assert.equal(normalizeRoleClass('LEGACY_FAST'), 'FAST_EXECUTION');

    const carbonOrch = inferModelCapability('Orchestrator (Carbon)', {
      samples: 10,
      avgDurationMs: 12000,
      avgOutputTokens: 300,
      errorRate: 0
    });
    assert.equal(carbonOrch.tier, 'HIGH');
    assert.equal(carbonOrch.effort, 'high');
    assert.equal(carbonOrch.confidence, 'lexical');
    assert.equal(carbonOrch.isDynamicOrchestrator, true);

    const argonOrch = inferModelCapability('gemini-pro-orchestrator-argon', {
      samples: 10,
      avgDurationMs: 70000,
      avgOutputTokens: 3000,
      errorRate: 0
    });
    assert.equal(argonOrch.tier, 'MEDIUM');
    assert.equal(argonOrch.effort, 'medium');
    assert.equal(argonOrch.confidence, 'lexical');
    assert.equal(argonOrch.isDynamicOrchestrator, true);

    // Zero mismatch for both Orchestrators on both R2 (LOW) and R6 (HIGH)
    for (const orch of [
      'Orchestrator (Carbon)',
      'gemini-pro-orchestrator',
      'Orchestrator (Argon)',
      'gemini-pro-orchestrator-argon'
    ]) {
      assert.equal(evaluateUiModelAlignment('LOW', orch).mismatchType, 'NONE');
      assert.equal(evaluateUiModelAlignment('HIGH', orch).mismatchType, 'NONE');
    }

    // Kebab-case roleClass in registry must also bypass switchAction on R2 and R6
    const kebabReg = createDefaultCapabilityRegistry();
    kebabReg.lutCalibration.calibratedFamilies = {
      'Orchestrator (Carbon)': { roleClass: 'dynamic-orchestrator', officialSummaryIt: 'Carbon.' },
      'Orchestrator (Argon)': { roleClass: 'dynamic-orchestrator', officialSummaryIt: 'Argon.' }
    };
    assert.equal(resolveLutRoute('R2_QUICK_LOOKUP_MICROEDIT', kebabReg, 'Orchestrator (Carbon)').switchAction, 'NONE');
    assert.equal(resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', kebabReg, 'Orchestrator (Argon)').switchAction, 'NONE');
  });

  it('sanitizes trailing escaped newlines/dots and normalizes -tiered- runtime slugs without false uncalibratedFamilies', () => {
    assert.equal(sanitizeModelSelectionName('Gemini 4 Argon (High).\\n'), 'Gemini 4 Argon (High)');
    assert.equal(sanitizeModelSelectionName('Gemini 4 Argon (High).\r\n..'), 'Gemini 4 Argon (High)');
    assert.equal(formatHumanModelLabel('gemini-4-hydrogen-tiered-xhigh'), 'Gemini 4 Hydrogen (XHigh)');
    assert.equal(extractModelBaseFamily('gemini-4-hydrogen-tiered-xhigh'), 'Gemini 4 Hydrogen');
    assert.equal(extractModelBaseFamily('Gemini 4 Hydrogen Tiered'), 'Gemini 4 Hydrogen');
    assert.equal(extractModelBaseFamily('Gemini 4 Argon (High).\\n'), 'Gemini 4 Argon');

    const dirtyReg = createDefaultCapabilityRegistry();
    dirtyReg.lutCalibration.calibratedFamilies = {
      'Gemini 4 Hydrogen': { roleClass: 'lightweight-tier', officialSummaryIt: 'Veloce.' },
      'Gemini 4 Argon': { roleClass: 'balanced-coding', officialSummaryIt: 'Coding.' }
    };
    dirtyReg.pendingDocCalibration = {
      required: true,
      uncalibratedFamilies: ['Gemini 4 Hydrogen Tiered', 'Gemini 4 Argon (High).\\n'],
      detectedAtMs: 1234,
      notifiedAtMs: 1234
    };
    dirtyReg.models['gemini 4 argon (high)'] = {
      displayName: 'Gemini 4 Argon (High)',
      tier: 'HIGH',
      effort: 'high',
      samples: 5,
      avgDurationMs: 20000,
      avgOutputTokens: 500,
      errorRate: 0
    };
    dirtyReg.models['gemini 4 argon (high).\\n'] = {
      displayName: 'Gemini 4 Argon (High).\\n',
      tier: 'MEDIUM',
      effort: 'medium',
      confidence: 'fallback',
      samples: 1,
      avgDurationMs: 10000,
      avgOutputTokens: 200,
      errorRate: 0
    };
    dirtyReg.models['orchestrator (carbon)'] = {
      displayName: 'Orchestrator (Carbon)',
      tier: 'MEDIUM',
      effort: 'medium',
      confidence: 'fallback',
      samples: 0
    };

    const cleaned = cleanPollutedModelRegistry(dirtyReg);
    assert.ok(!cleaned.models['gemini 4 argon (high).\\n']);
    assert.equal(cleaned.models['gemini 4 argon (high)'].samples, 6);
    assert.equal(cleaned.models['gemini 4 argon (high)'].tier, 'HIGH');
    assert.equal(cleaned.models['orchestrator (carbon)'].tier, 'HIGH');
    assert.equal(cleaned.models['orchestrator (carbon)'].confidence, 'lexical');
    assert.equal(cleaned.pendingDocCalibration.required, false);
    assert.deepEqual(cleaned.pendingDocCalibration.uncalibratedFamilies, []);
  });

  it('proposes Orchestrator (Carbon/Argon) in resolveLutRoute, ask_question, mixed-phase sessions (once per session), and --lut output', () => {
    const reg = createDefaultCapabilityRegistry();
    const r4 = resolveLutRoute('R4_SINGLE_MODULE_DEV', reg, 'gemini-4-carbon-low');
    assert.equal(r4.alternativeUiModel, 'Orchestrator (Argon)');
    assert.equal(r4.recommendedOrchestrator?.model, 'Orchestrator (Argon)');

    const r5 = resolveLutRoute('R5_MULTI_FILE_REFACTOR', reg, 'gemini-4-carbon-low');
    assert.equal(r5.recommendedUiModel, 'Orchestrator (Carbon)');
    assert.equal(r5.recommendedOrchestrator?.model, 'Orchestrator (Carbon)');

    const r6 = resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', reg, 'gemini-4-carbon-low');
    assert.equal(r6.recommendedOrchestrator?.model, 'Orchestrator (Carbon)');

    const r2 = resolveLutRoute('R2_QUICK_LOOKUP_MICROEDIT', reg, 'gemini-4-carbon-low');
    assert.equal(r2.recommendedOrchestrator, null);

    // Pure mixed-session helper: LOW + MEDIUM -> Argon; HIGH + LOW -> Carbon; Orchestrator -> silent
    const argonHint = evaluateMixedSessionOrchestratorHint({
      tierHistory: [
        { tier: 'LOW', archetypeId: 'R2_QUICK_LOOKUP_MICROEDIT' },
        { tier: 'MEDIUM', archetypeId: 'R4_SINGLE_MODULE_DEV' }
      ],
      mismatchCountInSession: 0,
      currentRoute: classifyPromptRoute('aggiungi un test unitario per sanitizeModelSelectionName', {
        registry: reg,
        activeUiModel: 'Gemini 4 Argon (Medium)'
      }),
      activeUiModel: 'Gemini 4 Argon (Medium)',
      registry: reg,
      lutSnoozed: false,
      orchestratorSuggestedAtMs: null
    });
    assert.equal(argonHint.shouldSuggest, true);
    assert.equal(argonHint.orchestratorModel, 'Orchestrator (Argon)');

    const alreadyOrchHint = evaluateMixedSessionOrchestratorHint({
      tierHistory: [
        { tier: 'LOW', archetypeId: 'R2_QUICK_LOOKUP_MICROEDIT' },
        { tier: 'HIGH', archetypeId: 'R6_DEEP_ARCH_TRADEOFF' }
      ],
      mismatchCountInSession: 0,
      currentRoute: classifyPromptRoute('dove si trova validate.mjs?', {
        registry: reg,
        activeUiModel: 'Orchestrator (Carbon)'
      }),
      activeUiModel: 'Orchestrator (Carbon)',
      registry: reg,
      lutSnoozed: false,
      orchestratorSuggestedAtMs: null
    });
    assert.equal(alreadyOrchHint.shouldSuggest, false);

    // End-to-end hook verification
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-orch-ux-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      mkdirSync(analyticsDir, { recursive: true });
      const env = { ...process.env, ANTIGRAVITY_ANALYTICS_DIR: analyticsDir };

      // 1. UNDERPROVISIONED ask_question includes Orchestrator (Carbon) option
      const upgradeOut = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-orch-ask',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-low',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(upgradeOut.injectSteps));
      assert.match(upgradeOut.injectSteps[0].systemMessage.systemMessage, /Orchestrator \(Carbon\)/);

      // 2. Mixed-phase session: HIGH (R6) on Carbon High -> LOW (R2) emits Orchestrator (Carbon) ONCE, then silent on 3rd turn
      const mix1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-mixed-high',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(mix1, {});

      const mix2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-mixed-high',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'dove si trova il file validate.mjs?'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(mix2.injectSteps));
      assert.match(mix2.injectSteps[0].systemMessage.metadata.user_markdown, /Orchestrator \(Carbon\)/);

      const mix3 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-mixed-high',
            invocationNum: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'aggiungi un test unitario per sanitizeModelSelectionName'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(mix3, {});

      // 3. Active Orchestrator (Carbon) or Orchestrator (Argon) produces ZERO popups and ZERO mixed hints
      for (const orch of ['Orchestrator (Carbon)', 'Orchestrator (Argon)']) {
        for (const p of [
          'dove si trova il file validate.mjs?',
          'fai un audit approfondito sul piano architetturale'
        ]) {
          const out = JSON.parse(
            execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
              input: JSON.stringify({
                conversationId: `conv-silent-${orch}`,
                invocationNum: 1,
                modelName: orch,
                lastUserInput: p
              }),
              env,
              encoding: 'utf-8'
            })
          );
          assert.deepEqual(out, {});
        }
      }

      // 4. --lut Markdown includes Orchestrator selection guide
      const lutMd = execFileSync(process.execPath, [CLI_SCRIPT, '--lut'], {
        env,
        encoding: 'utf-8'
      });
      assert.match(lutMd, /Quando Scegliere Orchestrator/);
      assert.match(lutMd, /Orchestrator \(Carbon\)/);
      assert.match(lutMd, /Orchestrator \(Argon\)/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ignores <USER_SETTINGS_CHANGE> inside non-USER_INPUT transcript steps and filters phantom uncalibratedFamilies against availableRoster', () => {
    const pollutedTranscript = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content:
          '<USER_SETTINGS_CHANGE>Changed `Model Selection` from `None` to `Gemini 4 Carbon (High)`.</USER_SETTINGS_CHANGE><USER_REQUEST>Leggi i test</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        source: 'MODEL',
        content:
          'File contents: <USER_SETTINGS_CHANGE>Changed `Model Selection` from `Default` to `Gemini 5.0 Deep Reasoner`.</USER_SETTINGS_CHANGE>\n{"models":["gemini-9-phantom-high"],"display_names":{"gemini-9-phantom-high":"Gemini 9 Phantom (High)"}}'
      }),
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content:
          'Example doc: <USER_SETTINGS_CHANGE>Changed `Model Selection` from `Default` to `Orchestrator (Neon)`.</USER_SETTINGS_CHANGE>'
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        model: 'Gemini 4 Carbon (High)',
        content:
          'Ho letto <USER_SETTINGS_CHANGE>Changed `Model Selection` from `Default` to `Orchestrator (Neon)`.</USER_SETTINGS_CHANGE>'
      })
    ].join('\n');

    assert.equal(resolveActiveUiModelFromTranscript(pollutedTranscript), 'Gemini 4 Carbon (High)');

    const discovered = discoverCapabilitiesFromTranscript(pollutedTranscript);
    assert.ok(!discovered.newlyDiscoveredModels.includes('Gemini 5.0 Deep Reasoner'));
    assert.ok(!discovered.newlyDiscoveredModels.includes('Orchestrator (Neon)'));
    assert.ok(!discovered.registry.models['gemini 5.0 deep reasoner']);
    assert.ok(!discovered.registry.models['orchestrator (neon)']);
    assert.ok(!discovered.registry.models['gemini 9 phantom (high)']);

    // When availableRoster is populated, cleanPollutedModelRegistry strips phantom families not in availableRoster
    const regWithRoster = createDefaultCapabilityRegistry();
    regWithRoster.availableRoster = ['gemini-4-carbon-high', 'gemini-pro-orchestrator'];
    regWithRoster.swarmDisplayNames = {
      'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
      'gemini-pro-orchestrator': 'Orchestrator (Carbon)'
    };
    regWithRoster.lutCalibration.calibratedFamilies = {
      'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Carbon.' },
      'Orchestrator (Carbon)': { roleClass: 'DYNAMIC_ORCHESTRATOR', officialSummaryIt: 'Orch.' }
    };
    regWithRoster.pendingDocCalibration = {
      required: true,
      uncalibratedFamilies: ['Orchestrator (Neon)', 'Gemini 5.0 Deep Reasoner'],
      detectedAtMs: 1234,
      notifiedAtMs: null
    };

    const cleaned = cleanPollutedModelRegistry(regWithRoster);
    assert.equal(cleaned.pendingDocCalibration.required, false);
    assert.deepEqual(cleaned.pendingDocCalibration.uncalibratedFamilies, []);
  });

  it('fires Turn-1 logic immediately on 0-indexed invocationNum: 0 without double-firing on invocationNum: 1', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-zero-indexed-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-base', 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      const calFile = join(tmpRoot, 'cal.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['https://antigravity.google'],
          calibratedFamilies: {
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Veloce.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Architettura.' }
          }
        }),
        'utf-8'
      );
      execFileSync(process.execPath, [CLI_SCRIPT, '--apply-calibration', calFile], {
        env,
        encoding: 'utf-8'
      });

      // 1. UNDERPROVISIONED_UI_MODEL fires immediately on invocationNum: 0, silent on follow-up invocationNum: 1, and fires again on Turn 2 (invocationNum: 0)
      const underConv = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-zero-under',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-hydrogen-low',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(underConv.injectSteps));
      assert.match(underConv.injectSteps[0].systemMessage.systemMessage, /UNDERPROVISIONED_UI_MODEL/);

      const underFollowUp = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-zero-under',
            invocationNum: 1,
            initialNumSteps: 1,
            modelName: 'gemini-4-hydrogen-low',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(underFollowUp, {});

      // Turn 2 with new initialNumSteps: 6 -> runs Turn-2 logic once
      const turn2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-zero-under',
            invocationNum: 0,
            initialNumSteps: 6,
            modelName: 'gemini-4-hydrogen-low',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(turn2.injectSteps));
      assert.match(turn2.injectSteps[0].systemMessage.systemMessage, /UNDERPROVISIONED_UI_MODEL/);

      // 2. Trigger builtin checksum drift -> Turn 1 invocationNum: 0 fires CALIBRATE_MODEL_ROSTER_ONCE immediately
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v2-updated', 'utf-8');

      const t1Inv0 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-zero-idx',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(t1Inv0.injectSteps));
      assert.match(t1Inv0.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);

      // Same turn follow-up invocationNum: 1 with same initialNumSteps -> silent {}
      const t1Inv1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-zero-idx',
            invocationNum: 1,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(t1Inv1, {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('re-prompts pending roster refresh in new conversations until --sync-swarm-models resolves it and accurately reports --lut status', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-retry-conv-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-base', 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      const swarmFile = join(tmpRoot, 'swarm.json');
      writeFileSync(
        swarmFile,
        JSON.stringify({
          models: ['gemini-4-hydrogen-low', 'gemini-4-carbon-high'],
          display_names: {
            'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)'
          }
        }),
        'utf-8'
      );
      const calFile = join(tmpRoot, 'cal.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['https://antigravity.google'],
          calibratedFamilies: {
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Veloce.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Architettura.' }
          }
        }),
        'utf-8'
      );
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', swarmFile, '--apply-calibration', calFile],
        { env, encoding: 'utf-8' }
      );

      // Drift checksum -> pendingRosterRefresh.required becomes true
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v2-drifted', 'utf-8');

      // conv-a Turn 1 receives CALIBRATE_MODEL_ROSTER_ONCE
      const convAT1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-a',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.match(convAT1.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);

      // conv-a Turn 2 stays silent (already notified in conv-a)
      const convAT2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-a',
            invocationNum: 0,
            initialNumSteps: 4,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(convAT2, {});

      // New conversation conv-b still receives CALIBRATE_MODEL_ROSTER_ONCE because sync was not run
      const convBT1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-b',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.match(convBT1.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);

      // --lut reports REFRESH ROSTER PENDENTE and --lut --json exposes pendingRosterRefresh.required === true
      const lutPendingMd = execFileSync(process.execPath, [CLI_SCRIPT, '--lut'], {
        env,
        encoding: 'utf-8'
      });
      assert.match(lutPendingMd, /REFRESH ROSTER PENDENTE/);
      const lutPendingJson = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], {
          env,
          encoding: 'utf-8'
        })
      );
      assert.equal(lutPendingJson.pendingRosterRefresh.required, true);

      // Running --sync-swarm-models clears pendingRosterRefresh.required when no new uncalibrated families exist
      execFileSync(process.execPath, [CLI_SCRIPT, '--sync-swarm-models', swarmFile], {
        env,
        encoding: 'utf-8'
      });
      const lutAlignedMd = execFileSync(process.execPath, [CLI_SCRIPT, '--lut'], {
        env,
        encoding: 'utf-8'
      });
      assert.match(lutAlignedMd, /ALLINEATA/);

      const convCT1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-c',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(convCT1, {});
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('recognizes XHigh effort mode, Orchestrator (Neon), and merges slug entries mapped in swarmDisplayNames', () => {
    assert.equal(inferModeCapability('XHigh').mappedTier, 'HIGH');
    assert.equal(inferModeCapability('XHigh').effort, 'high');
    assert.equal(createDefaultCapabilityRegistry().effortModes.xhigh.mappedTier, 'HIGH');

    const neonOrch = inferModelCapability('Orchestrator (Neon)');
    assert.equal(neonOrch.tier, 'HIGH');
    assert.equal(neonOrch.isDynamicOrchestrator, true);
    assert.match(neonOrch.reason, /Neon/);

    const neonReg = createDefaultCapabilityRegistry();
    neonReg.lutCalibration.calibratedFamilies = {
      'Gemini 4 Neon': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Neon.' },
      'Orchestrator (Neon)': { roleClass: 'DYNAMIC_ORCHESTRATOR', officialSummaryIt: 'Orch Neon.' }
    };
    neonReg.lutCalibration.archetypeTargets = {
      R4_SINGLE_MODULE_DEV: {
        primaryUiModel: 'Gemini 4 Neon (Medium)',
        alternativeUiModel: 'Orchestrator (Neon)',
        subagentModel: 'flash',
        subagentType: 'self'
      }
    };
    const r4Neon = resolveLutRoute('R4_SINGLE_MODULE_DEV', neonReg, 'gemini-4-carbon-low');
    assert.equal(r4Neon.recommendedOrchestrator?.model, 'Orchestrator (Neon)');

    const regWithSlugDup = createDefaultCapabilityRegistry();
    regWithSlugDup.swarmDisplayNames = {
      'gemini-4-neon-xhigh': 'Gemini 4 Neon (XHigh)'
    };
    regWithSlugDup.models['gemini 4 neon (xhigh)'] = {
      slug: 'gemini-4-neon-xhigh',
      displayName: 'Gemini 4 Neon (XHigh)',
      tier: 'HIGH',
      effort: 'high',
      source: 'auto-discovered',
      samples: 2,
      avgDurationMs: 100000,
      avgOutputTokens: 4000,
      errorRate: 0
    };
    regWithSlugDup.models['gemini-4-neon-xhigh'] = {
      displayName: 'gemini-4-neon-xhigh',
      tier: 'HIGH',
      effort: 'high',
      source: 'auto-discovered',
      samples: 81,
      avgDurationMs: 137272,
      avgOutputTokens: 18750,
      errorRate: 0.021
    };
    regWithSlugDup.models['claude-5-haiku-mini'] = {
      displayName: 'claude-5-haiku-mini',
      tier: 'LOW',
      effort: 'low',
      source: 'auto-discovered',
      samples: 1
    };

    const cleaned = cleanPollutedModelRegistry(regWithSlugDup);
    assert.ok(!cleaned.models['gemini-4-neon-xhigh']);
    assert.equal(cleaned.models['gemini 4 neon (xhigh)'].samples, 83);
    assert.equal(cleaned.models['gemini 4 neon (xhigh)'].slug, 'gemini-4-neon-xhigh');
    assert.ok(cleaned.models['claude-5-haiku-mini']);
  });

  it('maintains Stop-hook idempotence without slug re-discovery or sample inflation and preserves server-side uncalibrated families', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-stop-idem-'));
    const STOP_HOOK_SCRIPT = join(__dirname, '..', 'scripts', 'router-stop-hook.mjs');
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      const transcriptPath = join(tmpRoot, 'transcript.jsonl');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-idem', 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      const swarmFile = join(tmpRoot, 'swarm.json');
      writeFileSync(
        swarmFile,
        JSON.stringify({
          models: ['gemini-4-neon-xhigh', 'gemini-4-carbon-high'],
          display_names: {
            'gemini-4-neon-xhigh': 'Gemini 4 Neon (XHigh)',
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)'
          }
        }),
        'utf-8'
      );
      const calFile = join(tmpRoot, 'cal.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['https://antigravity.google'],
          calibratedFamilies: {
            'Gemini 4 Neon': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Neon.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Carbon.' }
          }
        }),
        'utf-8'
      );
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', swarmFile, '--apply-calibration', calFile],
        { env, encoding: 'utf-8' }
      );

      // Turn 1 transcript with slug `gemini-4-neon-xhigh`
      const turn1Lines = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-11-25T08:00:00Z',
          content: '<USER_REQUEST>Primo turno</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'gemini-4-neon-xhigh',
          output_tokens: 450,
          created_at: '2026-11-25T08:00:12Z'
        })
      ];
      writeFileSync(transcriptPath, turn1Lines.join('\n') + '\n', 'utf-8');

      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({ conversationId: 'conv-idem', transcriptPath }),
        env,
        encoding: 'utf-8'
      });

      const statusAfter1 = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--status', '--json'], { env, encoding: 'utf-8' })
      );
      assert.ok(!statusAfter1.models['gemini-4-neon-xhigh']);
      assert.equal(statusAfter1.models['gemini 4 neon (xhigh)'].samples, 1);

      // Append Turn 2 -> Stop hook must only count +1 sample (total 2, not 1+2=3)
      const turn2Lines = [
        ...turn1Lines,
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-11-25T08:01:00Z',
          content: '<USER_REQUEST>Secondo turno</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'gemini-4-neon-xhigh',
          output_tokens: 500,
          created_at: '2026-11-25T08:01:10Z'
        })
      ];
      writeFileSync(transcriptPath, turn2Lines.join('\n') + '\n', 'utf-8');

      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({ conversationId: 'conv-idem', transcriptPath }),
        env,
        encoding: 'utf-8'
      });

      const statusAfter2 = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--status', '--json'], { env, encoding: 'utf-8' })
      );
      assert.ok(!statusAfter2.models['gemini-4-neon-xhigh']);
      assert.equal(statusAfter2.models['gemini 4 neon (xhigh)'].samples, 2);

      // Server-side new family (Gemini 4 Xenon) selected while availableRoster only has Neon/Carbon:
      // PreInvocation -> Stop -> --lut must preserve DA CALIBRARE and NOT wipe it or reset notifiedConversationIds on Turn 2!
      const xenonTranscript = join(tmpRoot, 'xenon-transcript.jsonl');
      writeFileSync(
        xenonTranscript,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-11-25T08:05:00Z',
          content: '<USER_REQUEST>esegui i test</USER_REQUEST>'
        }) + '\n',
        'utf-8'
      );

      const xPre1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-xenon',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-xenon-high',
            transcriptPath: xenonTranscript,
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.match(xPre1.injectSteps[0].systemMessage.systemMessage, /CALIBRATE_MODEL_ROSTER_ONCE/);
      assert.match(xPre1.injectSteps[0].systemMessage.systemMessage, /Gemini 4 Xenon/);

      writeFileSync(
        xenonTranscript,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            created_at: '2026-11-25T08:05:00Z',
            content: '<USER_REQUEST>esegui i test</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            model: 'gemini-4-xenon-high',
            output_tokens: 300,
            created_at: '2026-11-25T08:05:08Z'
          })
        ].join('\n') + '\n',
        'utf-8'
      );

      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({ conversationId: 'conv-xenon', transcriptPath: xenonTranscript }),
        env,
        encoding: 'utf-8'
      });

      const lutAfterStop = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(lutAfterStop.pendingDocCalibration.required, true);
      assert.ok(lutAfterStop.pendingDocCalibration.uncalibratedFamilies.includes('Gemini 4 Xenon'));

      // Turn 2 in the SAME conversation `conv-xenon` must NOT re-spam CALIBRATE_MODEL_ROSTER_ONCE
      writeFileSync(
        xenonTranscript,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            created_at: '2026-11-25T08:05:00Z',
            content: '<USER_REQUEST>esegui i test</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            model: 'gemini-4-xenon-high',
            output_tokens: 300,
            created_at: '2026-11-25T08:05:08Z'
          }),
          JSON.stringify({
            step_index: 2,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            created_at: '2026-11-25T08:06:00Z',
            content: '<USER_REQUEST>esegui i test</USER_REQUEST>'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      const xPre2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-xenon',
            invocationNum: 0,
            initialNumSteps: 3,
            modelName: 'gemini-4-xenon-high',
            transcriptPath: xenonTranscript,
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(xPre2, {});

      // Empty or non-matching importSwarmModelsCatalog must NOT wipe valid availableRoster or pendingDocCalibration
      const emptyImport = importSwarmModelsCatalog(
        {
          ...createDefaultCapabilityRegistry(),
          availableRoster: ['gemini-4-carbon-high'],
          pendingDocCalibration: { required: true, uncalibratedFamilies: ['Gemini 4 Xenon'], detectedAtMs: 1, notifiedAtMs: null, notifiedConversationIds: [] }
        },
        { models: ['claude-opus-5-5-high'], display_names: { 'claude-opus-5-5-high': 'Claude Opus 5.5 (High)' } },
        { providerFilter: 'gemini-ui' }
      );
      assert.equal(emptyImport.rosterChanged, false);
      assert.deepEqual(emptyImport.registry.availableRoster, ['gemini-4-carbon-high']);
      assert.equal(emptyImport.registry.pendingDocCalibration.required, true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('silences subagent invocations and Reactive Wakeups while triggering on consecutive identical user prompts', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-wakeup-subagent-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-wakeup', 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      const calFile = join(tmpRoot, 'cal.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['https://antigravity.google'],
          calibratedFamilies: {
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Veloce.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Carbon.' }
          }
        }),
        'utf-8'
      );
      execFileSync(process.execPath, [CLI_SCRIPT, '--apply-calibration', calFile], {
        env,
        encoding: 'utf-8'
      });

      // Drift checksum to arm pendingRosterRefresh
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v2-wakeup', 'utf-8');

      // 1. Subagent invocation must output {} and NOT consume pendingRosterRefresh
      const subTranscript = join(tmpRoot, 'sub-transcript.jsonl');
      writeFileSync(
        subTranscript,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: 'Agisci esclusivamente come **Subagent Alpha** su task isolato.'
        }) + '\n',
        'utf-8'
      );
      const subOut = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-subagent-1',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-hydrogen-low',
            transcriptPath: subTranscript,
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(subOut, {});

      // 2. Human Turn 1 fires UNDERPROVISIONED_UI_MODEL + CALIBRATE_MODEL_ROSTER_ONCE
      const humanTranscript = join(tmpRoot, 'human-transcript.jsonl');
      const auditReq = JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>fai un audit approfondito sul piano architetturale</USER_REQUEST>'
      });
      writeFileSync(humanTranscript, auditReq + '\n', 'utf-8');

      const hTurn1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-human-wakeup',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-hydrogen-low',
            transcriptPath: humanTranscript,
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.equal(hTurn1.injectSteps.length, 2);

      // 3. Reactive Wakeup: background task finishes, initialNumSteps rises to 6, invocationNum resets to 0,
      //    but USER_EXPLICIT count is still 1 and lastUserInput is unchanged -> silent {}!
      writeFileSync(
        humanTranscript,
        [
          auditReq,
          JSON.stringify({
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: '[Message] timestamp=2026-11-25T09:00:00Z sender=conv-human-wakeup/task-1 content=Done'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      const wakeupOut = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-human-wakeup',
            invocationNum: 0,
            initialNumSteps: 6,
            modelName: 'gemini-4-hydrogen-low',
            transcriptPath: humanTranscript,
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(wakeupOut, {});

      // 4. Consecutive identical user prompt: user explicitly submits the same prompt again (USER_EXPLICIT count = 2) -> fires!
      writeFileSync(
        humanTranscript,
        [
          auditReq,
          JSON.stringify({
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: '[Message] timestamp=2026-11-25T09:00:00Z sender=conv-human-wakeup/task-1 content=Done'
          }),
          JSON.stringify({
            step_index: 2,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            content: '<USER_REQUEST>fai un audit approfondito sul piano architetturale</USER_REQUEST>'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      const hTurn2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-human-wakeup',
            invocationNum: 0,
            initialNumSteps: 7,
            modelName: 'gemini-4-hydrogen-low',
            transcriptPath: humanTranscript,
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(hTurn2.injectSteps));
      assert.match(hTurn2.injectSteps[0].systemMessage.systemMessage, /UNDERPROVISIONED_UI_MODEL/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('integrates Claude Opus 5.5 and Claude Sonnet 5.5 in the unified LUT and enforces cross-provider quota fallback across PreInvocation, Stop, and subagents', () => {
    assert.equal(extractModelProvider('Claude Opus 5.5 (High)'), 'claude');
    assert.equal(extractModelProvider('claude-sonnet-5-5-medium'), 'claude');
    assert.equal(extractModelProvider('Gemini 4 Neon (Medium)'), 'gemini');
    assert.equal(extractModelProvider('Orchestrator (Carbon)'), 'gemini');
    assert.equal(resolveRuntimeModelSlug('Claude Opus 5.5 (High)'), 'claude-opus-5-5-high');
    assert.equal(resolveRuntimeModelSlug('Claude Sonnet 5.5 (Medium)'), 'claude-sonnet-5-5-medium');
    assert.equal(resolveRuntimeModelSlug('Orchestrator (Carbon)'), 'gemini-pro-orchestrator');
    assert.equal(isQuotaExhaustionError('HTTP 429 RESOURCE_EXHAUSTED: quota exceeded'), true);
    assert.equal(isQuotaExhaustionError('Error code: 429'), true);
    assert.equal(isQuotaExhaustionError('', 'MAX_TOKEN_BUDGET_EXCEEDED'), true);
    assert.equal(isQuotaExhaustionError('SyntaxError: Unexpected token at parser.mjs:429'), false);
    assert.equal(isQuotaExhaustionError('{"step_index":429,"output_tokens":429}'), false);

    const nowMs = Date.parse('2026-12-10T03:15:00Z');
    const multiProviderSwarm = {
      models: [
        'claude-opus-5-5-low',
        'claude-opus-5-5-medium',
        'claude-opus-5-5-high',
        'claude-sonnet-5-5-low',
        'claude-sonnet-5-5-medium',
        'claude-sonnet-5-5-high',
        'gemini-4-hydrogen-low',
        'gemini-4-neon-medium',
        'gemini-4-carbon-high',
        'gemini-pro-orchestrator'
      ],
      display_names: {
        'claude-opus-5-5-low': 'Claude Opus 5.5 (Low)',
        'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
        'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
        'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
        'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
        'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)',
        'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
        'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
        'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
        'gemini-pro-orchestrator': 'Orchestrator (Carbon)'
      },
      quotas: {
        'claude-opus-5-5-high': { quota_remaining: '100%', quota_resets: '2026-12-10T07:07:31Z' },
        'claude-sonnet-5-5-medium': { quota_remaining: '100%', quota_resets: '2026-12-10T07:07:31Z' },
        'gemini-4-hydrogen-low': { quota_remaining: '0%', quota_resets: '2026-12-10T06:00:40Z' },
        'gemini-4-neon-medium': { quota_remaining: '0%', quota_resets: '2026-12-10T06:00:40Z' },
        'gemini-4-carbon-high': { quota_remaining: '0%', quota_resets: '2026-12-10T06:00:40Z' },
        'gemini-pro-orchestrator': { quota_remaining: '0%', quota_resets: '2026-12-10T06:00:40Z' }
      }
    };

    let reg = createDefaultCapabilityRegistry();
    const imported = importSwarmModelsCatalog(reg, multiProviderSwarm, { providerFilter: 'all' });
    reg = applyOfficialDocsCalibration(imported.registry, {
      sourceDocs: ['antigravity.google/docs/models', 'anthropic.com/claude'],
      calibratedFamilies: {
        'Claude Opus 5.5': {
          roleClass: 'FRONTIER_HEAVYWEIGHT',
          officialSummaryIt: 'Modello frontier Anthropic per architettura multi-file e ragionamento complesso.'
        },
        'Claude Sonnet 5.5': {
          roleClass: 'EFFICIENT_CODING',
          officialSummaryIt: 'Modello coding rapido ed efficiente con pool di quota indipendente.'
        },
        'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Veloce.' },
        'Gemini 4 Neon': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Coding.' },
        'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Architettura.' },
        'Orchestrator (Carbon)': { roleClass: 'DYNAMIC_ORCHESTRATOR', officialSummaryIt: 'Orch.' }
      }
    });

    assert.equal(reg.pendingDocCalibration.required, false);

    // Emergency Claude failover works even when lutConfig.providerFilter === 'gemini-ui' thanks to liveQuotas catalog
    const geminiOnlyUiReg = importSwarmModelsCatalog(
      createDefaultCapabilityRegistry(),
      multiProviderSwarm,
      { providerFilter: 'gemini-ui' }
    ).registry;
    const geminiOnlyFallback = resolveLutRoute('R5_MULTI_FILE_REFACTOR', geminiOnlyUiReg, 'Orchestrator (Carbon)', {
      nowMs
    });
    assert.equal(geminiOnlyFallback.switchAction, 'QUOTA_FALLBACK_SWITCH');
    assert.equal(geminiOnlyFallback.recommendedUiModel, 'Claude Opus 5.5 (High)');
    assert.ok(reg.availableRoster.includes('claude-opus-5-5-high'));
    assert.ok(reg.availableRoster.includes('claude-sonnet-5-5-medium'));

    const poolsExhausted = evaluateProviderQuotaPools(reg, nowMs);
    assert.equal(poolsExhausted.gemini.state, 'EXHAUSTED');
    assert.equal(poolsExhausted.claude.state, 'OK');
    assert.equal(poolsExhausted.claude.remainingPct, 100);

    // 1. With Gemini pool at 0%, R4 promotes Claude Sonnet 5.5 (Medium), R6 promotes Claude Opus 5.5 (High),
    //    even Orchestrator (Carbon) triggers QUOTA_FALLBACK_SWITCH, and subagent circuit-breaks to 'inherit'
    const r4Fallback = resolveLutRoute('R4_SINGLE_MODULE_DEV', reg, 'gemini-4-neon-medium', { nowMs });
    assert.equal(r4Fallback.recommendedUiModel, 'Claude Sonnet 5.5 (Medium)');
    assert.equal(r4Fallback.recommendedModelSlug, 'claude-sonnet-5-5-medium');
    assert.equal(r4Fallback.switchAction, 'QUOTA_FALLBACK_SWITCH');
    assert.equal(r4Fallback.executionSubagentModel, 'inherit');
    assert.equal(r4Fallback.quotaFallback.active, true);
    assert.equal(r4Fallback.quotaFallback.state, 'EXHAUSTED');

    const r6OnOrchExhausted = resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', reg, 'Orchestrator (Carbon)', { nowMs });
    assert.equal(r6OnOrchExhausted.recommendedUiModel, 'Claude Opus 5.5 (High)');
    assert.equal(r6OnOrchExhausted.recommendedModelSlug, 'claude-opus-5-5-high');
    assert.equal(r6OnOrchExhausted.switchAction, 'QUOTA_FALLBACK_SWITCH');
    assert.equal(r6OnOrchExhausted.executionSubagentModel, 'inherit');

    // Once user switches UI to Claude Opus 5.5 (High), R6 is aligned (switchAction: 'NONE') and subagent stays 'inherit'
    const r6OnClaude = resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', reg, 'Claude Opus 5.5 (High)', { nowMs });
    assert.equal(r6OnClaude.switchAction, 'NONE');
    assert.equal(r6OnClaude.executionSubagentModel, 'inherit');

    // 2. Once Gemini's quota_resets timestamp passes (06:05Z > 06:00:40Z), Gemini automatically recovers to 100% OK!
    const afterResetMs = Date.parse('2026-12-10T06:05:00Z');
    const poolsRecovered = evaluateProviderQuotaPools(reg, afterResetMs);
    assert.equal(poolsRecovered.gemini.state, 'OK');
    assert.equal(poolsRecovered.gemini.remainingPct, 100);
    const r6AfterReset = resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', reg, 'Orchestrator (Carbon)', {
      nowMs: afterResetMs
    });
    assert.equal(r6AfterReset.switchAction, 'NONE');
    assert.equal(r6AfterReset.executionSubagentModel, 'pro');

    // 3. End-to-end Stop hook quota error -> PreInvocation failover banner + debounced LOW_WARNING
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-claude-fallback-'));
    const STOP_HOOK_SCRIPT = join(__dirname, '..', 'scripts', 'router-stop-hook.mjs');
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-claude-fb', 'utf-8');
      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      const healthySwarmFile = join(tmpRoot, 'swarm-healthy.json');
      writeFileSync(
        healthySwarmFile,
        JSON.stringify({
          ...multiProviderSwarm,
          quotas: {
            'claude-opus-5-5-high': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-sonnet-5-5-medium': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-neon-medium': { quota_remaining: '8%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-carbon-high': { quota_remaining: '8%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        }),
        'utf-8'
      );
      const calFile = join(tmpRoot, 'cal-multi.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['antigravity.google/docs/models', 'anthropic.com/claude'],
          calibratedFamilies: reg.lutCalibration.calibratedFamilies
        }),
        'utf-8'
      );
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', healthySwarmFile, '--apply-calibration', calFile],
        { env, encoding: 'utf-8' }
      );

      // Preventive LOW_WARNING (8% <= 10%) fires once on Turn 1, then stays silent on Turn 2 in same 10% bucket
      const warnTurn1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-quota-warn',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-neon-medium',
            lastUserInput: 'aggiungi un test unitario per parseQuotaRemainingPct'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(warnTurn1.injectSteps));
      assert.match(
        warnTurn1.injectSteps[0].systemMessage.metadata.user_markdown,
        /Preavviso Quota.*Claude Sonnet 5\.5 \(Medium\)/
      );

      const warnTurn2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-quota-warn',
            invocationNum: 0,
            initialNumSteps: 5,
            modelName: 'gemini-4-neon-medium',
            lastUserInput: 'aggiungi un test unitario per resolveRuntimeModelSlug'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(warnTurn2, {});

      // Non-quota Stop hook error with step_index: 429 and file content mentioning RESOURCE_EXHAUSTED must NOT lock quota
      const benignErrTranscript = join(tmpRoot, 'benign-err-transcript.jsonl');
      writeFileSync(
        benignErrTranscript,
        [
          JSON.stringify({
            step_index: 428,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            content: '<USER_REQUEST>leggi file</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 429,
            type: 'GENERIC',
            status: 'DONE',
            content: 'const DOC = "RESOURCE_EXHAUSTED at line 429";'
          }),
          JSON.stringify({
            step_index: 430,
            type: 'GENERIC',
            status: 'ERROR',
            error: 'SyntaxError at router.mjs:429:12'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-quota-warn',
          modelName: 'gemini-4-carbon-high',
          transcriptPath: benignErrTranscript,
          terminationReason: 'ERROR',
          error: 'Command failed at line 429'
        }),
        env,
        encoding: 'utf-8'
      });
      const statusBeforeRealQuotaErr = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(statusBeforeRealQuotaErr.quotaPools.gemini.state, 'LOW_WARNING');

      // Preserve explicit --provider-filter gemini-ui across subsequent --sync-swarm-models calls without flags
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', healthySwarmFile, '--provider-filter', 'gemini-ui'],
        { env, encoding: 'utf-8' }
      );
      const preservedFilterOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--sync-swarm-models', healthySwarmFile], {
          env,
          encoding: 'utf-8'
        })
      );
      assert.equal(preservedFilterOut.providerFilter, 'gemini-ui');

      // Restore 'all' filter before simulating real runtime token exhaustion captured by Stop hook
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', healthySwarmFile, '--provider-filter', 'all'],
        { env, encoding: 'utf-8' }
      );

      // Simulate runtime token exhaustion captured by Stop hook (MAX_TOKEN_BUDGET_EXCEEDED / 429)
      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-quota-warn',
          modelName: 'gemini-4-carbon-high',
          terminationReason: 'ERROR',
          error: 'HTTP 429 RESOURCE_EXHAUSTED: Gemini token quota exceeded'
        }),
        env,
        encoding: 'utf-8'
      });

      // Next PreInvocation turn immediately activates QUOTA_FALLBACK_ACTIVE -> Claude Opus 5.5 (High)
      const failoverTurn = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-quota-warn',
            invocationNum: 0,
            initialNumSteps: 9,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'fai un audit approfondito sul piano architetturale'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(failoverTurn.injectSteps));
      const fallbackStep = failoverTurn.injectSteps.find((s) =>
        /QUOTA_FALLBACK_ACTIVE/.test(s.systemMessage?.systemMessage || '')
      );
      assert.ok(fallbackStep, 'Expected QUOTA_FALLBACK_ACTIVE step in injectSteps');
      assert.match(fallbackStep.systemMessage.systemMessage, /claude-opus-5-5-high/);
      assert.match(
        fallbackStep.systemMessage.metadata.user_markdown,
        /Fallback Quota.*Claude Opus 5\.5 \(High\)/
      );

      // CLI --clear-quota-exhausted clears runtime lock cleanly
      const clearedOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'gemini'], {
          env,
          encoding: 'utf-8'
        })
      );
      assert.equal(clearedOut.quotaExhaustedCleared, true);
      assert.equal(clearedOut.quotaPools.gemini.state, 'LOW_WARNING');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('guards all 7 Red-Team quota failover invariants: modelName="auto" Turn-2 429, no Orchestrator hint on 0% Gemini, no inherit fake-upgrade, BOTH_EXHAUSTED, Claude->Gemini failover, retired slug pruning, and --scan time-travel immunity', () => {
    const STOP_HOOK_SCRIPT = join(__dirname, '..', 'scripts', 'router-stop-hook.mjs');

    // A. Short direct audit prompt ("fai un audit sul lavoro svolto") classifies as HIGH (R6_DEEP_ARCH_TRADEOFF)
    const shortAuditRoute = classifyPromptRoute('fai un audit sul lavoro svolto');
    assert.equal(shortAuditRoute.tier, 'HIGH');
    assert.equal(shortAuditRoute.archetypeId, 'R6_DEEP_ARCH_TRADEOFF');

    // B. Pruning retired slugs in importSwarmModelsCatalog + 6h safety TTL when quota_resets is omitted + -tiered- merge
    const baseNow = Date.parse('2026-12-10T04:00:00Z');
    let staleReg = createDefaultCapabilityRegistry();
    staleReg.liveQuotas = {
      'gemini-3.8-flash-low': { quota_remaining: '0%' },
      'gemini-4-argon-medium': { quota_remaining: '0%' }
    };
    staleReg.swarmDisplayNames = {
      'gemini-3.8-flash-low': 'Gemini 3.8 Flash (Low)'
    };
    staleReg.models['gemini-4-hydrogen-tiered-high'] = {
      displayName: 'gemini-4-hydrogen-tiered-high',
      tier: 'HIGH',
      effort: 'high',
      source: 'auto-discovered',
      samples: 4,
      avgDurationMs: 50000,
      avgOutputTokens: 1200,
      errorRate: 0
    };

    const syncedRes = importSwarmModelsCatalog(
      staleReg,
      {
        models: ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium', 'claude-opus-5-5-high'],
        display_names: {
          'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
          'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
          'claude-opus-5-5-high': 'Claude Opus 5.5 (High)'
        },
        quotas: {
          'gemini-4-neon-medium': { quota_remaining: '0%' }, // missing quota_resets!
          'claude-sonnet-5-5-medium': { quota_remaining: '100%', quota_resets: '2026-12-10T08:00:00Z' },
          'claude-opus-5-5-high': { quota_remaining: '100%', quota_resets: '2026-12-10T08:00:00Z' }
        }
      },
      { providerFilter: 'all', nowMs: baseNow }
    );
    const cleanedSynced = cleanPollutedModelRegistry(syncedRes.registry);
    assert.ok(!cleanedSynced.liveQuotas['gemini-3.8-flash-low'], 'Retired slug must be pruned from liveQuotas');
    assert.ok(!cleanedSynced.models['gemini-4-hydrogen-tiered-high'], '-tiered- slug must merge into human label');
    assert.equal(cleanedSynced.models['gemini 4 hydrogen (high)'].samples, 4);

    // Within 6h, missing quota_resets keeps Gemini EXHAUSTED; after > 6h safety TTL, it self-heals to 100% OK
    assert.equal(evaluateProviderQuotaPools(cleanedSynced, baseNow + 3600_000).gemini.state, 'EXHAUSTED');
    assert.equal(evaluateProviderQuotaPools(cleanedSynced, baseNow + 7 * 3600_000).gemini.state, 'OK');

    // C. Reverse failover (Claude EXHAUSTED -> promotes Gemini 4 / Orchestrator) & BOTH_EXHAUSTED
    let reverseReg = recordProviderQuotaExhaustion(cleanedSynced, 'claude-opus-5-5-high', {
      nowMs: baseNow + 7 * 3600_000
    });
    const revR6 = resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', reverseReg, 'Claude Opus 5.5 (High)', {
      nowMs: baseNow + 7 * 3600_000
    });
    assert.equal(revR6.switchAction, 'QUOTA_FALLBACK_SWITCH');
    assert.equal(revR6.quotaFallback.targetProvider, 'gemini');
    assert.match(revR6.quotaFallback.fallbackUiModel, /Gemini 4/);

    let bothExhaustedReg = recordProviderQuotaExhaustion(reverseReg, 'gemini-4-neon-medium', {
      nowMs: baseNow + 7 * 3600_000
    });
    const bothR6 = resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', bothExhaustedReg, 'Gemini 4 Neon (Low)', {
      nowMs: baseNow + 7 * 3600_000
    });
    assert.equal(bothR6.switchAction, 'QUOTA_BOTH_EXHAUSTED');
    assert.equal(bothR6.quotaFallback.state, 'BOTH_EXHAUSTED');
    assert.equal(bothR6.executionSubagentModel, 'inherit');
    assert.equal(
      resolveSafeSubagentModel('HIGH', bothExhaustedReg, {
        activeUiModel: 'Gemini 4 Carbon (High)',
        nowMs: baseNow + 7 * 3600_000
      }),
      'inherit'
    );

    // D. Mixed-session hint must NEVER recommend Orchestrator when Gemini pool is EXHAUSTED and user is on Claude
    const mixedOnClaude = evaluateMixedSessionOrchestratorHint({
      tierHistory: [
        { tier: 'HIGH', archetypeId: 'R6_DEEP_ARCH_TRADEOFF' },
        { tier: 'LOW', archetypeId: 'R2_QUICK_LOOKUP_MICROEDIT' }
      ],
      mismatchCountInSession: 2,
      currentRoute: classifyPromptRoute('dove si trova validate.mjs?', {
        registry: cleanedSynced,
        activeUiModel: 'Claude Opus 5.5 (High)',
        nowMs: baseNow
      }),
      activeUiModel: 'Claude Opus 5.5 (High)',
      registry: cleanedSynced,
      nowMs: baseNow
    });
    assert.equal(mixedOnClaude.shouldSuggest, false);

    // E. End-to-end hooks: P0-1 (Stop hook with modelName="auto" & Turn-2 pre-response 429),
    //    P1-1 (no Orchestrator in 2nd lightweight turn on Claude), P1-2 (no Model: inherit fake upgrade),
    //    and P2-1 (--scan historical swarm time-travel immunity)
    const tmpRoot = mkdtempSync(join(tmpdir(), 'adaptive-router-redteam-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const brainDir = join(tmpRoot, 'brain');
      const builtinDir = join(tmpRoot, 'builtin');
      const oldConvDir = join(brainDir, 'zzz-historical-conv', '.system_generated', 'logs');
      const liveConvDir = join(brainDir, 'conv-auto-429', '.system_generated', 'logs');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(builtinDir, { recursive: true });
      mkdirSync(oldConvDir, { recursive: true });
      mkdirSync(liveConvDir, { recursive: true });
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v1-rt', 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BRAIN_DIR: brainDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      const swarmFile = join(tmpRoot, 'swarm.json');
      writeFileSync(
        swarmFile,
        JSON.stringify({
          models: [
            'gemini-4-hydrogen-low',
            'gemini-4-carbon-high',
            'claude-sonnet-5-5-low',
            'claude-opus-5-5-high'
          ],
          display_names: {
            'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
            'claude-opus-5-5-high': 'Claude Opus 5.5 (High)'
          },
          quotas: {
            'gemini-4-hydrogen-low': { quota_remaining: '50%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-carbon-high': { quota_remaining: '50%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-sonnet-5-5-low': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-opus-5-5-high': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        }),
        'utf-8'
      );
      const calFile = join(tmpRoot, 'cal.json');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['antigravity.google', 'anthropic.com'],
          calibratedFamilies: {
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Hydrogen.' },
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Carbon.' },
            'Claude Sonnet 5.5': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Sonnet.' },
            'Claude Opus 5.5': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Opus.' }
          }
        }),
        'utf-8'
      );
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', swarmFile, '--apply-calibration', calFile],
        { env, encoding: 'utf-8' }
      );

      // P2-1: Historical transcript in brain/ contains an ancient Gemini-only swarm{action:"models"} output:
      // scanBrainForCapabilities (--scan) MUST NOT overwrite today's Claude+Gemini availableRoster!
      writeFileSync(
        join(oldConvDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            created_at: '2025-01-01T00:00:00Z',
            content: '<USER_REQUEST>vecchia chat</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'GENERIC',
            created_at: '2025-01-01T00:00:02Z',
            content:
              '{"models":["gemini-3.8-flash-low"],"display_names":{"gemini-3.8-flash-low":"Gemini 3.8 Flash (Low)"}}'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      const scanRes = scanBrainForCapabilities({ brainDir, analyticsDir, builtinDir });
      assert.ok(
        scanRes.registry.availableRoster.includes('claude-opus-5-5-high'),
        '--scan must never overwrite availableRoster from historical transcripts'
      );

      // P0-1: Turn 1 ran on Gemini 4 Carbon (High); Turn 2 crashes immediately with HTTP 429 BEFORE PLANNER_RESPONSE,
      // and Stop hook receives modelName: "auto"!
      const liveTranscript = join(liveConvDir, 'transcript.jsonl');
      writeFileSync(
        liveTranscript,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            created_at: '2026-12-10T03:00:00Z',
            content: '<USER_REQUEST>primo turno</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            model: 'Gemini 4 Carbon (High)',
            output_tokens: 300,
            created_at: '2026-12-10T03:00:10Z'
          }),
          JSON.stringify({
            step_index: 2,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            created_at: '2026-12-10T03:01:00Z',
            content: '<USER_REQUEST>fai un audit sul lavoro svolto</USER_REQUEST>'
          })
        ].join('\n') + '\n',
        'utf-8'
      );

      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-auto-429',
          modelName: 'auto',
          transcriptPath: liveTranscript,
          terminationReason: 'ERROR',
          error: 'HTTP 429 RESOURCE_EXHAUSTED: quota exceeded'
        }),
        env,
        encoding: 'utf-8'
      });

      const statusAfterAuto429 = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(
        statusAfterAuto429.quotaPools.gemini.state,
        'EXHAUSTED',
        'Stop hook must resolve active model across full transcript even when payload.modelName === "auto"'
      );

      // P1-2: User is now on Claude Sonnet 5.5 (Low) while Gemini is EXHAUSTED and sends an R6 audit prompt:
      // PreInvocation MUST NOT recommend `subagent ... (Model: inherit)` as a fake 1-click upgrade!
      const claudeLowAudit = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-claude-low-r6',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'claude-sonnet-5-5-low',
            lastUserInput: 'fai un audit sul lavoro svolto'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(claudeLowAudit.injectSteps));
      const upgradeSysMsg = claudeLowAudit.injectSteps[0].systemMessage.systemMessage;
      assert.match(upgradeSysMsg, /UNDERPROVISIONED_UI_MODEL/);
      assert.match(upgradeSysMsg, /\(Recommended\) Ho selezionato Claude Opus 5\.5 \(High\)/);
      assert.doesNotMatch(upgradeSysMsg, /\(Recommended\) Esegui subito in 1-click tramite subagent/);

      // P1-1: User is on Claude Opus 5.5 (High) for 2 consecutive lightweight R2 turns while Gemini is EXHAUSTED:
      // 0-click downgrade banner must recommend Claude Sonnet 5.5 (Low) and MUST NOT suggest Orchestrator!
      execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-claude-over',
          invocationNum: 0,
          initialNumSteps: 1,
          modelName: 'claude-opus-5-5-high',
          lastUserInput: 'dove si trova il file validate.mjs?'
        }),
        env,
        encoding: 'utf-8'
      });
      const claudeLight2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-claude-over',
            invocationNum: 0,
            initialNumSteps: 4,
            modelName: 'claude-opus-5-5-high',
            lastUserInput: 'correggi il typo nel titolo di README.md'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      const overMd = claudeLight2.injectSteps[0].systemMessage.metadata.user_markdown;
      assert.match(overMd, /Claude Sonnet 5\.5 \(Low\)/);
      assert.doesNotMatch(overMd, /Orchestrator/);

      // Symmetry checks: (1) primaryUiModel calibrated to Claude never carries recommendedOrchestrator,
      // (2) 2 lightweight turns on Gemini High while ONLY Claude is exhausted still fire downgrade + reset counter,
      // (3) CLI --mark-quota-exhausted rejects invalid provider names with exit code 1.
      const claudePrimaryReg = applyOfficialDocsCalibration(cleanedSynced, {
        archetypeTargets: {
          R6_DEEP_ARCH_TRADEOFF: {
            primaryUiModel: 'Claude Opus 5.5 (High)',
            alternativeUiModel: 'Claude Opus 5.5 (Medium)',
            subagentModel: 'pro',
            subagentType: 'research'
          }
        }
      });
      const claudePrimaryR6 = resolveLutRoute(
        'R6_DEEP_ARCH_TRADEOFF',
        claudePrimaryReg,
        'Claude Sonnet 5.5 (Low)',
        { nowMs: baseNow }
      );
      assert.equal(claudePrimaryR6.recommendedOrchestrator, null);

      execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'all'], {
        env,
        encoding: 'utf-8'
      });
      execFileSync(process.execPath, [CLI_SCRIPT, '--mark-quota-exhausted', 'claude'], {
        env,
        encoding: 'utf-8'
      });
      execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-gem-over-claude-zero',
          invocationNum: 0,
          initialNumSteps: 1,
          modelName: 'gemini-4-carbon-high',
          lastUserInput: 'dove si trova il file validate.mjs?'
        }),
        env,
        encoding: 'utf-8'
      });
      const gemLight2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-gem-over-claude-zero',
            invocationNum: 0,
            initialNumSteps: 4,
            modelName: 'gemini-4-carbon-high',
            lastUserInput: 'correggi il typo nel titolo di README.md'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(gemLight2.injectSteps));
      assert.match(
        gemLight2.injectSteps[0].systemMessage.metadata.user_markdown,
        /Orchestrator \(Carbon\)/
      );

      assert.throws(() => {
        execFileSync(process.execPath, [CLI_SCRIPT, '--mark-quota-exhausted', 'unknown-provider'], {
          env,
          encoding: 'utf-8'
        });
      });

      // Additional checks: (4) subagent tiers ('pro', 'flash', 'flash_lite') resolve to 'gemini',
      // (5) --clear-quota-exhausted accepts model slugs and rejects typos ('gemni') instead of wiping 'all',
      // (6) evaluateUiModelAlignment recommends Gemini when Claude is EXHAUSTED,
      // (7) Turn-1 modelName="auto" emits BOTH_EXHAUSTED banner when both pools are 0% and QUOTA_FALLBACK_ACTIVE when Gemini is 0%,
      // (8) external tool step HTTP 429 (type: GENERIC / tool: run_command) never locks LLM quota.
      assert.equal(extractModelProvider('pro'), 'gemini');
      assert.equal(extractModelProvider('flash'), 'gemini');
      assert.equal(extractModelProvider('flash_lite'), 'gemini');

      const alignClaudeZero = evaluateUiModelAlignment(
        'HIGH',
        'Claude Sonnet 5.5 (Low)',
        reverseReg,
        { nowMs: baseNow + 7 * 3600_000 }
      );
      assert.match(alignClaudeZero.recommendation, /Gemini 4 Carbon/);

      assert.throws(() => {
        execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'gemni'], {
          env,
          encoding: 'utf-8'
        });
      });
      const clearBySlug = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_SCRIPT, '--clear-quota-exhausted', 'claude-opus-5-5-high'],
          { env, encoding: 'utf-8' }
        )
      );
      assert.equal(clearBySlug.target, 'claude');
      assert.equal(clearBySlug.quotaPools.claude.state, 'OK');

      // External tool HTTP 429 inside transcript must NOT lock Gemini quota on Stop hook
      const tool429Transcript = join(tmpRoot, 'tool-429.jsonl');
      writeFileSync(
        tool429Transcript,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            content: '<USER_REQUEST>chiama gh api</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            model: 'Gemini 4 Carbon (High)'
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            tool: 'run_command',
            status: 'ERROR',
            error: 'gh api failed: HTTP 429 rate limit exceeded'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'all'], {
        env,
        encoding: 'utf-8'
      });
      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-tool-429',
          modelName: 'auto',
          transcriptPath: tool429Transcript,
          terminationReason: 'ERROR',
          error: ''
        }),
        env,
        encoding: 'utf-8'
      });
      const afterTool429 = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(afterTool429.quotaPools.gemini.state, 'OK');

      // Turn-1 modelName="auto" with Gemini EXHAUSTED -> includes QUOTA_FALLBACK_ACTIVE; with BOTH EXHAUSTED -> emits Quote Esaurite
      execFileSync(process.execPath, [CLI_SCRIPT, '--mark-quota-exhausted', 'pro'], {
        env,
        encoding: 'utf-8'
      });
      const autoTurn1GemZero = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-auto-t1-gem0',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'auto',
            lastUserInput: 'fai un audit sul lavoro svolto'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.match(autoTurn1GemZero.injectSteps[0].systemMessage.systemMessage, /QUOTA_FALLBACK_ACTIVE/);

      execFileSync(process.execPath, [CLI_SCRIPT, '--mark-quota-exhausted', 'claude'], {
        env,
        encoding: 'utf-8'
      });
      const autoTurn1BothZero = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-auto-t1-both0',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'auto',
            lastUserInput: 'fai un audit sul lavoro svolto'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.match(
        autoTurn1BothZero.injectSteps[0].systemMessage.metadata.user_markdown,
        /Quote Esaurite/
      );

      // Final invariants: (9) Provider-affinity consistency when Claude is selected while Gemini is healthy (> 0%),
      // (10) clearProviderQuotaExhaustion clears synced 0% liveQuotas entries too,
      // (11) Single-provider Gemini-only catalog at 0% triggers QUOTA_BOTH_EXHAUSTED without recommending unavailable Claude,
      // (12) Malformed resetsIso falls back to valid ISO timestamp, and snake_case/omitted terminationReason catches terminal ERROR_MESSAGE.
      const healthyMultiReg = importSwarmModelsCatalog(
        createDefaultCapabilityRegistry(),
        {
          models: ['gemini-4-carbon-high', 'claude-sonnet-5-5-low', 'claude-opus-5-5-high'],
          display_names: {
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
            'claude-opus-5-5-high': 'Claude Opus 5.5 (High)'
          },
          quotas: {
            'gemini-4-carbon-high': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-sonnet-5-5-low': { quota_remaining: '95%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-opus-5-5-high': { quota_remaining: '95%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        },
        { providerFilter: 'all', nowMs: baseNow }
      ).registry;
      const claudeAffinityRoute = classifyPromptRoute('fai un audit sul lavoro svolto', {
        registry: healthyMultiReg,
        activeUiModel: 'Claude Sonnet 5.5 (Low)',
        nowMs: baseNow
      });
      assert.equal(claudeAffinityRoute.lutRoute.recommendedUiModel, 'Claude Opus 5.5 (High)');
      assert.equal(claudeAffinityRoute.subagentModel, 'inherit');
      assert.match(claudeAffinityRoute.alignment.recommendation, /Claude Opus 5\.5 \(High\)/);

      // Clear synced 0% liveQuotas entry in cleanedSynced
      const clearedFromLiveZero = clearProviderQuotaExhaustion(cleanedSynced, 'gemini');
      assert.equal(evaluateProviderQuotaPools(clearedFromLiveZero, baseNow).gemini.state, 'OK');

      // Single-provider Gemini-only catalog at 0% (no Claude in catalog at all)
      const singleProvZeroReg = importSwarmModelsCatalog(
        createDefaultCapabilityRegistry(),
        {
          models: ['gemini-4-hydrogen-low', 'gemini-4-carbon-high'],
          display_names: {
            'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)'
          },
          quotas: {
            'gemini-4-hydrogen-low': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-carbon-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        },
        { providerFilter: 'gemini-ui', nowMs: baseNow }
      ).registry;
      const singleProvRoute = classifyPromptRoute('fai un audit sul lavoro svolto', {
        registry: singleProvZeroReg,
        activeUiModel: 'Gemini 4 Hydrogen (Low)',
        nowMs: baseNow
      });
      assert.equal(singleProvRoute.lutRoute.switchAction, 'QUOTA_BOTH_EXHAUSTED');
      assert.doesNotMatch(singleProvRoute.alignment.recommendation, /Claude/);

      // Malformed resetsIso sanitized to valid ISO string
      const malformedResetReg = recordProviderQuotaExhaustion(
        createDefaultCapabilityRegistry(),
        'gemini',
        { nowMs: baseNow, resetsIso: 'not-a-valid-date' }
      );
      assert.ok(Number.isFinite(Date.parse(malformedResetReg.providerQuotaState.gemini.resetsIso)));

      // Omitted terminationReason with terminal ERROR_MESSAGE step in transcript locks pool on Stop hook
      execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'all'], {
        env,
        encoding: 'utf-8'
      });
      const errMsgStepTranscript = join(tmpRoot, 'errmsg-step.jsonl');
      writeFileSync(
        errMsgStepTranscript,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            content: '<USER_REQUEST>test</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            model: 'Claude Opus 5.5 (High)'
          }),
          JSON.stringify({
            step_index: 2,
            type: 'ERROR_MESSAGE',
            source: 'SYSTEM',
            errorMessage: 'RESOURCE_EXHAUSTED: token quota reached'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-errmsg-step',
          modelName: 'auto',
          transcriptPath: errMsgStepTranscript
        }),
        env,
        encoding: 'utf-8'
      });
      const afterErrMsgStep = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(afterErrMsgStep.quotaPools.claude.state, 'EXHAUSTED');

      // (13) Retry UI / Reactive Wakeup on identical user turn count & prompt right after Stop-hook 429 STILL emits QUOTA_FALLBACK_ACTIVE!
      execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'all'], {
        env,
        encoding: 'utf-8'
      });
      const retryTranscript = join(tmpRoot, 'retry-429.jsonl');
      writeFileSync(
        retryTranscript,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>fai un audit sul lavoro svolto</USER_REQUEST>'
        }) + '\n',
        'utf-8'
      );
      // Initial PreInvocation before 429
      execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-ui-retry',
          invocationNum: 0,
          initialNumSteps: 1,
          modelName: 'gemini-4-carbon-high',
          transcriptPath: retryTranscript,
          lastUserInput: 'fai un audit sul lavoro svolto'
        }),
        env,
        encoding: 'utf-8'
      });
      // Stop hook records CORTEX_STEP_TYPE_ERROR_MESSAGE with content field
      writeFileSync(
        retryTranscript,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            content: '<USER_REQUEST>fai un audit sul lavoro svolto</USER_REQUEST>'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
            source: 'SYSTEM',
            content: 'HTTP 429 RESOURCE_EXHAUSTED: Gemini quota reached'
          })
        ].join('\n') + '\n',
        'utf-8'
      );
      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-ui-retry',
          modelName: 'auto',
          transcriptPath: retryTranscript
        }),
        env,
        encoding: 'utf-8'
      });
      // User clicks Retry (same USER_EXPLICIT count = 1, same lastUserInput) -> PreInvocation MUST fire QUOTA_FALLBACK_ACTIVE!
      const retryPreOut = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-ui-retry',
            invocationNum: 0,
            initialNumSteps: 2,
            modelName: 'gemini-4-carbon-high',
            transcriptPath: retryTranscript,
            lastUserInput: 'fai un audit sul lavoro svolto'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(retryPreOut.injectSteps), 'Retry after 429 must emit failover step');
      assert.match(retryPreOut.injectSteps[0].systemMessage.systemMessage, /QUOTA_FALLBACK_ACTIVE/);

      // (14) Heterogeneous intra-provider quotas in a full multi-provider catalog (Gemini=0%, Opus=0% reset 05:00Z, Sonnet=85% reset 08:00Z):
      // - User on Sonnet Medium (85%) gets state='OK' (NO false 85% LOW_WARNING!).
      // - User on Gemini (0%) on R6 skips exhausted Opus (0%) and promotes healthy Claude Sonnet 5.5 (High) in BOTH recommendedUiModel AND quotaFallback.fallbackModelSlug!
      // - Fresh swarm sync with Sonnet=85% & Opus=0% clears stale pool-wide providerQuotaState.claude!
      const priorLockedClaude = recordProviderQuotaExhaustion(createDefaultCapabilityRegistry(), 'claude', {
        nowMs: baseNow
      });
      const heteroMultiReg = importSwarmModelsCatalog(
        priorLockedClaude,
        {
          models: [
            'gemini-4-carbon-high',
            'claude-opus-5-5-medium',
            'claude-opus-5-5-high',
            'claude-sonnet-5-5-medium',
            'claude-sonnet-5-5-high'
          ],
          display_names: {
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
            'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
            'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
            'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)'
          },
          quotas: {
            'gemini-4-carbon-high': { quota_remaining: '0%', quota_resets: '2026-12-10T06:00:00Z' },
            'claude-opus-5-5-medium': { quota_remaining: '0%', quota_resets: '2026-12-10T05:00:00Z' },
            'claude-opus-5-5-high': { quota_remaining: '0%', quota_resets: '2026-12-10T05:00:00Z' },
            'claude-sonnet-5-5-medium': { quota_remaining: '85%', quota_resets: '2026-12-10T08:00:00Z' },
            'claude-sonnet-5-5-high': { quota_remaining: '85%', quota_resets: '2026-12-10T08:00:00Z' }
          }
        },
        { providerFilter: 'all', nowMs: baseNow }
      ).registry;
      const heteroPools = evaluateProviderQuotaPools(heteroMultiReg, baseNow);
      assert.equal(heteroPools.claude.exhausted, false, 'Pool must not collapse when Sonnet has 85%');
      assert.equal(heteroPools.claude.partiallyExhausted, true);
      assert.equal(heteroPools.claude.lowWarning, false, '85% Sonnet must not trigger pool LOW_WARNING');
      assert.equal(heteroPools.claude.resetsIso, '2026-12-10T05:00:00Z');

      const sonnetR4Healthy = resolveLutRoute(
        'R4_SINGLE_MODULE_DEV',
        heteroMultiReg,
        'Claude Sonnet 5.5 (Medium)',
        { nowMs: baseNow }
      );
      assert.equal(sonnetR4Healthy.quotaFallback.active, false);
      assert.equal(sonnetR4Healthy.quotaFallback.state, 'OK');

      const gemR6ToHealthySonnet = resolveLutRoute(
        'R6_DEEP_ARCH_TRADEOFF',
        heteroMultiReg,
        'Gemini 4 Carbon (High)',
        { nowMs: baseNow }
      );
      assert.equal(gemR6ToHealthySonnet.switchAction, 'QUOTA_FALLBACK_SWITCH');
      assert.equal(gemR6ToHealthySonnet.recommendedUiModel, 'Claude Sonnet 5.5 (High)');
      assert.equal(gemR6ToHealthySonnet.quotaFallback.fallbackUiModel, 'Claude Sonnet 5.5 (High)');
      assert.equal(gemR6ToHealthySonnet.quotaFallback.fallbackModelSlug, 'claude-sonnet-5-5-high');

      // Transient 429 followed by a successful PLANNER_RESPONSE in the same turn must return '' (recovered!)
      const recoveredTurnJsonl = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>test</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'ERROR_MESSAGE',
          source: 'SYSTEM',
          errorMessage: 'HTTP 429 transient rate limit'
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'Gemini 4 Carbon (High)',
          content: 'Risposta completata con successo dopo retry automatico.'
        })
      ].join('\n');
      execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'all'], {
        env,
        encoding: 'utf-8'
      });
      const recoveredTranscriptPath = join(tmpRoot, 'recovered-429.jsonl');
      writeFileSync(recoveredTranscriptPath, recoveredTurnJsonl + '\n', 'utf-8');
      execFileSync(process.execPath, [STOP_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-recovered-429',
          modelName: 'auto',
          transcriptPath: recoveredTranscriptPath
        }),
        env,
        encoding: 'utf-8'
      });
      const afterRecovered429 = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(afterRecovered429.quotaPools.gemini.state, 'OK');

      // (15) Non-swarm tool step (read_file) without created_at reading a fixture JSON must NEVER overwrite synced roster
      const fixtureReadTranscript = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>leggi fixture</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          tool: 'read_file',
          content:
            '{"models":["gemini-3.8-flash-low"],"display_names":{"gemini-3.8-flash-low":"Gemini 3.8 Flash (Low)"}}'
        })
      ].join('\n');
      const afterFixtureRead = discoverCapabilitiesFromTranscript(fixtureReadTranscript, healthyMultiReg);
      assert.ok(afterFixtureRead.registry.availableRoster.includes('claude-opus-5-5-high'));

      // (16) Shared 6h TTL in resolveModelEffectivePct, no X->X self-switch when only active model has quota,
      //      and strict --provider-filter validation
      assert.equal(normalizeProviderFilter('claude'), 'claude-ui');
      assert.equal(normalizeProviderFilter('gemini'), 'gemini-ui');
      assert.equal(normalizeProviderFilter('--json'), null);
      assert.throws(() => {
        execFileSync(
          process.execPath,
          [CLI_SCRIPT, '--sync-swarm-models', swarmFile, '--provider-filter', 'invalid-filter'],
          { env, encoding: 'utf-8' }
        );
      });

      const unreset5PctReg = importSwarmModelsCatalog(
        createDefaultCapabilityRegistry(),
        {
          models: ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium'],
          display_names: {
            'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
            'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)'
          },
          quotas: {
            'gemini-4-neon-medium': { quota_remaining: '5%' },
            'claude-sonnet-5-5-medium': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        },
        { providerFilter: 'all', nowMs: baseNow }
      ).registry;
      // After > 6h, missing quota_resets heals to 100% in BOTH pool summary and resolveLutRoute (zero stale LOW_WARNING!)
      const healed5PctRoute = resolveLutRoute(
        'R4_SINGLE_MODULE_DEV',
        unreset5PctReg,
        'Gemini 4 Neon (Medium)',
        { nowMs: baseNow + 7 * 3600_000 }
      );
      assert.equal(healed5PctRoute.quotaFallback.state, 'OK');
      assert.equal(healed5PctRoute.quotaFallback.active, false);

      // Only Claude Sonnet 5.5 (Low) has quota left (Gemini=0%, Opus=0%): active Claude Sonnet 5.5 (Low) on R6 must NOT emit X->X ASK_1CLICK_UPGRADE
      const onlySonnetLowReg = importSwarmModelsCatalog(
        createDefaultCapabilityRegistry(),
        {
          models: ['gemini-4-carbon-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low'],
          display_names: {
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
            'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)'
          },
          quotas: {
            'gemini-4-carbon-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-opus-5-5-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-sonnet-5-5-low': { quota_remaining: '75%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        },
        { providerFilter: 'all', nowMs: baseNow }
      ).registry;
      const noSelfSwitchR6 = classifyPromptRoute('fai un audit sul lavoro svolto', {
        registry: onlySonnetLowReg,
        activeUiModel: 'Claude Sonnet 5.5 (Low)',
        nowMs: baseNow
      });
      assert.equal(noSelfSwitchR6.lutRoute.switchAction, 'NONE');
      assert.doesNotMatch(noSelfSwitchR6.alignment.recommendation, /Claude Opus 5\.5 \(High\)/);

      // (17) Brand-new un-synced server-side model ('gemini-4-xenon-high') and '-tiered-' runtime slug ('gemini-4-carbon-tiered-high')
      //      must NEVER trigger a false 0% QUOTA_FALLBACK_SWITCH when their pool is healthy!
      assert.equal(
        resolveRuntimeModelSlug('gemini-4-carbon-tiered-high', healthyMultiReg),
        'gemini-4-carbon-high'
      );
      const newXenonRoute = resolveLutRoute(
        'R6_DEEP_ARCH_TRADEOFF',
        healthyMultiReg,
        'gemini-4-xenon-high',
        { nowMs: baseNow }
      );
      assert.notEqual(newXenonRoute.switchAction, 'QUOTA_FALLBACK_SWITCH');
      assert.equal(newXenonRoute.quotaFallback.active, false);

      const tieredCarbonRoute = resolveLutRoute(
        'R6_DEEP_ARCH_TRADEOFF',
        healthyMultiReg,
        'gemini-4-carbon-tiered-high',
        { nowMs: baseNow }
      );
      assert.equal(tieredCarbonRoute.switchAction, 'NONE');
      assert.equal(tieredCarbonRoute.quotaFallback.active, false);

      // Heterogeneous Claude pool exposes healthy Sonnet High in claudeFallbackUiModel & runtime lock empties healthySlugs
      assert.equal(gemR6ToHealthySonnet.claudeFallbackUiModel, 'Claude Sonnet 5.5 (High)');
      assert.equal(gemR6ToHealthySonnet.claudeFallbackSlug, 'claude-sonnet-5-5-high');
      const runtimeLockedPools = evaluateProviderQuotaPools(
        recordProviderQuotaExhaustion(healthyMultiReg, 'claude', { nowMs: baseNow }),
        baseNow
      );
      assert.deepEqual(runtimeLockedPools.claude.healthySlugs, []);

      assert.throws(() => {
        execFileSync(process.execPath, [CLI_SCRIPT, '--sync-swarm-models', '--lut'], {
          env,
          encoding: 'utf-8'
        });
      });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('detects Orchestrator Plan-Execute context without false read_file triggers and routes invoke_subagent and swarm mechanically via PreToolUse', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'ag-router-pretool-'));
    const analyticsDir = join(tmpRoot, 'analytics');
    const brainDir = join(tmpRoot, 'brain');
    mkdirSync(analyticsDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });

    try {
      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BRAIN_DIR: brainDir,
        ANTIGRAVITY_BUILTIN_DIR: join(tmpRoot, 'no-builtin')
      };

      // Seed full multi-provider calibrated registry (Gemini 4 + Orchestrator + Claude 5.5)
      const baseNow = Date.now();
      const fullSwarmPayload = {
        models: [
          'gemini-4-carbon-high',
          'gemini-4-neon-medium',
          'gemini-4-hydrogen-low',
          'gemini-4-hydrogen-medium',
          'gemini-4-hydrogen-high',
          'gemini-pro-orchestrator',
          'claude-sonnet-5-5-low',
          'claude-sonnet-5-5-medium',
          'claude-opus-5-5-high'
        ],
        display_names: {
          'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
          'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
          'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
          'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen (Medium)',
          'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
          'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
          'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
          'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
          'claude-opus-5-5-high': 'Claude Opus 5.5 (High)'
        },
        quotas: {
          'gemini-4-carbon-high': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
          'gemini-4-neon-medium': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
          'gemini-4-hydrogen-low': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
          'gemini-4-hydrogen-medium': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
          'gemini-4-hydrogen-high': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
          'gemini-pro-orchestrator': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' },
          'claude-sonnet-5-5-low': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' },
          'claude-sonnet-5-5-medium': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' },
          'claude-opus-5-5-high': { quota_remaining: '100%', quota_resets: '2099-01-01T00:00:00Z' }
        }
      };
      const syncedFile = join(tmpRoot, 'swarm-pretool.json');
      const calFile = join(tmpRoot, 'cal-pretool.json');
      writeFileSync(syncedFile, JSON.stringify(fullSwarmPayload), 'utf-8');
      writeFileSync(
        calFile,
        JSON.stringify({
          sourceDocs: ['https://antigravity.google/docs/models.md'],
          calibratedFamilies: {
            'Gemini 4 Carbon': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Frontier heavy' },
            'Gemini 4 Neon': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Balanced coding' },
            'Gemini 4 Hydrogen': { roleClass: 'FAST_EXECUTION', officialSummaryIt: 'Fast lookup' },
            'Orchestrator': { roleClass: 'DYNAMIC_ORCHESTRATOR', officialSummaryIt: 'Dynamic orchestrator' },
            'Claude Sonnet 5.5': { roleClass: 'EFFICIENT_CODING', officialSummaryIt: 'Claude coding' },
            'Claude Opus 5.5': { roleClass: 'FRONTIER_HEAVYWEIGHT', officialSummaryIt: 'Claude frontier' }
          },
          archetypeTargets: {
            R1_MECHANICAL_OPS: { primaryUiModel: 'Gemini 4 Hydrogen (Low)', claudeFallbackUiModel: 'Claude Sonnet 5.5 (Low)', subagentModel: 'flash_lite', subagentType: 'self' },
            R2_QUICK_LOOKUP_MICROEDIT: { primaryUiModel: 'Gemini 4 Hydrogen (Low)', claudeFallbackUiModel: 'Claude Sonnet 5.5 (Low)', subagentModel: 'flash_lite', subagentType: 'research' },
            R3_CODE_INSPECTION: { primaryUiModel: 'Gemini 4 Neon (Medium)', claudeFallbackUiModel: 'Claude Sonnet 5.5 (Medium)', subagentModel: 'flash', subagentType: 'research' },
            R4_SINGLE_MODULE_DEV: { primaryUiModel: 'Gemini 4 Neon (Medium)', alternativeUiModel: 'Orchestrator (Neon)', claudeFallbackUiModel: 'Claude Sonnet 5.5 (Medium)', subagentModel: 'flash', subagentType: 'self' },
            R5_MULTI_FILE_REFACTOR: { primaryUiModel: 'Orchestrator (Carbon)', alternativeUiModel: 'Orchestrator (Neon)', claudeFallbackUiModel: 'Claude Opus 5.5 (High)', subagentModel: 'pro', subagentType: 'self' },
            R6_DEEP_ARCH_TRADEOFF: { primaryUiModel: 'Gemini 4 Carbon (High)', alternativeUiModel: 'Gemini 4 Neon (High)', claudeFallbackUiModel: 'Claude Opus 5.5 (High)', subagentModel: 'pro', subagentType: 'research' }
          }
        }),
        'utf-8'
      );
      execFileSync(process.execPath, [CLI_SCRIPT, '--sync-swarm-models', syncedFile, '--apply-calibration', calFile], {
        env,
        encoding: 'utf-8'
      });

      const statusOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--status', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(statusOut.preToolSubagentRouting?.enabled, true);
      assert.deepEqual(statusOut.preToolSubagentRouting?.interceptedTools, ['invoke_subagent', 'swarm']);

      // 1. Transcript Plan->Execute context detection & resolveActiveUiModelFromTranscript preservation
      const orchTranscriptPath = join(tmpRoot, 'orch-plan-exec.jsonl');
      const orchSteps = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content:
            '<USER_REQUEST>Refactor router</USER_REQUEST>\n<USER_SETTINGS_CHANGE>Changed `Model Selection` from None to Orchestrator (Carbon).</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'gemini-4-carbon-high',
          tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'Step 1' } }]
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'gemini-4-hydrogen-high',
          content: 'Executing step 1'
        })
      ];
      writeFileSync(orchTranscriptPath, orchSteps.join('\n') + '\n', 'utf-8');
      assert.equal(resolveActiveUiModelFromTranscript(orchTranscriptPath), 'Orchestrator (Carbon)');
      assert.deepEqual(
        detectOrchestratorContext({ activeUiModel: 'gemini-4-hydrogen-high', transcriptSource: orchTranscriptPath }),
        { isOrchestrator: true, reason: 'plan_execute_protocol' }
      );

      // Must suppress false Carbon -> Hydrogen switch banner in router-pre-hook.mjs during Plan/Execute
      execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: 'conv-orch-pe',
          invocationNum: 0,
          initialNumSteps: 1,
          modelName: 'gemini-4-carbon-high',
          transcriptPath: orchTranscriptPath,
          lastUserInput: 'Refactor router'
        }),
        env,
        encoding: 'utf-8'
      });
      const execLegBanner = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-orch-pe',
            invocationNum: 1,
            initialNumSteps: 2,
            modelName: 'gemini-4-hydrogen-high',
            transcriptPath: orchTranscriptPath,
            lastUserInput: 'Refactor router'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(execLegBanner, {});

      // False trigger guard: mentioning "exit_plan_mode" inside a read_file step content must NOT classify static Gemini as Orchestrator
      const readDocTranscript = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>Leggi codice</USER_REQUEST>\n<USER_SETTINGS_CHANGE>Changed `Model Selection` from None to Gemini 4 Carbon (High).</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          tool: 'read_file',
          content: 'Found exit_plan_mode in docs and enter_plan_mode comments'
        })
      ].join('\n');
      assert.equal(
        detectOrchestratorContext({ activeUiModel: 'Gemini 4 Carbon (High)', transcriptSource: readDocTranscript }).isOrchestrator,
        false
      );

      // Cross-turn turn-boundary isolation: static Gemini turn 2 must NOT inherit turn 1's exit_plan_mode
      const crossTurnTranscript = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>Pianifica</USER_REQUEST>\n<USER_SETTINGS_CHANGE>Changed `Model Selection` from None to Gemini 4 Carbon (High).</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'gemini-4-carbon-high',
          tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'Done' } }]
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>Adesso solo una domanda veloce</USER_REQUEST>'
        })
      ].join('\n');
      assert.deepEqual(
        detectOrchestratorContext({ activeUiModel: 'Gemini 4 Carbon (High)', transcriptSource: crossTurnTranscript }),
        { isOrchestrator: false, reason: null }
      );

      // Fresh transcript <USER_SETTINGS_CHANGE> to Claude must beat stale .route cache when payload.modelName is 'auto'
      const staleRouteConvId = 'conv-stale-route-vs-transcript';
      writeFileSync(
        join(analyticsDir, `.route_${staleRouteConvId}.json`),
        JSON.stringify({ conversationId: staleRouteConvId, activeUiModel: 'Gemini 4 Carbon (High)' }),
        'utf-8'
      );
      const midTurnClaudeTranscript = join(tmpRoot, 'mid-turn-claude.jsonl');
      writeFileSync(
        midTurnClaudeTranscript,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>Browse</USER_REQUEST>\n<USER_SETTINGS_CHANGE>Changed `Model Selection` from Gemini 4 Carbon (High) to Claude Sonnet 5.5 (Medium).</USER_SETTINGS_CHANGE>'
        }) + '\n',
        'utf-8'
      );
      assert.deepEqual(
        JSON.parse(
          execFileSync(process.execPath, [PRE_TOOL_HOOK_SCRIPT], {
            input: JSON.stringify({
              conversationId: staleRouteConvId,
              modelName: 'auto',
              transcriptPath: midTurnClaudeTranscript,
              toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Model: 'flash', Prompt: 'Open UI' } }
            }),
            env,
            encoding: 'utf-8'
          })
        ),
        { decision: 'allow', overwrite: { Model: 'inherit' } }
      );

      // FORCE_LOW flag in swarm add overrides heavy brief, and swarm model skips non-concrete Orchestrator fallback slug
      execFileSync(process.execPath, [CLI_SCRIPT, '--clear-quota-exhausted', 'all'], { env, encoding: 'utf-8' });
      const loadedReg = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--status', '--json'], { env, encoding: 'utf-8' })
      );
      const forcedLowSwarm = resolvePreToolSubagentRouting(
        {
          toolName: 'swarm',
          toolArgs: { action: 'add', name: 'w-low', brief: 'Rifattorizza i moduli multi-file' },
          isOrchestrator: true,
          lastUserInput: 'usa flash_lite --low'
        },
        { registry: loadedReg }
      );
      assert.equal(forcedLowSwarm.overwrite?.model, 'gemini-4-hydrogen-low');

      const partialClaudeSwapReg = importSwarmModelsCatalog(
        createDefaultCapabilityRegistry(),
        {
          models: ['gemini-4-carbon-high', 'gemini-4-hydrogen-low', 'claude-opus-5-5-high'],
          display_names: {
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
            'claude-opus-5-5-high': 'Claude Opus 5.5 (High)'
          },
          quotas: {
            'gemini-4-carbon-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-hydrogen-low': { quota_remaining: '80%', quota_resets: '2099-01-01T00:00:00Z' },
            'claude-opus-5-5-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        },
        { providerFilter: 'all', nowMs: baseNow }
      ).registry;
      const modelSwapFallback = resolvePreToolSubagentRouting(
        {
          toolName: 'swarm',
          toolArgs: { action: 'model', name: 'w-swap', model: 'claude-opus-5-5-high' },
          lastUserInput: 'fai un audit architetturale'
        },
        { registry: partialClaudeSwapReg, nowMs: baseNow }
      );
      assert.equal(modelSwapFallback.action, 'OVERWRITE');
      assert.equal(modelSwapFallback.overwrite?.model, 'gemini-4-hydrogen-low');

      // 2. PreToolUse CLI subprocess tests: Orchestrator + invoke_subagent
      const runPreTool = (payload) =>
        JSON.parse(
          execFileSync(process.execPath, [PRE_TOOL_HOOK_SCRIPT], {
            input: JSON.stringify(payload),
            env,
            encoding: 'utf-8'
          })
        );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'gemini-4-hydrogen-high',
          transcriptPath: orchTranscriptPath,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Lookup', Model: 'inherit', Prompt: 'Trova i file di configurazione nel repo' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'flash_lite' } }
      );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'gemini-4-hydrogen-high',
          transcriptPath: orchTranscriptPath,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'browser', Role: 'UI Tester', Model: 'inherit', Prompt: 'Apri localhost:3000 e verifica il bottone' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'flash' } }
      );

      // Browser already aligned to flash -> passthrough { decision: 'allow' } (zero redundant rewrite)
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'gemini-4-hydrogen-high',
          transcriptPath: orchTranscriptPath,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'browser', Role: 'UI Tester', Model: 'flash', Prompt: 'Apri localhost:3000' }
          }
        }),
        { decision: 'allow' }
      );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'gemini-4-hydrogen-high',
          transcriptPath: orchTranscriptPath,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Blind Diff Critic', Model: 'inherit', Prompt: 'Esegui audit architetturale multi-file sui contratti pubblici' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'flash' } }
      );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'gemini-4-hydrogen-high',
          transcriptPath: orchTranscriptPath,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Architecture Analyst', Model: 'inherit', Prompt: 'Esegui audit architetturale multi-file sui contratti pubblici' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'pro' } }
      );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'gemini-4-hydrogen-high',
          transcriptPath: orchTranscriptPath,
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'image-generator', Role: 'Artist', Prompt: 'Generate logo' }
          }
        }),
        { decision: 'allow' }
      );

      // Static non-Orchestrator Gemini parent preserves explicit inherit without overwrite
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-static-gem',
          modelName: 'Gemini 4 Carbon (High)',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Explorer', Model: 'inherit', Prompt: 'Trova i test' }
          }
        }),
        { decision: 'allow' }
      );

      // Static non-Orchestrator Gemini parent routes read-only post-edit auditors to flash by default
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-static-gem',
          modelName: 'Gemini 4 Neon (High)',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Blind Diff Critic', Model: 'inherit', Prompt: 'Audit diff' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'flash' } }
      );
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-static-gem',
          modelName: 'Gemini 4 Neon (High)',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'anti-ricettoni', Role: 'Post-Edit First-Principles Auditor', Model: 'inherit', Prompt: 'POST-EDIT' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'flash' } }
      );

      // Static Gemini parent preserves inherit if user explicitly forces HIGH
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-static-gem',
          modelName: 'Gemini 4 Neon (High)',
          lastUserInput: 'analisi profonda --deep',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'anti-ricettoni', Role: 'Post-Edit First-Principles Auditor', Model: 'inherit', Prompt: 'POST-EDIT' }
          }
        }),
        { decision: 'allow' }
      );

      // Claude parent keeps inherit even for read-only audit subagents
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-claude-audit',
          modelName: 'Claude Opus 5.5 (High)',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Blind Diff Critic', Model: 'inherit', Prompt: 'Audit diff' }
          }
        }),
        { decision: 'allow' }
      );

      // Unrelated tools and non-model swarm actions -> { decision: 'allow' } passthrough per Antigravity PreToolUse contract
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'Orchestrator (Carbon)',
          toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }
        }),
        { decision: 'allow' }
      );
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'Orchestrator (Carbon)',
          toolCall: { name: 'swarm', args: { action: 'status' } }
        }),
        { decision: 'allow' }
      );

      // Heterogeneous Gemini quota step-down: all HIGH Gemini slugs at 0%, Neon Medium healthy -> 'pro' steps down to 'flash'
      const partialHighExhaustReg = importSwarmModelsCatalog(
        createDefaultCapabilityRegistry(),
        {
          models: ['gemini-4-carbon-high', 'gemini-4-hydrogen-high', 'gemini-4-neon-medium', 'gemini-4-hydrogen-low'],
          display_names: {
            'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
            'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
            'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
            'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)'
          },
          quotas: {
            'gemini-4-carbon-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-hydrogen-high': { quota_remaining: '0%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-neon-medium': { quota_remaining: '80%', quota_resets: '2099-01-01T00:00:00Z' },
            'gemini-4-hydrogen-low': { quota_remaining: '90%', quota_resets: '2099-01-01T00:00:00Z' }
          }
        },
        { providerFilter: 'all', nowMs: baseNow }
      ).registry;
      assert.equal(
        resolveSafeSubagentModel('HIGH', partialHighExhaustReg, { activeUiModel: 'Gemini 4 Neon (Medium)', nowMs: baseNow }),
        'flash'
      );

      // 3. Claude parent affinity & preToolHookArgs stringified swarm LUT routing (both healthy and Gemini 0% failover)
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-claude-active',
          modelName: 'Claude Sonnet 5.5 (Medium)',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'browser', Role: 'UI Browser', Model: 'flash', Prompt: 'Open app' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'inherit' } }
      );
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-claude-active',
          modelName: 'Claude Sonnet 5.5 (Medium)',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Auditor', Model: 'inherit', Prompt: 'Audit diff' }
          }
        }),
        { decision: 'allow' }
      );

      // Orchestrator swarm add routes LOW -> gemini-4-hydrogen-low and HIGH -> concrete gemini-4-carbon-high (never nested Orchestrator)
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'Orchestrator (Carbon)',
          preToolHookArgs: {
            toolCall: {
              name: 'swarm',
              args: JSON.stringify({ action: 'add', name: 'w1', brief: 'Trova i file di configurazione nel repo' })
            }
          }
        }),
        { decision: 'allow', overwrite: { model: 'gemini-4-hydrogen-low' } }
      );
      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'Orchestrator (Carbon)',
          toolCall: {
            name: 'swarm',
            args: { action: 'add', name: 'w2', brief: 'Rifattorizza i moduli multi-file con audit architetturale' }
          }
        }),
        { decision: 'allow', overwrite: { model: 'gemini-4-carbon-high' } }
      );

      // Now exhaust Gemini pool -> invoke_subagent with modelName:'auto' & Model:'pro' forces 'inherit',
      // and swarm add / model automatically fail over to Claude Opus/Sonnet 5.5!
      execFileSync(process.execPath, [CLI_SCRIPT, '--mark-quota-exhausted', 'gemini'], { env, encoding: 'utf-8' });

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-gem-zero',
          modelName: 'auto',
          toolCall: {
            name: 'invoke_subagent',
            args: { TypeName: 'research', Role: 'Blind Diff Critic', Model: 'pro', Prompt: 'Audit' }
          }
        }),
        { decision: 'allow', overwrite: { Model: 'inherit' } }
      );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'Orchestrator (Carbon)',
          toolCall: {
            name: 'swarm',
            args: { action: 'add', name: 'w2', brief: 'Rifattorizza i moduli multi-file con audit architetturale' }
          }
        }),
        { decision: 'allow', overwrite: { model: 'claude-opus-5-5-high' } }
      );

      assert.deepEqual(
        runPreTool({
          conversationId: 'conv-orch-pe',
          modelName: 'Orchestrator (Carbon)',
          lastUserInput: 'fai un audit sul lavoro svolto',
          toolCall: {
            name: 'swarm',
            args: { action: 'model', name: 'w2', model: 'gemini-4-carbon-high' }
          }
        }),
        { decision: 'allow', overwrite: { model: 'claude-opus-5-5-high' } }
      );

      const extractedWrapped = extractPreToolCallFromPayload({
        preToolHookArgs: { toolCall: { name: 'swarm', args: '{"action":"add","model":"x"}' } }
      });
      assert.equal(extractedWrapped.toolName, 'swarm');
      assert.deepEqual(extractedWrapped.toolArgs, { action: 'add', model: 'x' });
      assert.equal(
        resolvePreToolSubagentRouting({ toolName: 'ask_question', toolArgs: {} }).action,
        'PASSTHROUGH'
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('injects POST_UPDATE_COLLISION_CHECK once per conversation when .checksum drifts or builtin-baseline.json is stale, and auto-clears once baseline matches', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-collision-hook-'));
    try {
      const analyticsDir = join(tmpRoot, 'analytics');
      const builtinDir = join(tmpRoot, 'builtin');
      const repoDir = join(tmpRoot, 'repo');
      mkdirSync(analyticsDir, { recursive: true });
      mkdirSync(join(builtinDir, 'skills', 'agy-customizations', 'docs'), { recursive: true });
      mkdirSync(join(repoDir, 'scripts'), { recursive: true });

      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v10', 'utf-8');
      writeFileSync(
        join(builtinDir, 'skills', 'agy-customizations', 'docs', 'hooks.md'),
        '# Lifecycle Hooks\n### 4. `PreInvocation` Contract\nOutput: `injectSteps`.\n',
        'utf-8'
      );
      writeFileSync(
        join(repoDir, 'scripts', 'builtin-baseline.json'),
        JSON.stringify({ checksum: 'builtin:v10', fileCount: 1, files: {} }),
        'utf-8'
      );
      writeFileSync(
        join(analyticsDir, 'plugin-sync-state.json'),
        JSON.stringify({ repoRoot: repoDir }),
        'utf-8'
      );

      const reg = createDefaultCapabilityRegistry();
      probeBuiltinChecksumDrift(reg, builtinDir);
      writeFileSync(join(analyticsDir, 'model-capabilities.json'), JSON.stringify(reg, null, 2), 'utf-8');

      const env = {
        ...process.env,
        ANTIGRAVITY_ANALYTICS_DIR: analyticsDir,
        ANTIGRAVITY_BUILTIN_DIR: builtinDir
      };

      // Aligned baseline + unchanged checksum -> silent {}
      const alignedOut = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-col-1',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(alignedOut, {});

      // Simulate Antigravity update (.checksum -> builtin:v11, while baseline is still builtin:v10)
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v11', 'utf-8');

      const driftTurn1 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-col-1',
            invocationNum: 0,
            initialNumSteps: 3,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(Array.isArray(driftTurn1.injectSteps));
      assert.ok(
        driftTurn1.injectSteps.some((s) =>
          String(s.systemMessage?.systemMessage || '').includes('[SKILL-GOVERNANCE: POST_UPDATE_COLLISION_CHECK]')
        ),
        `Expected POST_UPDATE_COLLISION_CHECK in injectSteps, got: ${JSON.stringify(driftTurn1)}`
      );

      // Turn 2 in same conversation stays silent
      const driftTurn2 = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-col-1',
            invocationNum: 0,
            initialNumSteps: 6,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(driftTurn2, {});

      // Once builtin-baseline.json is refreshed to builtin:v11 (and roster synced), PRE_HOOK_SCRIPT on a new conversation auto-clears pendingBuiltinCollisionCheck without manual --ack-collision-check
      writeFileSync(
        join(repoDir, 'scripts', 'builtin-baseline.json'),
        JSON.stringify({ checksum: 'builtin:v11', fileCount: 1, files: {} }),
        'utf-8'
      );
      const swarmRefreshFile = join(tmpRoot, 'swarm-v11.json');
      writeFileSync(
        swarmRefreshFile,
        JSON.stringify({
          models: ['gemini-4-carbon-medium'],
          display_names: { 'gemini-4-carbon-medium': 'Gemini 4 Carbon (Medium)' }
        }),
        'utf-8'
      );
      const calRefreshFile = join(tmpRoot, 'cal-v11.json');
      writeFileSync(
        calRefreshFile,
        JSON.stringify({
          sourceDocs: ['https://antigravity.google'],
          calibratedFamilies: {
            'Gemini 4 Carbon': {
              roleClass: 'FRONTIER_HEAVYWEIGHT',
              officialSummaryIt: 'Carbon calibrato'
            }
          }
        }),
        'utf-8'
      );
      execFileSync(
        process.execPath,
        [CLI_SCRIPT, '--sync-swarm-models', swarmRefreshFile, '--apply-calibration', calRefreshFile],
        {
          env,
          encoding: 'utf-8'
        }
      );

      const autoClearedConv = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-col-2',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.deepEqual(autoClearedConv, {});

      const regAutoCleared = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(regAutoCleared.pendingBuiltinCollisionCheck.required, false);
      assert.equal(regAutoCleared.pendingBuiltinCollisionCheck.lastVerifiedBaselineChecksum, 'builtin:v11');

      // Also exercise stale baseline detection when .checksum did NOT drift in the current turn (e.g. registry already at v12 while baseline lags at v11), then clear via --ack-collision-check
      writeFileSync(join(builtinDir, '.checksum'), 'builtin:v12', 'utf-8');
      const regAtV12 = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--status', '--json'], { env, encoding: 'utf-8' })
      );
      regAtV12.builtinChecksum = 'builtin:v12';
      writeFileSync(join(analyticsDir, 'model-capabilities.json'), JSON.stringify(regAtV12, null, 2), 'utf-8');

      const staleBaselineTurn = JSON.parse(
        execFileSync(process.execPath, [PRE_HOOK_SCRIPT], {
          input: JSON.stringify({
            conversationId: 'conv-col-3',
            invocationNum: 0,
            initialNumSteps: 1,
            modelName: 'gemini-4-carbon-medium',
            lastUserInput: 'esegui i test'
          }),
          env,
          encoding: 'utf-8'
        })
      );
      assert.ok(
        staleBaselineTurn.injectSteps.some((s) =>
          String(s.systemMessage?.systemMessage || '').includes('[SKILL-GOVERNANCE: POST_UPDATE_COLLISION_CHECK]')
        )
      );

      execFileSync(process.execPath, [CLI_SCRIPT, '--ack-collision-check'], { env, encoding: 'utf-8' });
      const regAfterAck = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--lut', '--json'], { env, encoding: 'utf-8' })
      );
      assert.equal(regAfterAck.pendingBuiltinCollisionCheck.required, false);
      assert.equal(regAfterAck.pendingBuiltinCollisionCheck.lastVerifiedBaselineChecksum, 'builtin:v12');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
