#!/usr/bin/env node

/**
 * Adaptive Router PreToolUse Hook (< 3ms hot path)
 * Intercepts `invoke_subagent` and `swarm` calls before execution to:
 * 1. Rewrite `invoke_subagent` `Model` to `'inherit'` when `gemini` quota is `0%` or `Claude` is active.
 * 2. Route `Orchestrator` subagent & swarm worker dispatches via the calibrated `R1..R6` LUT.
 * 3. Fail over `swarm` `add` / `model` targets between Gemini and Claude when quotas exhaust.
 * Outputs `{"decision":"allow"}\n` on passthrough/unrelated tools per Antigravity PreToolUse contract (`hooks.md`).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  detectOrchestratorContext,
  extractPreToolCallFromPayload,
  resolveActiveUiModelFromTranscript,
  resolvePreToolSubagentRouting,
  sanitizeModelSelectionName
} from '../core/router-engine.mjs';
import { getAnalyticsDir, getBrainDir, loadCapabilityRegistry } from './model-router.mjs';

const isDirectEntry =
  Boolean(process.argv[1]) &&
  import.meta.url.replace(/\\/g, '/') === pathToFileURL(resolve(process.argv[1])).href.replace(/\\/g, '/');

const ALLOW_PASSTHROUGH_JSON = '{"decision":"allow"}\n';

if (isDirectEntry) {
  const safetyWatchdog = setTimeout(() => {
    process.stdout.write(ALLOW_PASSTHROUGH_JSON);
    process.exit(0);
  }, 5000);
  safetyWatchdog.unref();
}

async function main() {
  let rawInput = '';
  for await (const chunk of process.stdin) {
    rawInput += chunk;
  }

  let payload = {};
  try {
    if (rawInput.trim()) payload = JSON.parse(rawInput);
  } catch {
    process.stdout.write(ALLOW_PASSTHROUGH_JSON);
    process.exit(0);
  }

  try {
    const { toolName, toolArgs } = extractPreToolCallFromPayload(payload);
    const cleanTool = toolName.toLowerCase();
    if ((cleanTool !== 'invoke_subagent' && cleanTool !== 'swarm') || !toolArgs) {
      process.stdout.write(ALLOW_PASSTHROUGH_JSON);
      process.exit(0);
    }

    const analyticsDir = getAnalyticsDir();
    const convId = payload.conversationId || 'latest';
    const routeStatePath = join(analyticsDir, `.route_${convId}.json`);
    const transcriptPath =
      payload.transcriptPath ||
      (payload.conversationId
        ? join(getBrainDir(), payload.conversationId, '.system_generated', 'logs', 'transcript.jsonl')
        : '');

    let prevRoute = null;
    if (existsSync(routeStatePath)) {
      try {
        prevRoute = JSON.parse(readFileSync(routeStatePath, 'utf-8'));
      } catch {
        prevRoute = null;
      }
    }

    const rawPayloadModel = sanitizeModelSelectionName(payload.modelName || payload.model || '');
    const validPayloadModel =
      rawPayloadModel && !/^(?:auto|none|default)$/i.test(rawPayloadModel) ? rawPayloadModel : '';
    const activeUiModel =
      validPayloadModel ||
      resolveActiveUiModelFromTranscript(transcriptPath) ||
      prevRoute?.activeUiModel ||
      null;

    const registry = loadCapabilityRegistry(analyticsDir);
    const orchCtx = detectOrchestratorContext({
      activeUiModel,
      transcriptSource: transcriptPath,
      registry
    });

    const routing = resolvePreToolSubagentRouting(
      {
        toolName: cleanTool,
        toolArgs,
        activeUiModel,
        isOrchestrator: orchCtx.isOrchestrator,
        lutSnoozed: Boolean(prevRoute?.lutSnoozed),
        lastUserInput: payload.lastUserInput || prevRoute?.lastUserInput || ''
      },
      { registry }
    );

    if (routing.action === 'OVERWRITE' && routing.overwrite) {
      process.stdout.write(
        `${JSON.stringify({ decision: 'allow', overwrite: routing.overwrite })}\n`
      );
      process.exit(0);
    }
  } catch {
    // Fail-safe: never block tool execution
  }

  process.stdout.write(ALLOW_PASSTHROUGH_JSON);
  process.exit(0);
}

if (isDirectEntry) {
  main();
}
