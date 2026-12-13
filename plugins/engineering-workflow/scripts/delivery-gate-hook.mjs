#!/usr/bin/env node

// Transcript-Verified Delivery Gate (Antigravity `Stop` Hook & CLI Verifier)
// Stage 1: Ensures code/UI edits are followed by passing tests, UI probes, and intact test assertions.
// Stage 2: Runs 0-token scoped algebraic diff check (`anti-ricettoni-engine.mjs`) and escalates
//          to the blind `anti-ricettoni` subagent ONLY when strict equations mutate or heuristic smells appear.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  analyzeGitDiffForReview,
  buildDeliveryGateReasonIt,
  computeReviewDiffHash8,
  evaluateIndependentAuditNeed,
  verifyIndependentAuditInTranscript,
  verifyTranscriptDeliveryGate
} from '../core/review-guard-engine.mjs';
import { collectScopedTurnGitDiff, collectWorkspaceGitDiff, findGitRepoRoot } from './diff-triage.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const isDirectEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

const isCliCheckMode = process.argv.includes('--check');

if (isDirectEntry && !isCliCheckMode) {
  const watchdog = setTimeout(() => {
    process.stdout.write('{}\n');
    process.exit(0);
  }, 5000);
  watchdog.unref();
}

const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function getAnalyticsDir() {
  if (process.env.ANTIGRAVITY_ANALYTICS_DIR) {
    return resolve(process.env.ANTIGRAVITY_ANALYTICS_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'analytics');
}

function getBrainDir() {
  if (process.env.ANTIGRAVITY_BRAIN_DIR) {
    return resolve(process.env.ANTIGRAVITY_BRAIN_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

export function parseTranscriptSteps(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  const raw = readFileSync(transcriptPath, 'utf-8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const steps = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        steps.push(parsed);
      }
    } catch {
      // Skip malformed partial lines
    }
  }
  return steps;
}

function pruneStaleDeliveryState(analyticsDir) {
  try {
    const now = Date.now();
    for (const name of readdirSync(analyticsDir)) {
      if (name.startsWith('.delivery_gate_') && name.endsWith('.json')) {
        const full = join(analyticsDir, name);
        try {
          if (now - statSync(full).mtimeMs > STATE_TTL_MS) {
            unlinkSync(full);
          }
        } catch {
          // Ignore concurrent unlink
        }
      }
    }
  } catch {
    // Non-blocking cleanup
  }
}

async function loadAntiRicettoniEngineIfEnabled() {
  try {
    const cfgPath =
      process.env.ANTIGRAVITY_CONFIG_PATH || join(homedir(), '.gemini', 'config', 'config.json');
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8').replace(/^\uFEFF/, ''));
      if (cfg?.plugins?.['engineering-sobriety']?.enabled === false) {
        return null;
      }
    }
    const enginePath = resolve(__dirname, '..', '..', 'engineering-sobriety', 'core', 'anti-ricettoni-engine.mjs');
    if (!existsSync(enginePath)) {
      return null;
    }
    return await import(pathToFileURL(enginePath).href);
  } catch {
    return null;
  }
}

function resolveEffectiveRepoRoot(payload, editedFullPaths) {
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) {
    const fromWs = findGitRepoRoot(payload.workspacePaths[0]);
    if (fromWs) return fromWs;
  }
  if (payload.cwd) {
    const fromCwd = findGitRepoRoot(payload.cwd);
    if (fromCwd) return fromCwd;
  }
  if (Array.isArray(editedFullPaths) && editedFullPaths.length > 0) {
    const fromEdit = findGitRepoRoot(editedFullPaths[0]);
    if (fromEdit) return fromEdit;
  }
  return null;
}

