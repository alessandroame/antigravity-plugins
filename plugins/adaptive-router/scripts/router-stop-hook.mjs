#!/usr/bin/env node

/**
 * Adaptive Router Stop Hook (< 5ms hot path)
 * Passively inspects the active conversation transcript at turn completion to:
 * 1. Auto-discover newly released models or effort modes from `<USER_SETTINGS_CHANGE>` and `PLANNER_RESPONSE`.
 * 2. Empirically self-calibrate model duration, token output, and error rates.
 * 3. Detect Antigravity built-in `.checksum` updates.
 *
 * Always outputs `{}\n` on stdout.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  discoverCapabilitiesFromTranscript,
  extractModelBaseFamily,
  extractTerminalTranscriptErrorText,
  isQuotaExhaustionError,
  isSubagentPromptOrTranscript,
  recordProviderQuotaExhaustion,
  resolveActiveUiModelFromTranscript,
  sanitizeModelSelectionName,
  sliceLatestExplicitUserTurnJsonl
} from '../core/router-engine.mjs';
import {
  getAnalyticsDir,
  getBrainDir,
  loadCapabilityRegistry,
  probeBuiltinChecksumDrift,
  saveCapabilityRegistry
} from './model-router.mjs';

const isDirectEntry =
  Boolean(process.argv[1]) &&
  import.meta.url.replace(/\\/g, '/') === pathToFileURL(resolve(process.argv[1])).href.replace(/\\/g, '/');

if (isDirectEntry) {
  const safetyWatchdog = setTimeout(() => {
    process.stdout.write('{}\n');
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
    process.stdout.write('{}\n');
    process.exit(0);
  }

  try {
    const analyticsDir = getAnalyticsDir();
    const brainDir = getBrainDir();
    const convId = payload.conversationId || '';
    const transcriptPath =
      payload.transcriptPath ||
      (convId ? join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl') : '');

    let registry = loadCapabilityRegistry(analyticsDir);
    const hadPrevChecksum = Boolean(registry.builtinChecksum);
    const drift = probeBuiltinChecksumDrift(registry);
    let updated = drift.drifted;

    if (drift.drifted && hadPrevChecksum) {
      registry.pendingRosterRefresh = {
        required: true,
        detectedAtMs: Date.now(),
        notifiedAtMs: null,
        notifiedConversationIds: []
      };
    }

    let rawJsonl = '';
    let latestSlice = '';
    const hasTranscript = Boolean(transcriptPath && existsSync(transcriptPath));
    const isSubagent = hasTranscript ? isSubagentPromptOrTranscript('', transcriptPath) : false;
    if (hasTranscript) {
      rawJsonl = readFileSync(transcriptPath, 'utf-8');
      latestSlice = sliceLatestExplicitUserTurnJsonl(rawJsonl);
    }
    if (hasTranscript && !isSubagent) {
      const res = discoverCapabilitiesFromTranscript(latestSlice, registry);
      registry = res.registry;

      if (res.newlyDiscoveredModels.length > 0 && registry.lutCalibration?.calibratedAtMs) {
        const calibratedMap = registry.lutCalibration.calibratedFamilies || {};
        const allowClaudeCalibration = (registry.lutConfig?.providerFilter || 'all') !== 'gemini-ui';
        const hasRoster = Array.isArray(registry.availableRoster) && registry.availableRoster.length > 0;
        const rosterFamilies = hasRoster
          ? new Set(
              registry.availableRoster
                .map((slug) =>
                  extractModelBaseFamily(registry.swarmDisplayNames?.[String(slug).toLowerCase()] || slug)
                )
                .filter(Boolean)
            )
          : null;
        const newUiFamilies = res.newlyDiscoveredModels
          .map((m) => extractModelBaseFamily(m))
          .filter(
            (fam) =>
              fam &&
              (/^(?:gemini\b|orchestrator\b)/i.test(fam) ||
                (allowClaudeCalibration && /^claude\b/i.test(fam))) &&
              !calibratedMap[fam]
          );
        if (newUiFamilies.length > 0) {
          if (rosterFamilies && newUiFamilies.some((fam) => !rosterFamilies.has(fam))) {
            if (!registry.pendingRosterRefresh?.required) {
              registry.pendingRosterRefresh = {
                required: true,
                detectedAtMs: Date.now(),
                notifiedAtMs: null,
                notifiedConversationIds: []
              };
            }
          }
          const prevUncal = Array.isArray(registry.pendingDocCalibration?.uncalibratedFamilies)
            ? registry.pendingDocCalibration.uncalibratedFamilies
            : [];
          const addedUncal = newUiFamilies.filter((fam) => !prevUncal.includes(fam));
          registry.pendingDocCalibration = {
            required: true,
            uncalibratedFamilies: [...new Set([...prevUncal, ...newUiFamilies])],
            detectedAtMs: registry.pendingDocCalibration?.detectedAtMs || Date.now(),
            notifiedAtMs: addedUncal.length > 0 ? null : (registry.pendingDocCalibration?.notifiedAtMs ?? null),
            notifiedConversationIds:
              addedUncal.length > 0
                ? []
                : (Array.isArray(registry.pendingDocCalibration?.notifiedConversationIds)
                    ? registry.pendingDocCalibration.notifiedConversationIds
                    : [])
          };
        }
      }
      updated = true;
    }

    // Detect token/quota exhaustion errors on Stop (MAX_TOKEN_BUDGET_EXCEEDED, HTTP 429, RESOURCE_EXHAUSTED)
    // across camelCase or snake_case terminationReason and terminal non-tool ERROR_MESSAGE transcript steps.
    const rawTermReason = String(
      payload.terminationReason || payload.termination_reason || ''
    ).trim();
    const upperTerm = rawTermReason.toUpperCase();
    const shouldInspectTranscriptErr =
      Boolean(latestSlice) && upperTerm !== 'NO_TOOL_CALL' && upperTerm !== 'USER_CANCELED';
    const stopErrorText = [
      typeof payload.error === 'string' ? payload.error : '',
      shouldInspectTranscriptErr ? extractTerminalTranscriptErrorText(latestSlice) : ''
    ]
      .filter(Boolean)
      .join('\n');
    if (isQuotaExhaustionError(stopErrorText, rawTermReason)) {
      const rawPayloadModel = sanitizeModelSelectionName(payload.modelName || payload.model || '');
      const validPayloadModel =
        rawPayloadModel && !/^(?:auto|none|default)$/i.test(rawPayloadModel) ? rawPayloadModel : null;
      let routeStateModel = null;
      if (!validPayloadModel && convId) {
        const routeStatePath = join(analyticsDir, `.route_${convId}.json`);
        if (existsSync(routeStatePath)) {
          try {
            const parsedRoute = JSON.parse(readFileSync(routeStatePath, 'utf-8'));
            const candidate = sanitizeModelSelectionName(parsedRoute?.activeUiModel || '');
            if (candidate && !/^(?:auto|none|default)$/i.test(candidate)) {
              routeStateModel = candidate;
            }
          } catch {
            // Ignore unreadable route state
          }
        }
      }
      const failingModel =
        validPayloadModel ||
        (latestSlice ? resolveActiveUiModelFromTranscript(latestSlice) : null) ||
        routeStateModel ||
        (rawJsonl ? resolveActiveUiModelFromTranscript(rawJsonl) : null);
      if (failingModel) {
        registry = recordProviderQuotaExhaustion(registry, failingModel, {
          reason: payload.terminationReason || 'stop_hook_quota_error'
        });
        updated = true;
      }
    }

    if (updated) {
      saveCapabilityRegistry(registry, analyticsDir);
    }
  } catch {
    // Non-blocking fail-safe
  }

  process.stdout.write('{}\n');
  process.exit(0);
}

if (isDirectEntry) {
  main();
}