function isSessionPredatingAgentInstall(steps) {
  if (process.env.ANTIGRAVITY_FORCE_ANTI_RICETTONI === '1') return false;
  if (!Array.isArray(steps) || steps.length === 0) return false;
  const firstCreated = steps[0]?.created_at ? Date.parse(steps[0].created_at) : 0;
  if (!Number.isFinite(firstCreated) || firstCreated <= 0) return false;

  const globalAgentFile =
    process.env.ANTIGRAVITY_AGENTS_DIR
      ? join(resolve(process.env.ANTIGRAVITY_AGENTS_DIR), 'anti-ricettoni.md')
      : join(homedir(), '.gemini', 'agents', 'anti-ricettoni.md');

  if (!existsSync(globalAgentFile)) {
    // Subagent is not yet synced into ~/.gemini/agents/, so active IDE sessions cannot invoke it
    return true;
  }
  try {
    const st = statSync(globalAgentFile);
    const installedMs = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
    return firstCreated < installedMs - 1000;
  } catch {
    return false;
  }
}

function extractLastUserPromptText(steps) {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.type === 'USER_INPUT' || s.source === 'USER_EXPLICIT' || s.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      return typeof s.content === 'string' ? s.content : '';
    }
  }
  return '';
}

async function runCliCheck(argv) {
  let transcriptPath = '';
  let repoPath = '';
  const allowTestEdits = argv.includes('--allow-test-edits');
  const jsonOutput = argv.includes('--json');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--transcript' && argv[i + 1]) {
      transcriptPath = resolve(argv[++i]);
    } else if (argv[i] === '--repo' && argv[i + 1]) {
      repoPath = resolve(argv[++i]);
    }
  }

  if (!transcriptPath || !existsSync(transcriptPath)) {
    console.error('[ERROR] Provide an existing --transcript <path/to/transcript.jsonl>.');
    process.exit(1);
  }

  const steps = parseTranscriptSteps(transcriptPath);
  const diffText = repoPath && existsSync(repoPath) ? collectWorkspaceGitDiff(repoPath) : '';
  const verdict = verifyTranscriptDeliveryGate(steps, { diffText, allowTestEdits });

  let antiRicettoni = null;
  let behavioralRetry = null;
  const engine = await loadAntiRicettoniEngineIfEnabled();
  const userPromptText = extractLastUserPromptText(steps);
  if (engine) {
    if (diffText) {
      antiRicettoni = engine.analyzeGitDiffForAntiRicettoni(diffText, {
        repoRoot: repoPath,
        allowTestEdits: verdict.allowTestEdits,
        userPromptText
      });
    }
    if (typeof engine.analyzeTranscriptRetryLoops === 'function') {
      behavioralRetry = engine.analyzeTranscriptRetryLoops(steps, {
        resolvedRuns: verdict.resolvedCommandRuns,
        repoRoot: repoPath,
        allowTestEdits: verdict.allowTestEdits,
        userPromptText
      });
    }
  }

  const combined = { ...verdict, antiRicettoni, behavioralRetry };
  if (jsonOutput) {
    console.log(JSON.stringify(combined, null, 2));
  } else {
    console.log(`=== TRANSCRIPT DELIVERY RECEIPT VERIFIER (${verdict.ok ? 'PASS' : 'FAIL'}) ===`);
    console.log(`Last Code Edit Step    : ${verdict.lastCodeEditStep}`);
    console.log(`Last Passing Test Step : ${verdict.lastPassingTestStep}`);
    console.log(`Last UI Edit Step      : ${verdict.lastUiEditStep}`);
    console.log(`Last UI Probe Step     : ${verdict.lastPassingUiVerifyStep}`);
    console.log(`Test Integrity         : ${verdict.testIntegrityViolation ? 'BLOCK' : 'PASS'}`);
    if (antiRicettoni) {
      console.log(`Anti-Ricettoni Status  : ${antiRicettoni.status} (smells=${antiRicettoni.smellCount}, mathLines=${antiRicettoni.algebraicMutationLines})`);
    }
    if (behavioralRetry) {
      console.log(`Behavioral Convergence : ${behavioralRetry.requiresBehavioralAudit ? 'AUDIT_REQUIRED' : 'PASS'} (maxWindowCycles=${behavioralRetry.maxWindowCycles}, numTweaks=${behavioralRetry.numericTweakRetries}, clamps=${behavioralRetry.clampOrGateAddedRetries})`);
    }
    if (!verdict.ok) {
      console.log(`Reason                 : ${verdict.reasonIt}`);
    }
  }

  process.exit(verdict.ok ? 0 : 2);
}

async function runStopHook() {
  let rawInput = '';
  for await (const chunk of process.stdin) {
    rawInput += chunk;
  }

  let payload = {};
  try {
    if (rawInput.trim()) {
      payload = JSON.parse(rawInput);
    }
  } catch {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  if (payload.fullyIdle === false) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const conversationId = payload.conversationId || 'unknown-session';
  const brainDir = getBrainDir();
  const transcriptPath =
    payload.transcriptPath ||
    join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');

  if (!existsSync(transcriptPath)) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const steps = parseTranscriptSteps(transcriptPath);
  const verdict = verifyTranscriptDeliveryGate(steps);
  if (verdict.skippedReason) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const repoRoot = resolveEffectiveRepoRoot(payload, verdict.editedCodeFullPaths);
  const scopedDiff = repoRoot
    ? collectScopedTurnGitDiff(repoRoot, {
        candidatePaths: verdict.editedCodeFullPaths,
        turnStartMs: verdict.turnStartMs,
        includeRecentModified: verdict.usedShellOrSubagentInTurn
      })
    : '';

  let diffReport = null;
  if (scopedDiff) {
    diffReport = analyzeGitDiffForReview(scopedDiff, { allowTestEdits: verdict.allowTestEdits });
    const hasDiffProdChanges = diffReport.files.some((f) => f.domain === 'code' || f.domain === 'ui');
    const mergedTamper = new Set(verdict.tamperedTestDetails || []);
    for (const faux of diffReport.fauxTestAlerts) {
      mergedTamper.add(`${faux.file}:${faux.line} (${faux.type})`);
    }
    if (!verdict.allowTestEdits) {
      for (const tamper of diffReport.testTamperAlerts) {
        if (
          tamper.severity === 'HIGH' ||
          (tamper.severity === 'MEDIUM' && (verdict.hasProductionChanges || hasDiffProdChanges))
        ) {
          mergedTamper.add(`${tamper.file} (-${tamper.removedAssertions}/+${tamper.addedAssertions} assertions)`);
        }
      }
    }
    if (mergedTamper.size > (verdict.tamperedTestDetails?.length || 0)) {
      verdict.tamperedTestDetails = [...mergedTamper];
      verdict.testIntegrityViolation = true;
      verdict.ok = false;
      verdict.reasonIt = buildDeliveryGateReasonIt(verdict);
    }
  }

  const analyticsDir = getAnalyticsDir();
  mkdirSync(analyticsDir, { recursive: true });
  pruneStaleDeliveryState(analyticsDir);
  const stateFile = join(analyticsDir, `.delivery_gate_${conversationId}.json`);

  let prevState = { lastRemindedSignature: '', remindedStageKeys: [], reminderCount: 0 };
  if (existsSync(stateFile)) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, 'utf-8'));
      prevState = {
        lastRemindedSignature: loaded.lastRemindedSignature || '',
        remindedStageKeys: Array.isArray(loaded.remindedStageKeys) ? loaded.remindedStageKeys : [],
        reminderCount: loaded.reminderCount || 0
      };
    } catch {
      // Ignore corrupted state
    }
  }

  let activeStage = null;
  let activeReasonIt = '';
  let diffHash8 = '00000000';
  let behavioralHash8 = '00000000';
  const maxEditStep = Math.max(verdict.lastCodeEditStep, verdict.lastUiEditStep);
  const reviewDiffHash8 = computeReviewDiffHash8(scopedDiff);
  const userPromptText = extractLastUserPromptText(steps);
  let antiRicettoniCoveredAllFiles = false;
  let killedAuditPostEditCount = 0;

  // Stage 1: Tests, UI Probe, and Test Assertion Integrity take precedence
  if (!verdict.ok) {
    activeStage = 'STAGE_1_VERIFY';
    activeReasonIt = verdict.reasonIt;
  } else if (
    (maxEditStep >= 0 || verdict.usedShellOrSubagentInTurn) &&
    !isSessionPredatingAgentInstall(steps)
  ) {
    // Stage 2: 0-token Algebraic Diff Scan + Behavioral Retry-Loop Convergence -> Selective Blind Subagent
    const engine = await loadAntiRicettoniEngineIfEnabled();
    if (engine) {
      const arReport = scopedDiff
        ? engine.analyzeGitDiffForAntiRicettoni(scopedDiff, {
            repoRoot,
            allowTestEdits: verdict.allowTestEdits,
            userPromptText
          })
        : null;
      const retryReport =
        typeof engine.analyzeTranscriptRetryLoops === 'function'
          ? engine.analyzeTranscriptRetryLoops(steps, {
              resolvedRuns: verdict.resolvedCommandRuns,
              repoRoot,
              allowTestEdits: verdict.allowTestEdits,
              userPromptText
            })
          : null;

      diffHash8 = arReport?.diffHash8 || '00000000';
      behavioralHash8 = retryReport?.behavioralHash8 || '00000000';

      const requiresAudit = Boolean(arReport?.requiresSubagentAudit || retryReport?.requiresBehavioralAudit);
      if (requiresAudit) {
        const auditCheck = engine.verifyAntiRicettoniTranscriptAudit(steps, verdict.lastCodeEditStep, {
          brainDir,
          requiredMode: 'POST-EDIT'
        });
        if (auditCheck.pending) {
          process.stdout.write('{}\n');
          process.exit(0);
        }
        if (!auditCheck.invoked || !auditCheck.verdict) {
          activeStage = 'STAGE_2_ANTI_RICETTONI';
          const parts = [];
          if (arReport?.requiresSubagentAudit) {
            const smellSummary =
              arReport.smells.length > 0
                ? arReport.smells
                    .slice(0, 3)
                    .map((s) => `${s.family} in ${s.file}:${s.line}`)
                    .join('; ')
                : `${arReport.algebraicMutationLines} righe algebriche mutate in ${arReport.strictFilesTouched.join(', ')}`;
            parts.push(`diff: ${smellSummary}`);
          }
          if (retryReport?.requiresBehavioralAudit) {
            parts.push(`convergenza tentativi: ${retryReport.retryDigestJson}`);
          }
          activeReasonIt = `[ANTI-RICETTONI POST-EDIT] Rilevati segnali strutturali o di convergenza nel turno (${parts.join(' | ')}). Invoca ora in sola lettura il subagent \`anti-ricettoni\` (\`ANTI_RICETTONI_MODE: POST-EDIT\`) passandogli solo il requisito utente e l'output di \`anti-ricettoni-diff.mjs --code-only --transcript "${transcriptPath}"\` (senza giustificazioni discorsive) prima di concludere.`;
        } else if (auditCheck.verdict === 'BLOCK') {
          activeStage = 'STAGE_3_UNRESOLVED_BLOCK';
          activeReasonIt = `[ANTI-RICETTONI BLOCK] Il subagent \`anti-ricettoni\` ha emesso verdetto \`BLOCK\` sul codice corrente. Rimuovi l'euristica seguendo il Principio di Sottrazione (rieseguendo i test) oppure, se un test preesistente usa una soglia empirica incompatibile, fermati mostrando la tabella \`Stop-on-Test-Conflict\` e chiedi consenso all'utente con \`ask_question\`.`;
        } else if (auditCheck.verdict === 'PASS' && diffReport && Array.isArray(arReport?.strictFilesTouched)) {
          const strictSet = new Set(arReport.strictFilesTouched);
          const prodAndUiFiles = diffReport.files
            .filter((f) => f.domain === 'code' || f.domain === 'ui')
            .map((f) => f.file);
          antiRicettoniCoveredAllFiles =
            prodAndUiFiles.length > 0 && prodAndUiFiles.every((file) => strictSet.has(file));
        }
      }
    }
  }

  // Stage 2B / 2C: High-Precision Independent Blind Audit (Author != Auditor)
  const effectiveEditStep = Math.max(
    maxEditStep,
    maxEditStep < 0 && verdict.usedShellOrSubagentInTurn ? (verdict.lastNonTestCommandStep ?? -1) : -1
  );
  if (!activeStage && diffReport && (maxEditStep >= 0 || verdict.usedShellOrSubagentInTurn) && !antiRicettoniCoveredAllFiles) {
    const auditNeed = evaluateIndependentAuditNeed(diffReport, { userPromptText });
    if (auditNeed.requiresIndependentAudit && auditNeed.requiredScope) {
      const blindCheck = verifyIndependentAuditInTranscript(steps, effectiveEditStep, {
        requiredScope: auditNeed.requiredScope,
        brainDir
      });
      killedAuditPostEditCount = blindCheck.killedPostEditCount || 0;
      if (blindCheck.pending) {
        process.stdout.write('{}\n');
        process.exit(0);
      } else if (blindCheck.maxRoundsReached) {
        // Circuit breaker: max 2 independent blind-audit rounds reached in this user turn and Stage 1 tests/probes are green.
        activeStage = null;
      } else if (blindCheck.verdict === 'RICHIEDE_FIX') {
        activeStage = 'STAGE_2C_UNRESOLVED_AUDIT_FIX';
        const curRound = blindCheck.completedRoundsInTurn || 1;
        activeReasonIt = `[BLIND-AUDIT RICHIEDE_FIX] (Round ${curRound}/${blindCheck.maxAuditRounds}) Il revisore indipendente ha rilevato anomalie (${blindCheck.matchedScope || auditNeed.requiredScope}). Correggi i difetti segnalati, riesegui test/sonde e verifica con un ultimo revisore cieco (round ${curRound + 1}/${blindCheck.maxAuditRounds}) prima di consegnare.`;
      } else if (!blindCheck.invoked || !blindCheck.verdict) {
        activeStage = 'STAGE_2B_BLIND_DIFF_CRITIC';
        const scopeLabel = auditNeed.requiredScope;
        const nextRound = (blindCheck.completedRoundsInTurn || 0) + 1;
        const auditorRole =
          scopeLabel === 'UI' ? 'Blind UX Auditor (o telemetry-chart-critic per grafici)' : 'Blind Diff Critic';
        activeReasonIt = `[BLIND-AUDIT ${scopeLabel}] (Round ${nextRound}/${blindCheck.maxAuditRounds}) Modifica sostanziosa rilevata (${auditNeed.prodAndUiFiles.length} file, ${auditNeed.prodAndUiChangedLines} righe, ${auditNeed.unsafeSinkCount} UNSAFE_SINK). L'auto-audit è vietato: invoca un subagent \`research\` fresco (\`Role: "${auditorRole}"\`, \`Model: "flash"\`, max 4 turni tool ispezionando solo gli hunk in \`criticalHighlights\`) passando solo requisito e diff/sonda (zero giustificazioni dell'autore) con Riga 1 \`BLIND_AUDIT_VERDICT: APPROVATO | RICHIEDE_FIX | SCOPE: ${scopeLabel}\`.`;
      }
    }
  }

  if (!activeStage) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const killSuffix = killedAuditPostEditCount > 0 ? `:k${killedAuditPostEditCount}` : '';
  const stageKey = `${activeStage}:${verdict.lastCodeEditStep}:${verdict.lastUiEditStep}:${verdict.testIntegrityViolation ? 'tamper' : 'clean'}:${diffHash8}:${behavioralHash8}:${reviewDiffHash8}${killSuffix}`;
  if (
    prevState.remindedStageKeys.includes(stageKey) ||
    prevState.lastRemindedSignature === stageKey
  ) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const updatedKeys = [...prevState.remindedStageKeys.slice(-15), stageKey];
  try {
    writeFileSync(
      stateFile,
      JSON.stringify(
        {
          lastRemindedSignature: stageKey,
          remindedStageKeys: updatedKeys,
          reminderCount: prevState.reminderCount + 1,
          updatedAt: new Date().toISOString()
        },
        null,
        2
      ),
      'utf-8'
    );
  } catch {
    // Non-blocking state write
  }

  process.stdout.write(
    JSON.stringify({
      decision: 'continue',
      reason: activeReasonIt
    }) + '\n'
  );
  process.exit(0);
}

if (isDirectEntry) {
  if (isCliCheckMode) {
    runCliCheck(process.argv.slice(2)).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else {
    runStopHook().catch(() => {
      process.stdout.write('{}\n');
      process.exit(0);
    });
  }
}
