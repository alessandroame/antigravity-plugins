/**
 * Adaptive Model & Effort Router Core Engine (Pure Headless Node.js)
 * Decouples abstract cognitive profiles (T1_INSTANT / LOW, T2_BALANCED / MEDIUM, T3_DEEP / HIGH)
 * from physical model names and effort modes.
 *
 * Future-proofing mechanisms:
 * 1. Zero-day lexical inference for newly released models and modes.
 * 2. Empirical self-calibration from transcript metrics (duration, tokens, error rate) after >= 5 samples.
 * 3. Built-in checksum drift detection and circuit-breaker fallback to `inherit` on deprecated subagent tiers.
 */

import { existsSync, readFileSync } from 'node:fs';

export const REGISTRY_SCHEMA_VERSION = 1;
export const CALIBRATION_MIN_SAMPLES = 5;

/**
 * Strips trailing system instructions appended to `<USER_SETTINGS_CHANGE>` model notices
 * (e.g. ". No need to comment on this change...").
 *
 * @param {unknown} rawModel
 * @returns {string}
 */
export function sanitizeModelSelectionName(rawModel) {
  if (typeof rawModel !== 'string') return '';
  return rawModel
    .replace(/(?:\\[rn])+/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/\.?\s+No need to comment on this change[\s\S]*$/i, '')
    .replace(/\.?\s+If reporting what model you are[\s\S]*$/i, '')
    .replace(/[.\s]+$/g, '')
    .replace(/^`+|`+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts an explicit reasoning mode embedded in a UI model label or model slug
 * (e.g. "Gemini 4 Carbon (Low)", "Gemini 4 Hydrogen (XHigh)", "gemini-4-carbon-low").
 *
 * @param {unknown} modelName
 * @returns {{ tier: 'LOW' | 'MEDIUM' | 'HIGH', effort: 'low' | 'medium' | 'high', modeLabel: string } | null}
 */
export function extractExplicitReasoningMode(modelName) {
  const clean = sanitizeModelSelectionName(modelName);
  if (!clean) return null;

  const parenMatch = clean.match(/\(\s*(xhigh|high|medium|med|low|minimal)\s*\)\s*$/i);
  const slugMatch = !parenMatch
    ? clean.match(/(?:^|[-_])(xhigh|high|medium|low)$/i)
    : null;
  const rawMode = parenMatch ? parenMatch[1] : slugMatch ? slugMatch[1] : '';
  if (!rawMode) return null;

  const lower = rawMode.toLowerCase();
  if (lower === 'low' || lower === 'minimal') {
    return { tier: 'LOW', effort: 'low', modeLabel: rawMode };
  }
  if (lower === 'medium' || lower === 'med') {
    return { tier: 'MEDIUM', effort: 'medium', modeLabel: rawMode };
  }
  if (lower === 'high' || lower === 'xhigh') {
    return { tier: 'HIGH', effort: 'high', modeLabel: rawMode };
  }
  return null;
}

/**
 * Normalizes either a display label ("Gemini 4 Carbon (Medium)", "Claude Sonnet 5.5 (High)")
 * or a runtime slug ("gemini-4-carbon-medium", "claude-sonnet-5-5-high") into a single canonical ID
 * so identical model+mode selections never trigger duplicate change notifications.
 *
 * @param {unknown} rawModel
 * @returns {string}
 */
export function normalizeCanonicalModelId(rawModel) {
  const clean = sanitizeModelSelectionName(rawModel);
  if (!clean || /^(?:auto|none|default)$/i.test(clean)) return '';

  return clean
    .toLowerCase()
    .replace(/\(\s*(xhigh|high|medium|med|low|minimal)\s*\)\s*$/i, (_, m) => {
      const lm = m.toLowerCase();
      if (lm === 'med') return '-medium';
      if (lm === 'minimal') return '-low';
      return `-${lm}`;
    })
    .replace(/(\d)\.(\d)/g, '$1-$2')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Formats a runtime model slug ("gemini-4-carbon-medium") or display string into a clean
 * human-readable label ("Gemini 4 Carbon (Medium)").
 *
 * @param {unknown} rawModel
 * @returns {string}
 */
export function formatHumanModelLabel(rawModel) {
  const clean = sanitizeModelSelectionName(rawModel);
  if (!clean) return '';
  if (/^gemini-pro-orchestrator$/i.test(clean)) return 'Orchestrator (Carbon)';
  if (/^gemini-pro-orchestrator-([a-z0-9]+)$/i.test(clean)) {
    const v = clean.replace(/^gemini-pro-orchestrator-/i, '');
    return `Orchestrator (${v.charAt(0).toUpperCase() + v.slice(1).toLowerCase()})`;
  }
  if (/\s/.test(clean) && /[A-Z]/.test(clean)) {
    return clean.replace(/\s+tiered(?=\s*\(|$)/gi, '').replace(/\s+/g, ' ').trim();
  }

  let base = clean;
  let modeBadge = '';
  const modeMatch = base.match(/[-_](xhigh|high|medium|low)$/i);
  if (modeMatch && !/flash[-_]lite$/i.test(base)) {
    const m = modeMatch[1].toLowerCase();
    modeBadge =
      m === 'xhigh' ? 'XHigh' : m === 'high' ? 'High' : m === 'medium' ? 'Medium' : 'Low';
    base = base.slice(0, -modeMatch[0].length);
  }
  base = base.replace(/[-_\s]+tiered$/i, '');

  base = base.replace(/-(\d)-(\d)(?=-|$)/g, ' $1.$2');
  const words = base
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((tok) => {
      const lower = tok.toLowerCase();
      if (lower === 'gpt') return 'GPT';
      if (lower === 'oss') return 'OSS';
      if (lower === 'ai') return 'AI';
      if (/^\d+b$/i.test(tok)) return tok.toUpperCase();
      if (/^[a-z]/i.test(tok)) return tok.charAt(0).toUpperCase() + tok.slice(1);
      return tok;
    });

  const title = words.join(' ');
  return modeBadge ? `${title} (${modeBadge})` : title;
}

export const COGNITIVE_PROFILES = Object.freeze({
  LOW: Object.freeze({
    profileId: 'T1_INSTANT',
    tier: 'LOW',
    effort: 'low',
    defaultSubagentModel: 'flash_lite',
    maxToolTurns: 2,
    recommendedSubagents: 0,
    description: 'Esecuzione istantanea per comandi operativi, micro-correzioni e lookup rapidi'
  }),
  MEDIUM: Object.freeze({
    profileId: 'T2_BALANCED',
    tier: 'MEDIUM',
    effort: 'medium',
    defaultSubagentModel: 'flash',
    maxToolTurns: 4,
    recommendedSubagents: 1,
    description: 'Impegno bilanciato per analisi codice, spiegazioni strutturate e modifiche su singolo modulo'
  }),
  HIGH: Object.freeze({
    profileId: 'T3_DEEP',
    tier: 'HIGH',
    effort: 'high',
    defaultSubagentModel: 'pro',
    maxToolTurns: 8,
    recommendedSubagents: 2,
    description: 'Ragionamento profondo per scelte architetturali, refactoring multi-file e trade-off multi-dominio'
  })
});

export const PROMPT_ARCHETYPES = Object.freeze({
  R1_MECHANICAL_OPS: Object.freeze({
    archetypeId: 'R1_MECHANICAL_OPS',
    labelIt: 'Operazioni meccaniche, test e conferme',
    tier: 'LOW',
    effort: 'low',
    defaultSubagentModel: 'flash_lite',
    defaultSubagentType: 'self'
  }),
  R2_QUICK_LOOKUP_MICROEDIT: Object.freeze({
    archetypeId: 'R2_QUICK_LOOKUP_MICROEDIT',
    labelIt: 'Domande rapide e micro-correzioni puntuali',
    tier: 'LOW',
    effort: 'low',
    defaultSubagentModel: 'flash_lite',
    defaultSubagentType: 'research'
  }),
  R3_CODE_INSPECTION: Object.freeze({
    archetypeId: 'R3_CODE_INSPECTION',
    labelIt: 'Ispezione codice e ricostruzione flussi',
    tier: 'MEDIUM',
    effort: 'medium',
    defaultSubagentModel: 'flash',
    defaultSubagentType: 'research'
  }),
  R4_SINGLE_MODULE_DEV: Object.freeze({
    archetypeId: 'R4_SINGLE_MODULE_DEV',
    labelIt: 'Sviluppo, bugfix o test su singolo modulo',
    tier: 'MEDIUM',
    effort: 'medium',
    defaultSubagentModel: 'flash',
    defaultSubagentType: 'self'
  }),
  R5_MULTI_FILE_REFACTOR: Object.freeze({
    archetypeId: 'R5_MULTI_FILE_REFACTOR',
    labelIt: 'Refactoring multi-file e implementazione piani',
    tier: 'HIGH',
    effort: 'high',
    defaultSubagentModel: 'pro',
    defaultSubagentType: 'self'
  }),
  R6_DEEP_ARCH_TRADEOFF: Object.freeze({
    archetypeId: 'R6_DEEP_ARCH_TRADEOFF',
    labelIt: 'Audit architetturali, piani e trade-off complessi',
    tier: 'HIGH',
    effort: 'high',
    defaultSubagentModel: 'pro',
    defaultSubagentType: 'research'
  })
});

export function extractModelBaseFamily(modelLabelOrSlug) {
  const human = formatHumanModelLabel(modelLabelOrSlug);
  if (!human) return '';
  return human
    .replace(/\s*\(\s*(?:xhigh|high|medium|med|low|minimal)\s*\)\s*$/i, '')
    .replace(/\s+tiered$/i, '')
    .trim();
}

/**
 * Identifies the quota pool provider ('gemini', 'claude', or 'other') for a model label or slug.
 * In Antigravity, Gemini/Orchestrator models share the 'gemini' quota pool while Claude Opus/Sonnet
 * models share an independent 'claude' quota pool.
 *
 * @param {unknown} modelLabelOrSlug
 * @returns {'gemini' | 'claude' | 'other'}
 */
export function extractModelProvider(modelLabelOrSlug) {
  const clean = sanitizeModelSelectionName(modelLabelOrSlug);
  if (!clean) return 'other';
  if (/^(?:claude\b|claude[-_])/i.test(clean)) return 'claude';
  if (
    /^(?:gemini\b|gemini[-_]|orchestrator\b)/i.test(clean) ||
    /\borchestrator\b/i.test(clean) ||
    /^(?:pro|flash(?:[-_ ]?lite)?)$/i.test(clean)
  ) {
    return 'gemini';
  }
  const human = formatHumanModelLabel(clean);
  if (/^claude\b/i.test(human)) return 'claude';
  if (/^(?:gemini\b|orchestrator\b)/i.test(human)) return 'gemini';
  return 'other';
}

/**
 * Parses a percentage string like "89%" or numeric value into a bounded number [0, 100], or null if invalid.
 *
 * @param {unknown} rawPct
 * @returns {number | null}
 */
export function parseQuotaRemainingPct(rawPct) {
  if (typeof rawPct === 'number' && Number.isFinite(rawPct)) {
    return Math.max(0, Math.min(100, rawPct));
  }
  if (typeof rawPct !== 'string') return null;
  const m = rawPct.trim().match(/^(-?\d+(?:\.\d+)?)\s*%?$/);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) ? Math.max(0, Math.min(100, val)) : null;
}

export const STALE_UNRESET_QUOTA_TTL_MS = 6 * 3600_000;

/**
 * Normalizes a providerFilter string ('all' | 'gemini-ui' | 'claude-ui', accepting 'gemini' / 'claude' aliases),
 * returning null for invalid values so corrupted strings never poison `lutConfig.providerFilter`.
 *
 * @param {unknown} rawFilter
 * @returns {'all' | 'gemini-ui' | 'claude-ui' | null}
 */
export function normalizeProviderFilter(rawFilter) {
  if (typeof rawFilter !== 'string') return null;
  const lower = rawFilter.trim().toLowerCase();
  if (lower === 'all') return 'all';
  if (lower === 'gemini-ui' || lower === 'gemini') return 'gemini-ui';
  if (lower === 'claude-ui' || lower === 'claude') return 'claude-ui';
  return null;
}

/**
 * Computes the effective remaining quota % for a `liveQuotas[slug]` entry at `nowMs`,
 * automatically resetting to 100% if `quota_resets <= nowMs` or if `quota_resets` is missing
 * and `nowMs - observedAtMs > STALE_UNRESET_QUOTA_TTL_MS` (6h).
 *
 * @param {object | null | undefined} qInfo
 * @param {number} [nowMs]
 */
export function computeSlugEffectiveQuotaPct(qInfo, nowMs = Date.now()) {
  if (!qInfo || typeof qInfo !== 'object') {
    return { pct: null, effectivePct: null, hasValidReset: false, parsedReset: NaN, windowAlreadyReset: false };
  }
  const pct = parseQuotaRemainingPct(qInfo.quota_remaining);
  if (pct === null) {
    return { pct: null, effectivePct: null, hasValidReset: false, parsedReset: NaN, windowAlreadyReset: false };
  }
  const parsedReset =
    typeof qInfo.quota_resets === 'string' && qInfo.quota_resets ? Date.parse(qInfo.quota_resets) : NaN;
  const hasValidReset = Number.isFinite(parsedReset);
  const staleWithoutReset =
    !hasValidReset &&
    typeof qInfo.observedAtMs === 'number' &&
    nowMs - qInfo.observedAtMs > STALE_UNRESET_QUOTA_TTL_MS;
  const windowAlreadyReset = (hasValidReset && parsedReset <= nowMs) || staleWithoutReset;
  const effectivePct = windowAlreadyReset ? 100 : pct;
  return { pct, effectivePct, hasValidReset, parsedReset, windowAlreadyReset };
}

const QUOTA_EXHAUSTION_ERROR_RX =
  /\b(?:quota[ _-]?(?:exceeded|exhausted|limit|reached)|resource[ _-]?exhausted|rate[ _-]?limit(?:ed|_exceeded)?|too many requests|(?:http|status(?:\s+code)?|error(?:\s+code)?)\s*[:=]?\s*429\b|\b429\s+(?:too\s+many\s+requests|rate[ _-]?limit|resource[ _-]?exhausted)\b|out of (?:tokens|quota|credits|capacity)|insufficient[ _-]?(?:quota|tokens|credits)|token[ _-]?budget[ _-]?exceeded|billing[ _-]?hard[ _-]?limit|usage[ _-]?limit[ _-]?reached)\b/i;

/**
 * Detects whether a Stop hook terminationReason or error message indicates token/quota exhaustion.
 *
 * @param {unknown} errorText
 * @param {unknown} [terminationReason]
 * @returns {boolean}
 */
export function isQuotaExhaustionError(errorText, terminationReason = '') {
  const term = typeof terminationReason === 'string' ? terminationReason.trim().toUpperCase() : '';
  if (term === 'MAX_TOKEN_BUDGET_EXCEEDED' || term === 'QUOTA_EXHAUSTED' || term === 'RESOURCE_EXHAUSTED') {
    return true;
  }
  const err = typeof errorText === 'string' ? errorText : '';
  return Boolean(err && QUOTA_EXHAUSTION_ERROR_RX.test(err));
}

/**
 * Extracts structured error metadata (`step.error` / `step.errorMessage`) from trailing ERROR steps
 * of a turn JSONL slice without inspecting arbitrary tool `content` (preventing false positives when
 * reading files that mention `RESOURCE_EXHAUSTED` or line `429`).
 *
 * @param {string} rawJsonl
 * @returns {string}
 */
export function extractTerminalTranscriptErrorText(rawJsonl) {
  if (typeof rawJsonl !== 'string' || !rawJsonl.trim()) return '';
  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const minIdx = Math.max(0, lines.length - 6);
  const errors = [];
  for (let i = lines.length - 1; i >= minIdx; i -= 1) {
    try {
      const step = JSON.parse(lines[i]);
      const isErrorStepType =
        step.type === 'ERROR_MESSAGE' || step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE';
      const isModelStep = step.type === 'PLANNER_RESPONSE' || step.source === 'MODEL';
      // Stop scanning backwards once we hit a successful model response: any earlier 429 was transient & recovered
      if (isModelStep && step.status !== 'ERROR' && !isErrorStepType && !step.error && !step.errorMessage) {
        break;
      }
      const isToolExecutionStep = Boolean(
        step.tool ||
          step.tool_name ||
          step.toolCall ||
          step.type === 'GENERIC' ||
          step.type === 'CORTEX_STEP_TYPE_MCP_TOOL' ||
          step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND'
      );
      if (isToolExecutionStep) continue;
      if (step.status === 'ERROR' || isErrorStepType) {
        if (typeof step.error === 'string' && step.error.trim()) errors.unshift(step.error.trim());
        if (typeof step.errorMessage === 'string' && step.errorMessage.trim()) {
          errors.unshift(step.errorMessage.trim());
        }
        if (typeof step.message === 'string' && step.message.trim()) {
          errors.unshift(step.message.trim());
        }
        if (isErrorStepType && typeof step.content === 'string' && step.content.trim()) {
          errors.unshift(step.content.trim());
        }
      }
    } catch {
      // Ignore malformed JSONL lines
    }
  }
  return errors.join('\n');
}

const ROLE_CLASS_ALIASES = Object.freeze({
  DYNAMIC_ORCHESTRATOR: 'DYNAMIC_ORCHESTRATOR',
  ORCHESTRATOR: 'DYNAMIC_ORCHESTRATOR',
  DYNAMIC_ORCHESTRATOR_HIGH: 'DYNAMIC_ORCHESTRATOR',
  DYNAMIC_ORCHESTRATOR_BALANCED: 'DYNAMIC_ORCHESTRATOR',
  FRONTIER_HEAVYWEIGHT: 'FRONTIER_HEAVYWEIGHT',
  FRONTIER_REASONING: 'FRONTIER_HEAVYWEIGHT',
  FRONTIER_DEEP_REASONING: 'FRONTIER_HEAVYWEIGHT',
  EFFICIENT_CODING: 'EFFICIENT_CODING',
  BALANCED_CODING: 'EFFICIENT_CODING',
  BALANCED_FRONTIER_REASONING: 'EFFICIENT_CODING',
  FAST_EXECUTION: 'FAST_EXECUTION',
  FAST_DAILY_DRIVER: 'FAST_EXECUTION',
  FAST_WORKHORSE: 'FAST_EXECUTION',
  LIGHTWEIGHT_TIER: 'FAST_EXECUTION',
  LEGACY_FAST: 'FAST_EXECUTION',
  LEGACY_FAST_EXECUTION: 'FAST_EXECUTION'
});

/**
 * Normalizes roleClass strings across kebab-case, snake_case, and SCREAMING_SNAKE_CASE.
 *
 * @param {unknown} rawRole
 * @returns {string | null}
 */
export function normalizeRoleClass(rawRole) {
  if (typeof rawRole !== 'string' || !rawRole.trim()) return null;
  const normalized = rawRole.trim().toUpperCase().replace(/[-\s]+/g, '_');
  return ROLE_CLASS_ALIASES[normalized] || normalized;
}

/**
 * Returns true if the given UI model name or slug resolves to a dynamic Orchestrator.
 *
 * @param {unknown} modelName
 * @param {object} [registry]
 * @returns {boolean}
 */
export function isDynamicOrchestratorModel(modelName, registry) {
  const clean = sanitizeModelSelectionName(modelName);
  if (!clean) return false;
  if (/\borchestrator\b/i.test(clean)) return true;
  const mappedDisplay = registry?.swarmDisplayNames?.[clean.toLowerCase()] || formatHumanModelLabel(clean);
  if (/\borchestrator\b/i.test(mappedDisplay)) return true;
  const baseFamily = extractModelBaseFamily(mappedDisplay);
  const rawRole = registry?.lutCalibration?.calibratedFamilies?.[baseFamily]?.roleClass;
  return normalizeRoleClass(rawRole) === 'DYNAMIC_ORCHESTRATOR';
}

export function createDefaultCapabilityRegistry() {
  return {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    updatedAtMs: 0,
    builtinChecksum: null,
    preInvocationContractHash: null,
    preInvocationModelOverrideSupported: false,
    pendingHarnessUpgradeNotice: null,
    lutConfig: {
      providerFilter: 'all',
      quotaFallbackPolicy: {
        enabled: true,
        warningThresholdPct: 10,
        criticalThresholdPct: 0
      }
    },
    availableRoster: [],
    allRuntimeModels: [],
    rosterSyncedAtMs: null,
    swarmDisplayNames: {},
    liveQuotas: {},
    providerQuotaState: {},
    pendingRosterRefresh: {
      required: false,
      detectedAtMs: null,
      notifiedAtMs: null,
      notifiedConversationIds: []
    },
    pendingDocCalibration: {
      required: false,
      uncalibratedFamilies: [],
      detectedAtMs: null,
      notifiedAtMs: null,
      notifiedConversationIds: []
    },
    pendingBuiltinCollisionCheck: {
      required: false,
      previousChecksum: null,
      currentChecksum: null,
      detectedAtMs: null,
      notifiedAtMs: null,
      notifiedConversationIds: [],
      lastVerifiedBaselineChecksum: null
    },
    lutCalibration: {
      calibratedAtMs: null,
      sourceDocs: [],
      calibratedFamilies: {},
      archetypeTargets: {}
    },
    subagentTiers: {
      flash_lite: { status: 'active', mappedTier: 'LOW', fallback: 'inherit' },
      flash: { status: 'active', mappedTier: 'MEDIUM', fallback: 'inherit' },
      pro: { status: 'active', mappedTier: 'HIGH', fallback: 'inherit' },
      inherit: { status: 'active', mappedTier: 'MEDIUM', fallback: 'inherit' }
    },
    effortModes: {
      low: { mappedTier: 'LOW', source: 'builtin' },
      medium: { mappedTier: 'MEDIUM', source: 'builtin' },
      high: { mappedTier: 'HIGH', source: 'builtin' },
      xhigh: { mappedTier: 'HIGH', source: 'builtin' }
    },
    models: {
      'gemini-2.5-flash-lite': {
        tier: 'LOW',
        effort: 'low',
        source: 'seed',
        samples: 0,
        avgDurationMs: 12000,
        avgOutputTokens: 350,
        errorRate: 0
      },
      'gemini-2.5-flash': {
        tier: 'MEDIUM',
        effort: 'medium',
        source: 'seed',
        samples: 0,
        avgDurationMs: 28000,
        avgOutputTokens: 900,
        errorRate: 0
      },
      'gemini-2.5-pro': {
        tier: 'HIGH',
        effort: 'high',
        source: 'seed',
        samples: 0,
        avgDurationMs: 65000,
        avgOutputTokens: 1800,
        errorRate: 0
      }
    }
  };
}

const LOW_MODEL_TOKENS_RX = /\b(?:lite|nano|mini|haiku|instant|fast|small|micro|flash[-_ ]?lite|8b|7b)\b/i;
const HIGH_MODEL_TOKENS_RX =
  /\b(?:pro|ultra|opus|thinking|deep|max|reasoner|o1|o3|o4|premier|flagship|heavy|large)\b/i;
const MEDIUM_MODEL_TOKENS_RX = /\b(?:flash|sonnet|standard|balanced|medium|default|turbo)\b/i;

const LOW_MODE_TOKENS_RX = /\b(?:low|minimal|fast|instant|quick|off|lite|0\.25)\b/i;
const HIGH_MODE_TOKENS_RX = /\b(?:xhigh|high|max|deep|ultra|extended|exhaustive|thorough|1\.00|1\.0)\b/i;
const MEDIUM_MODE_TOKENS_RX = /\b(?:medium|med|standard|balanced|auto|adaptive|normal|0\.50|0\.5)\b/i;

/**
 * Infers the cognitive tier (LOW, MEDIUM, HIGH) of any model (including newly released future models)
 * using zero-day lexical heuristics and optional empirical runtime telemetry.
 *
 * @param {string} modelName
 * @param {{ samples?: number, avgDurationMs?: number, avgOutputTokens?: number, errorRate?: number }} [metrics]
 * @returns {{ tier: 'LOW' | 'MEDIUM' | 'HIGH', effort: 'low' | 'medium' | 'high', confidence: 'empirical' | 'lexical' | 'fallback', reason: string }}
 */
export function inferModelCapability(modelName, metrics = {}) {
  const clean = sanitizeModelSelectionName(modelName);
  const samples = typeof metrics.samples === 'number' ? metrics.samples : 0;
  const avgDurationMs = typeof metrics.avgDurationMs === 'number' ? metrics.avgDurationMs : 0;
  const avgOutputTokens = typeof metrics.avgOutputTokens === 'number' ? metrics.avgOutputTokens : 0;
  const errorRate = typeof metrics.errorRate === 'number' ? metrics.errorRate : 0;

  // Stage 0: Explicit parenthetical or suffix reasoning mode (e.g. "(Low)", "(Medium)", "(High)")
  // directly declares active reasoning depth and must never be overwritten by multi-tool turn duration.
  const explicitMode = extractExplicitReasoningMode(clean);
  if (explicitMode) {
    return {
      tier: explicitMode.tier,
      effort: explicitMode.effort,
      confidence: 'lexical',
      reason: `modalità di ragionamento esplicita (${explicitMode.modeLabel}) rilevata dal selettore UI`
    };
  }

  // Stage 0b: Dynamic Orchestrators natively route across Carbon/Argon/Neon and Hydrogen
  if (/\borchestrator\b/i.test(clean)) {
    if (/\bargon\b/i.test(clean)) {
      return {
        tier: 'MEDIUM',
        effort: 'medium',
        confidence: 'lexical',
        isDynamicOrchestrator: true,
        reason: 'orchestratore dinamico bilanciato (Argon + Hydrogen)'
      };
    }
    if (/\bneon\b/i.test(clean)) {
      return {
        tier: 'HIGH',
        effort: 'high',
        confidence: 'lexical',
        isDynamicOrchestrator: true,
        reason: 'orchestratore dinamico efficiente (Neon + Hydrogen)'
      };
    }
    return {
      tier: 'HIGH',
      effort: 'high',
      confidence: 'lexical',
      isDynamicOrchestrator: true,
      reason: 'orchestratore dinamico multi-step (Carbon + Hydrogen)'
    };
  }

  // Stage 2: Empirical self-calibration overrides lexical guess once >= 5 samples are collected
  if (samples >= CALIBRATION_MIN_SAMPLES && avgDurationMs > 0) {
    if (avgDurationMs >= 55000 || avgOutputTokens >= 2200) {
      return {
        tier: 'HIGH',
        effort: 'high',
        confidence: 'empirical',
        reason: `auto-calibrato su ${samples} turni (durata media ${Math.round(avgDurationMs / 1000)}s, ragionamento profondo)`
      };
    }
    if (avgDurationMs <= 18000 && avgOutputTokens <= 600 && errorRate <= 0.05) {
      return {
        tier: 'LOW',
        effort: 'low',
        confidence: 'empirical',
        reason: `auto-calibrato su ${samples} turni (risposta rapida ${Math.round(avgDurationMs / 1000)}s)`
      };
    }
    return {
      tier: 'MEDIUM',
      effort: 'medium',
      confidence: 'empirical',
      reason: `auto-calibrato su ${samples} turni (bilanciato ${Math.round(avgDurationMs / 1000)}s)`
    };
  }

  // Stage 1: Zero-day lexical inference on model name
  if (clean) {
    if (LOW_MODEL_TOKENS_RX.test(clean)) {
      return {
        tier: 'LOW',
        effort: 'low',
        confidence: 'lexical',
        reason: 'famiglia modello leggera/istantanea rilevata dal nome'
      };
    }
    if (HIGH_MODEL_TOKENS_RX.test(clean)) {
      return {
        tier: 'HIGH',
        effort: 'high',
        confidence: 'lexical',
        reason: 'famiglia modello ad alta capacità/thinking rilevata dal nome'
      };
    }
    if (MEDIUM_MODEL_TOKENS_RX.test(clean)) {
      return {
        tier: 'MEDIUM',
        effort: 'medium',
        confidence: 'lexical',
        reason: 'famiglia modello bilanciata rilevata dal nome'
      };
    }
  }

  // Stage 3: Safe fallback for unknown codenames
  return {
    tier: 'MEDIUM',
    effort: 'medium',
    confidence: 'fallback',
    reason: 'modello con nome non standard, applicato profilo intermedio di sicurezza'
  };
}

/**
 * Infers the tier for a newly introduced Effort or Thinking mode string.
 * @param {string} modeName
 * @returns {{ mappedTier: 'LOW' | 'MEDIUM' | 'HIGH', effort: 'low' | 'medium' | 'high' }}
 */
export function inferModeCapability(modeName) {
  const clean = typeof modeName === 'string' ? modeName.trim() : '';
  if (HIGH_MODE_TOKENS_RX.test(clean)) {
    return { mappedTier: 'HIGH', effort: 'high' };
  }
  if (LOW_MODE_TOKENS_RX.test(clean)) {
    return { mappedTier: 'LOW', effort: 'low' };
  }
  if (MEDIUM_MODE_TOKENS_RX.test(clean)) {
    return { mappedTier: 'MEDIUM', effort: 'medium' };
  }
  return { mappedTier: 'MEDIUM', effort: 'medium' };
}

const SUBAGENT_TIER_RANK_MAP = Object.freeze({
  flash_lite: 'LOW',
  flash: 'MEDIUM',
  pro: 'HIGH'
});

const SUBAGENT_STEPDOWN_CHAIN = Object.freeze({
  pro: ['pro', 'flash', 'flash_lite', 'inherit'],
  flash: ['flash', 'flash_lite', 'inherit'],
  flash_lite: ['flash_lite', 'flash', 'inherit']
});

function isGeminiSubagentTierHealthy(subTier, reg, pools) {
  if (subTier === 'inherit') return true;
  if (!pools?.gemini?.partiallyExhausted) return !pools?.gemini?.exhausted;
  const targetCogTier = SUBAGENT_TIER_RANK_MAP[subTier];
  if (!targetCogTier) return true;
  const exhaustedSet = new Set((pools.gemini.exhaustedSlugs || []).map((s) => String(s).toLowerCase()));
  const matchingSlugs = [];
  for (const slug of Object.keys(reg.liveQuotas || {})) {
    if (extractModelProvider(slug) !== 'gemini') continue;
    if (isDynamicOrchestratorModel(slug, reg)) continue;
    const label = reg.swarmDisplayNames?.[slug.toLowerCase()] || formatHumanModelLabel(slug);
    if (inferModelCapability(label).tier === targetCogTier) {
      matchingSlugs.push(slug.toLowerCase());
    }
  }
  if (matchingSlugs.length === 0) return true;
  return matchingSlugs.some((s) => !exhaustedSet.has(s));
}

/**
 * Resolves a safe subagent `Model` value for `invoke_subagent`, applying a circuit-breaker
 * fallback to `'inherit'` if a tier is deprecated, Gemini is exhausted, or Claude is active,
 * and stepping down gracefully when Gemini is partially exhausted by tier.
 *
 * @param {'LOW' | 'MEDIUM' | 'HIGH'} desiredTier
 * @param {object} [registry]
 * @returns {'flash_lite' | 'flash' | 'pro' | 'inherit'}
 */
export function resolveSafeSubagentModel(desiredTier, registry, options = {}) {
  const reg = registry || createDefaultCapabilityRegistry();
  const profile = COGNITIVE_PROFILES[desiredTier] || COGNITIVE_PROFILES.MEDIUM;
  const candidate = profile.defaultSubagentModel;
  const tierEntry = reg.subagentTiers?.[candidate];

  if (!tierEntry || tierEntry.status !== 'active') {
    return 'inherit';
  }

  // Cross-provider & provider-affinity circuit-breaker:
  // 1. Subagent tiers ('flash_lite' | 'flash' | 'pro') ALWAYS hit the Gemini pool, so if Gemini is EXHAUSTED return 'inherit'.
  // 2. If the user explicitly selected a Claude model (and Claude is not exhausted), return 'inherit' so subagents stay on Claude.
  const pools = evaluateProviderQuotaPools(reg, options.nowMs);
  const activeProv = options.activeUiModel ? extractModelProvider(options.activeUiModel) : null;
  if (pools.gemini.state === 'EXHAUSTED' || (activeProv === 'claude' && !pools.claude.exhausted)) {
    return 'inherit';
  }

  const chain = SUBAGENT_STEPDOWN_CHAIN[candidate] || [candidate, 'inherit'];
  for (const cand of chain) {
    if (cand === 'inherit') return 'inherit';
    const entry = reg.subagentTiers?.[cand];
    if (!entry || entry.status !== 'active') continue;
    if (isGeminiSubagentTierHealthy(cand, reg, pools)) {
      return cand;
    }
  }

  return 'inherit';
}

// --- Prompt Complexity & Intent Patterns ---

const FORCE_HIGH_PATTERNS = [
  /(?:^|\s)--(?:high|pro|deep|force)(?:\s|$)/i,
  /\b(?:forza\s+pro|usa\s+pro|massima\s+qualit[aà]|effort\s+high|ragionamento\s+profondo)\b/i
];

const FORCE_LOW_PATTERNS = [
  /(?:^|\s)--(?:low|fast|skip|lite)(?:\s|$)/i,
  /\b(?:risposta\s+veloce|vai\s+veloce|effort\s+low|usa\s+flash[-_ ]?lite|senza\s+subagent)\b/i
];

const OPS_GUARD_PATTERNS = [
  /^\/(?:memory-sync|take-note|review-notes|next-step|validate-plugins|focus-audit|plugin-analytics|telemetry-export|model-router)\b/i,
  /^(?:git\s+(?:status|add|commit|diff|log|push|pull|branch|checkout|worktree)|npm\s+(?:test|run\s+sync|run\s+validate)|node\s+(?:--test|scripts\/validate\.mjs))\b/i,
  /^(?:fai\s+(?:il\s+)?commit|esegui\s+i\s+test|lancia\s+i\s+test|sincronizza\s+i\s+plugin|aggiorna\s+i\s+plugin\w*|aggiorna\s+la\s+memoria|start\s+server)\s*[.!]?$/i,
  /^(?:fallo|procedi|ok\s+procedi|vai(?:\s+pure)?|esegui(?:\s+il\s+piano)?|applica(?:\s+il\s+piano)?|implementa\s+il\s+piano|s[iì]\s+procedi)\s*[.!]?$/i
];

const READONLY_OVERRIDE_PATTERNS = [
  /\b(?:non\s+agire|[eè]\s+solo\s+una?\s+domanda|solo\s+una?\s+domanda|non\s+modificare\s+nulla|non\s+toccare\s+(?:il\s+)?codice|senza\s+modificare\s+nulla)\b/i
];

const READONLY_START_PATTERNS = [
  /^\/how-its-made\b/i,
  /^(?:spiega(?:mi)?|mostra(?:mi)?|leggi|dove\s+si\s+trova|cosa\s+fa|come\s+funziona|come\s+mai|perch[eé]\s+(?:c'[eè]|non|la|il|lo|i|gli|le)|non\s+(?:comprendo|capisco)|a\s+che\s+punto\s+siamo|qual\s+[eè]|quali\s+sono|elenca|mi\s+dai|define|explain|where\s+is|show\s+me|what\s+does|why\s+is)\b/i
];

const MICRO_EDIT_PATTERNS = [
  /\b(?:correggi\s+(?:il\s+)?(?:typo|refuso)|fix\s+typo|rinomina|rename|cambia\s+il\s+(?:colore|testo|padding|margine|titolo|numero|valore)|aggiorna\s+la\s+versione|bump\s+version|fix\s+(?:lint|import))\b/i
];

const CODE_EXPLAIN_OR_SINGLE_MOD_RX =
  /\b(?:\/how-its-made|come\s+funziona|architettura\s+di|flusso\s+di|spiega(?:mi)?\s+il\s+(?:flusso|codice|meccanismo|funzionamento)|aggiungi\s+(?:un\s+)?(?:test|controllo|campo|parametro|flag)|correggi\s+il\s+bug|fixa\s+il\s+bug|gestisci\s+il\s+caso|estendi|implementa)\b/i;

const HIGH_INTENT_OR_TRADEOFF_RX =
  /\b(?:fai\s+un\s+piano|audit\b|verifica\s+(?:approfondita|architetturale|completa|integrit[aà])|progett\w+|architettur\w+|nuova\s+funzionalit[aà]|nuovo\s+(?:plugin|modulo|sistema|flusso|metodo)|rifattorizz\w+|refactor\w*|struttur\w+|impost\w+|organizz\w+|auto[- ]?apprendimento|come\s+conviene|bilanci\w+|ottimizz\w+\s+il\s+consumo|tutt[ei]\s+(?:le|i)\s+(?:regole|skill|plugin|file)|pro\s+e\s+contro|vantaggi\s+e\s+svantaggi|trade[- ]?off|bivio|compromess\w+|race\s+condition|regression\w+|multi[- ]?file|strategi\w+\s+conviene|approcci\w+\s+miglior\w+|future[- ]?proof)\b/i;

const TENSION_ARCH_RX =
  /\b(?:audit|piano|progett\w+|architettur\w+|funzionalit[aà]|feature|rifattorizz\w+|refactor\w*|miglior\w+|ottimizz\w+|motore|headless|core|algoritm\w+|struttur\w+|organizz\w+|impost\w+|metodolog\w+|percors\w+|protocollo|multi[- ]?file|plugin|orchestraz\w+|auto[- ]?apprendimento)\b/i;

const TENSION_UX_RX =
  /\b(?:utente|ux|ui|interfaccia|flusso|click|fatica|passaggi|pulsant\w+|botton\w+|form|modulo|dashboard|vista|mobile|360px|responsive|ergonomi\w+|semplicit[aà]|comodo|automatic\w+|preferenz\w+|feedback|prospettiv\w+|punto\s+di\s+vista|stakeholder|ruol\w+|domini\w*|chiarezz\w+|fruibilit[aà]|esperienz\w+)\b/i;

const TENSION_EDGE_RX =
  /\b(?:input|parsing|parser|validaz\w+|validatore|compatibilit[aà]|format\w+|casi\s+limite|edge\s+case|error\w+|fallback|cache|concorrenz\w+|race\s+condition|deterministic\w+|a\s+priori|sogli\w+|filtr\w+|ricerca|tolleranz\w+|sicurezz\w+|rischi\w*|vincol\w+|limiti|critic\w+|affidabilit[aà]|regression\w+|latenza)\b/i;

const TENSION_OPEN_RX =
  /\b(?:c'[eè]\s+qualche\s+modo|come\s+(?:possiamo|facciamo|conviene|potremmo)|conviene|dove\s+conviene|meglio|alternativ\w+|strategi\w+|approcci\w+|opzion\w+|valuta(?:re|zione)?|confront\w+|competere|collaborare|bilanci\w+|compromess\w+|trade[- ]?off|pro\s+e\s+contro|vantaggi\s+e\s+svantaggi|criteri\w*|priorit[aà])\b/i;

/**
 * Strips router/skizzo flags to inspect clean semantic content.
 * @param {unknown} rawPrompt
 * @returns {string}
 */
export function normalizeRouterPrompt(rawPrompt) {
  if (typeof rawPrompt !== 'string') return '';
  return rawPrompt
    .replace(/^\s*\/(?:skizzo|model-router)\b/i, '')
    .replace(/(?:^|\s)--(?:high|pro|deep|force|low|fast|skip|lite|medium|status|scan|json)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Evaluates whether the currently active UI model is misaligned with the prompt's cognitive tier.
 *
 * @param {'LOW' | 'MEDIUM' | 'HIGH'} promptTier
 * @param {string | null | undefined} activeUiModel
 * @param {object} [registry]
 * @returns {{ mismatchType: 'NONE' | 'OVERPROVISIONED_UI_MODEL' | 'UNDERPROVISIONED_UI_MODEL', uiModelTier: 'LOW' | 'MEDIUM' | 'HIGH' | null, recommendation: string | null }}
 */
export function evaluateUiModelAlignment(promptTier, activeUiModel, registry, options = {}) {
  const cleanUiModel = sanitizeModelSelectionName(activeUiModel);
  if (!cleanUiModel || /^(?:auto|none|default)$/i.test(cleanUiModel)) {
    return { mismatchType: 'NONE', uiModelTier: null, recommendation: null };
  }

  const reg = registry || createDefaultCapabilityRegistry();
  if (isDynamicOrchestratorModel(cleanUiModel, reg)) {
    const orchCap = inferModelCapability(cleanUiModel);
    return {
      mismatchType: 'NONE',
      uiModelTier: orchCap.tier,
      isDynamicOrchestrator: true,
      recommendation: null
    };
  }

  const key = cleanUiModel.toLowerCase();
  const explicitMode = extractExplicitReasoningMode(cleanUiModel);
  const known = reg.models?.[key];
  const uiModelTier = explicitMode
    ? explicitMode.tier
    : known
      ? known.tier
      : inferModelCapability(cleanUiModel).tier;

  const pools = evaluateProviderQuotaPools(reg, options.nowMs);
  const isClaudeActive = extractModelProvider(cleanUiModel) === 'claude';
  const allAvailableExhausted =
    (pools.gemini.exhausted && (!pools.claude.availableInRoster || pools.claude.exhausted)) ||
    (isClaudeActive &&
      pools.claude.exhausted &&
      (!pools.gemini.availableInRoster || pools.gemini.exhausted));
  const preferClaudeTarget =
    pools.claude.availableInRoster &&
    ((isClaudeActive && !pools.claude.exhausted) ||
      (pools.gemini.exhausted && !pools.claude.exhausted));

  const pickHealthyTierLabel = (poolSummary, desiredTier, defaultLabel) => {
    const defSlug = resolveRuntimeModelSlug(defaultLabel, reg);
    if (!defSlug || !poolSummary?.exhaustedSlugs?.includes(defSlug)) return defaultLabel;
    const healthy = Array.isArray(poolSummary?.healthySlugs) ? poolSummary.healthySlugs : [];
    const exactMatch = healthy.find((s) => {
      const lbl = reg.swarmDisplayNames?.[s] || formatHumanModelLabel(s);
      return inferModelCapability(lbl).tier === desiredTier;
    });
    if (exactMatch) return reg.swarmDisplayNames?.[exactMatch] || formatHumanModelLabel(exactMatch);
    if (healthy.length > 0) {
      return reg.swarmDisplayNames?.[healthy[0]] || formatHumanModelLabel(healthy[0]);
    }
    return null;
  };

  if (uiModelTier === 'HIGH' && promptTier === 'LOW') {
    const claudeLowTarget = preferClaudeTarget
      ? pickHealthyTierLabel(pools.claude, 'LOW', 'Claude Sonnet 5.5 (Low)')
      : null;
    const gemLowTarget = !pools.gemini.exhausted
      ? pickHealthyTierLabel(pools.gemini, 'LOW', 'Gemini 4 Hydrogen (Low)')
      : null;
    const chosenLow = claudeLowTarget || gemLowTarget;
    const isSameLow =
      chosenLow && normalizeCanonicalModelId(chosenLow) === normalizeCanonicalModelId(cleanUiModel);
    const lowHint =
      allAvailableExhausted || isSameLow || !chosenLow
        ? 'nessun modello più leggero con quota residua disponibile al momento'
        : preferClaudeTarget && claudeLowTarget
          ? `passa a ${claudeLowTarget} nel selettore modello`
          : `passa a ${gemLowTarget || 'Gemini 4 Hydrogen (Low)'} o delega a flash_lite`;
    return {
      mismatchType: 'OVERPROVISIONED_UI_MODEL',
      uiModelTier,
      recommendation: `Modello UI '${cleanUiModel}' (HIGH) sovradimensionato per un task LOW: ${lowHint}.`
    };
  }

  if (uiModelTier === 'LOW' && promptTier === 'HIGH') {
    const claudeHighTarget = preferClaudeTarget
      ? pickHealthyTierLabel(pools.claude, 'HIGH', 'Claude Opus 5.5 (High)')
      : null;
    const gemHighTarget = !pools.gemini.exhausted
      ? pickHealthyTierLabel(pools.gemini, 'HIGH', 'Gemini 4 Carbon (High)')
      : null;
    const chosenHigh = claudeHighTarget || gemHighTarget;
    const isSameHigh =
      chosenHigh && normalizeCanonicalModelId(chosenHigh) === normalizeCanonicalModelId(cleanUiModel);
    const highHint =
      allAvailableExhausted || (isSameHigh && pools.gemini.exhausted) || !chosenHigh
        ? 'le varianti HIGH risultano a quota esaurita (attendi il rinnovo delle quote)'
        : preferClaudeTarget && claudeHighTarget && !isSameHigh
          ? `passa il selettore UI su ${claudeHighTarget}`
          : `passa il selettore UI su ${gemHighTarget || 'Gemini 4 Carbon (High)'} / Orchestrator (Carbon) o delega a invoke_subagent con Model: 'pro'`;
    return {
      mismatchType: 'UNDERPROVISIONED_UI_MODEL',
      uiModelTier,
      recommendation: `Modello UI '${cleanUiModel}' (LOW) sottodimensionato per un task architetturale HIGH: ${highHint}.`
    };
  }

  return { mismatchType: 'NONE', uiModelTier, recommendation: null };
}

const DEFAULT_ORCHESTRATOR_BY_ARCHETYPE = Object.freeze({
  R4_SINGLE_MODULE_DEV: Object.freeze({
    model: 'Orchestrator (Argon)',
    whenToSelectIt:
      'Ideale per sviluppo e test su singolo modulo: alterna Argon e Hydrogen automaticamente senza cambi manuali.'
  }),
  R5_MULTI_FILE_REFACTOR: Object.freeze({
    model: 'Orchestrator (Carbon)',
    whenToSelectIt:
      'Ideale per refactoring multi-file e workflow end-to-end: alterna Carbon sui passaggi complessi e Hydrogen su quelli meccanici.'
  }),
  R6_DEEP_ARCH_TRADEOFF: Object.freeze({
    model: 'Orchestrator (Carbon)',
    whenToSelectIt:
      'Consigliato se al piano/audit segue implementazione multi-step nella stessa sessione senza dover cambiare modello.'
  })
});

const DEFAULT_ALT_UI_BY_ARCHETYPE = Object.freeze({
  R4_SINGLE_MODULE_DEV: 'Orchestrator (Argon)',
  R5_MULTI_FILE_REFACTOR: 'Gemini 4 Carbon (High)',
  R6_DEEP_ARCH_TRADEOFF: 'Orchestrator (Carbon)'
});

export const DEFAULT_CLAUDE_FALLBACK_BY_ARCHETYPE = Object.freeze({
  R1_MECHANICAL_OPS: Object.freeze({
    primaryUiModel: 'Claude Sonnet 5.5 (Low)',
    alternativeUiModel: 'Claude Sonnet 5.5 (Medium)',
    slug: 'claude-sonnet-5-5-low'
  }),
  R2_QUICK_LOOKUP_MICROEDIT: Object.freeze({
    primaryUiModel: 'Claude Sonnet 5.5 (Low)',
    alternativeUiModel: 'Claude Sonnet 5.5 (Medium)',
    slug: 'claude-sonnet-5-5-low'
  }),
  R3_CODE_INSPECTION: Object.freeze({
    primaryUiModel: 'Claude Sonnet 5.5 (Medium)',
    alternativeUiModel: 'Claude Sonnet 5.5 (Low)',
    slug: 'claude-sonnet-5-5-medium'
  }),
  R4_SINGLE_MODULE_DEV: Object.freeze({
    primaryUiModel: 'Claude Sonnet 5.5 (Medium)',
    alternativeUiModel: 'Claude Opus 5.5 (Medium)',
    slug: 'claude-sonnet-5-5-medium'
  }),
  R5_MULTI_FILE_REFACTOR: Object.freeze({
    primaryUiModel: 'Claude Opus 5.5 (High)',
    alternativeUiModel: 'Claude Sonnet 5.5 (High)',
    slug: 'claude-opus-5-5-high'
  }),
  R6_DEEP_ARCH_TRADEOFF: Object.freeze({
    primaryUiModel: 'Claude Opus 5.5 (High)',
    alternativeUiModel: 'Claude Opus 5.5 (Medium)',
    slug: 'claude-opus-5-5-high'
  })
});

export const DEFAULT_GEMINI_FALLBACK_BY_ARCHETYPE = Object.freeze({
  R1_MECHANICAL_OPS: Object.freeze({
    primaryUiModel: 'Gemini 4 Hydrogen (Low)',
    alternativeUiModel: 'Gemini 4 Hydrogen (Medium)',
    slug: 'gemini-4-hydrogen-low'
  }),
  R2_QUICK_LOOKUP_MICROEDIT: Object.freeze({
    primaryUiModel: 'Gemini 4 Hydrogen (Low)',
    alternativeUiModel: 'Gemini 4 Hydrogen (Medium)',
    slug: 'gemini-4-hydrogen-low'
  }),
  R3_CODE_INSPECTION: Object.freeze({
    primaryUiModel: 'Gemini 4 Neon (Medium)',
    alternativeUiModel: 'Orchestrator (Argon)',
    slug: 'gemini-4-neon-medium'
  }),
  R4_SINGLE_MODULE_DEV: Object.freeze({
    primaryUiModel: 'Gemini 4 Neon (Medium)',
    alternativeUiModel: 'Orchestrator (Neon)',
    slug: 'gemini-4-neon-medium'
  }),
  R5_MULTI_FILE_REFACTOR: Object.freeze({
    primaryUiModel: 'Orchestrator (Carbon)',
    alternativeUiModel: 'Orchestrator (Neon)',
    slug: 'gemini-pro-orchestrator'
  }),
  R6_DEEP_ARCH_TRADEOFF: Object.freeze({
    primaryUiModel: 'Gemini 4 Carbon (High)',
    alternativeUiModel: 'Gemini 4 Neon (High)',
    slug: 'gemini-4-carbon-high'
  })
});

/**
 * Resolves the runtime slug (suitable for `swarm{action:"model"}` or `CreateConversation`)
 * for a UI model label using the registry or canonical ID normalization.
 *
 * @param {string | null | undefined} uiModelLabel
 * @param {object} [registry]
 * @returns {string | null}
 */
export function resolveRuntimeModelSlug(uiModelLabel, registry) {
  const clean = sanitizeModelSelectionName(uiModelLabel);
  if (!clean) return null;
  if (/^Orchestrator\s*\(\s*Carbon\s*\)$/i.test(clean) || /^gemini-pro-orchestrator$/i.test(clean)) {
    return 'gemini-pro-orchestrator';
  }
  const orchMatch =
    clean.match(/^Orchestrator\s*\(\s*([a-z0-9]+)\s*\)$/i) ||
    clean.match(/^gemini-pro-orchestrator-([a-z0-9]+)$/i);
  if (orchMatch) return `gemini-pro-orchestrator-${orchMatch[1].toLowerCase()}`;

  // Normalize runtime '-tiered-' slugs (e.g. 'gemini-4-carbon-tiered-high') to standard human/slug form
  const normalizedHuman = formatHumanModelLabel(clean);
  const candidatesLower = [...new Set([clean.toLowerCase(), normalizedHuman.toLowerCase()].filter(Boolean))];

  if (registry?.swarmDisplayNames) {
    for (const cand of candidatesLower) {
      if (registry.swarmDisplayNames[cand]) return cand;
    }
    for (const [slug, disp] of Object.entries(registry.swarmDisplayNames)) {
      if (typeof disp === 'string' && candidatesLower.includes(disp.toLowerCase())) {
        return slug;
      }
    }
  }
  for (const cand of candidatesLower) {
    const modelEntry = registry?.models?.[cand];
    if (modelEntry?.slug) return modelEntry.slug;
  }
  return normalizeCanonicalModelId(normalizedHuman || clean) || null;
}

/**
 * Evaluates live quota remaining %, reset timestamps, and runtime exhaustion flags across
 * the independent 'gemini' and 'claude' provider pools.
 * Automatically resets exhausted pools once `quota_resets` / `resetsAtMs` has passed.
 *
 * @param {object} [registry]
 * @param {number} [nowMs]
 */
export function evaluateProviderQuotaPools(registry, nowMs = Date.now()) {
  const reg = registry || createDefaultCapabilityRegistry();
  const policy = reg.lutConfig?.quotaFallbackPolicy || {};
  const enabled = policy.enabled !== false;
  const warningThresholdPct =
    typeof policy.warningThresholdPct === 'number' ? policy.warningThresholdPct : 10;
  const criticalThresholdPct =
    typeof policy.criticalThresholdPct === 'number' ? policy.criticalThresholdPct : 0;

  const buildPoolSummary = (provider) => {
    let minPct = null;
    let maxPct = null;
    let minPctResetIso = null;
    let minPctResetMs = null;
    let anyActiveResetIso = null;
    let anyActiveResetMs = null;
    let modelCount = 0;
    const exhaustedSlugs = [];
    const healthySlugs = [];

    const runtimeIdSet =
      Array.isArray(reg.allRuntimeModels) && reg.allRuntimeModels.length > 0
        ? new Set(reg.allRuntimeModels.map((s) => String(s).toLowerCase()))
        : null;

    for (const [slug, qInfo] of Object.entries(reg.liveQuotas || {})) {
      if (!qInfo || typeof qInfo !== 'object') continue;
      if (runtimeIdSet && !runtimeIdSet.has(slug.toLowerCase())) continue;
      if (extractModelProvider(slug) !== provider) continue;
      const { effectivePct, hasValidReset, parsedReset, windowAlreadyReset } =
        computeSlugEffectiveQuotaPct(qInfo, nowMs);
      if (effectivePct === null) continue;
      modelCount += 1;

      if (effectivePct <= criticalThresholdPct) {
        exhaustedSlugs.push(slug.toLowerCase());
      } else {
        healthySlugs.push(slug.toLowerCase());
      }

      if (minPct === null || effectivePct < minPct) {
        minPct = effectivePct;
        minPctResetMs = hasValidReset && !windowAlreadyReset ? parsedReset : null;
        minPctResetIso = hasValidReset && !windowAlreadyReset ? qInfo.quota_resets : null;
      } else if (
        effectivePct === minPct &&
        hasValidReset &&
        !windowAlreadyReset &&
        (minPctResetMs === null || parsedReset > minPctResetMs)
      ) {
        minPctResetMs = parsedReset;
        minPctResetIso = qInfo.quota_resets;
      }

      if (maxPct === null || effectivePct > maxPct) {
        maxPct = effectivePct;
      }
      if (hasValidReset && !windowAlreadyReset) {
        if (anyActiveResetMs === null || parsedReset > anyActiveResetMs) {
          anyActiveResetMs = parsedReset;
          anyActiveResetIso = qInfo.quota_resets;
        }
      }
    }

    let latestResetIso = minPctResetIso || anyActiveResetIso;

    const runtimeState = reg.providerQuotaState?.[provider] || null;
    const runtimeResetsMs =
      typeof runtimeState?.resetsAtMs === 'number'
        ? runtimeState.resetsAtMs
        : typeof runtimeState?.resetsIso === 'string'
          ? Date.parse(runtimeState.resetsIso)
          : NaN;
    const runtimeStillExhausted = Boolean(
      runtimeState?.exhausted &&
        (!Number.isFinite(runtimeResetsMs) || runtimeResetsMs > nowMs)
    );

    if (runtimeStillExhausted) {
      minPct = 0;
      maxPct = 0;
      if (healthySlugs.length > 0) {
        for (const s of healthySlugs) {
          if (!exhaustedSlugs.includes(s)) exhaustedSlugs.push(s);
        }
        healthySlugs.length = 0;
      }
      if (runtimeState?.resetsIso) {
        latestResetIso = runtimeState.resetsIso;
      }
    }

    const hasCatalogProvider = runtimeIdSet
      ? [...runtimeIdSet].some((slug) => extractModelProvider(slug) === provider)
      : modelCount > 0 ||
        Object.keys(reg.swarmDisplayNames || {}).some((slug) => extractModelProvider(slug) === provider);
    const rosterHasProvider =
      Array.isArray(reg.availableRoster) && reg.availableRoster.length > 0
        ? reg.availableRoster.some((slug) => extractModelProvider(slug) === provider) || hasCatalogProvider
        : true;

    const allQuotedExhausted =
      maxPct !== null ? maxPct <= criticalThresholdPct : false;
    const partiallyExhausted =
      !runtimeStillExhausted &&
      !allQuotedExhausted &&
      minPct !== null &&
      minPct <= criticalThresholdPct;
    const effectivePoolPct =
      runtimeStillExhausted || allQuotedExhausted ? 0 : (partiallyExhausted ? maxPct : minPct);

    let state = 'OK';
    if (enabled && (runtimeStillExhausted || allQuotedExhausted)) {
      state = 'EXHAUSTED';
    } else if (
      enabled &&
      effectivePoolPct !== null &&
      effectivePoolPct > criticalThresholdPct &&
      effectivePoolPct <= warningThresholdPct
    ) {
      state = 'LOW_WARNING';
    }

    return {
      provider,
      state,
      exhausted: state === 'EXHAUSTED',
      partiallyExhausted,
      lowWarning: state === 'LOW_WARNING',
      remainingPct: effectivePoolPct,
      minModelRemainingPct: minPct,
      maxModelRemainingPct: maxPct,
      exhaustedSlugs,
      healthySlugs,
      resetsIso: latestResetIso,
      modelCount,
      availableInRoster: rosterHasProvider,
      exhaustedReason: runtimeStillExhausted ? runtimeState?.reason || 'runtime_quota_error' : null
    };
  };

  return {
    enabled,
    warningThresholdPct,
    criticalThresholdPct,
    gemini: buildPoolSummary('gemini'),
    claude: buildPoolSummary('claude')
  };
}

/**
 * Marks a provider pool ('gemini' or 'claude') as exhausted due to a runtime token/quota error,
 * automatically binding expiration to its known `quota_resets` window (or 1h default TTL).
 *
 * @param {object} registry
 * @param {string} providerOrModel
 * @param {{ reason?: string, nowMs?: number, ttlMs?: number, resetsIso?: string }} [options]
 */
export function recordProviderQuotaExhaustion(registry, providerOrModel, options = {}) {
  const cloned = registry ? JSON.parse(JSON.stringify(registry)) : createDefaultCapabilityRegistry();
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : 3600_000;
  const raw = sanitizeModelSelectionName(providerOrModel).toLowerCase();
  const provider =
    raw === 'gemini' || raw === 'claude' ? raw : extractModelProvider(providerOrModel);
  if (provider !== 'gemini' && provider !== 'claude') return cloned;

  const validCustomResetMs =
    typeof options.resetsIso === 'string' && Number.isFinite(Date.parse(options.resetsIso))
      ? Date.parse(options.resetsIso)
      : NaN;
  let resetsIso = Number.isFinite(validCustomResetMs) ? options.resetsIso : null;
  const exactModelSlug = resolveRuntimeModelSlug(providerOrModel, cloned);
  if (!resetsIso && cloned.liveQuotas) {
    if (exactModelSlug && cloned.liveQuotas[exactModelSlug]) {
      const exactTs = Date.parse(cloned.liveQuotas[exactModelSlug]?.quota_resets || '');
      if (Number.isFinite(exactTs) && exactTs > nowMs) {
        resetsIso = cloned.liveQuotas[exactModelSlug].quota_resets;
      }
    }
    if (!resetsIso) {
      let bestExhaustedIso = null;
      let fallbackIso = null;
      for (const [slug, qInfo] of Object.entries(cloned.liveQuotas)) {
        if (extractModelProvider(slug) === provider && typeof qInfo?.quota_resets === 'string') {
          const ts = Date.parse(qInfo.quota_resets);
          if (Number.isFinite(ts) && ts > nowMs) {
            if (!fallbackIso) fallbackIso = qInfo.quota_resets;
            const pct = parseQuotaRemainingPct(qInfo.quota_remaining);
            if (pct !== null && pct <= 0 && !bestExhaustedIso) {
              bestExhaustedIso = qInfo.quota_resets;
            }
          }
        }
      }
      resetsIso = bestExhaustedIso || fallbackIso;
    }
  }
  const resetsAtMs = resetsIso && Number.isFinite(Date.parse(resetsIso))
    ? Date.parse(resetsIso)
    : nowMs + ttlMs;
  if (!resetsIso) {
    resetsIso = new Date(resetsAtMs).toISOString();
  }

  if (!cloned.providerQuotaState || typeof cloned.providerQuotaState !== 'object') {
    cloned.providerQuotaState = {};
  }
  cloned.providerQuotaState[provider] = {
    exhausted: true,
    exhaustedAtMs: nowMs,
    resetsAtMs,
    resetsIso,
    reason: options.reason || 'runtime_quota_exhausted'
  };
  cloned.updatedAtMs = nowMs;
  return cloned;
}

/**
 * Clears runtime quota exhaustion flags for one or both provider pools.
 *
 * @param {object} registry
 * @param {'gemini' | 'claude' | 'all'} [provider]
 */
export function clearProviderQuotaExhaustion(registry, provider = 'all') {
  const cloned = registry ? JSON.parse(JSON.stringify(registry)) : createDefaultCapabilityRegistry();
  const criticalPct =
    typeof cloned.lutConfig?.quotaFallbackPolicy?.criticalThresholdPct === 'number'
      ? cloned.lutConfig.quotaFallbackPolicy.criticalThresholdPct
      : 0;
  if (!cloned.providerQuotaState || typeof cloned.providerQuotaState !== 'object') {
    cloned.providerQuotaState = {};
  } else if (provider === 'all') {
    cloned.providerQuotaState = {};
  } else {
    delete cloned.providerQuotaState[provider];
  }

  // Also clear synced 0% entries in liveQuotas for the target provider so manual CLI clear immediately unblocks routing
  if (cloned.liveQuotas && typeof cloned.liveQuotas === 'object') {
    for (const [slug, qInfo] of Object.entries(cloned.liveQuotas)) {
      const slugProv = extractModelProvider(slug);
      if (provider !== 'all' && slugProv !== provider) continue;
      const pct = parseQuotaRemainingPct(qInfo?.quota_remaining);
      if (pct !== null && pct <= criticalPct) {
        delete cloned.liveQuotas[slug];
      }
    }
  }

  cloned.updatedAtMs = Date.now();
  return cloned;
}

const IS_ARCH_PLAN_OR_AUDIT_RX =
  /\b(?:fai\s+un\s+piano|audit\b|verifica\s+(?:approfondita|architetturale|completa|integrit[aà])|pro\s+e\s+contro|vantaggi\s+e\s+svantaggi|trade[- ]?off|come\s+conviene|strategi\w+\s+conviene|approcci\w+\s+miglior\w+|progett\w+|analizza\s+il\s+problema)\b/i;

const IS_MUTATIVE_REFACTOR_RX =
  /\b(?:rifattorizz\w+|refactor\w*|esegui\s+la\s+rifattorizzazione|implementa|migra\w*)\b/i;

/**
 * Resolves the optimal target model, reasoning mode, subagent execution tier, and 1-click/0-click switch action
 * for a prompt archetype (`R1..R6`) using the official-docs calibrated LUT (or dynamic registry fallback).
 *
 * @param {string} archetypeId
 * @param {object} [registry]
 * @param {string | null | undefined} [activeUiModel]
 */
export function resolveLutRoute(archetypeId, registry, activeUiModel, options = {}) {
  const reg = registry || createDefaultCapabilityRegistry();
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const arch = PROMPT_ARCHETYPES[archetypeId] || PROMPT_ARCHETYPES.R4_SINGLE_MODULE_DEV;
  const calibratedTarget = reg.lutCalibration?.archetypeTargets?.[arch.archetypeId] || null;
  let recommendedOrchestrator = DEFAULT_ORCHESTRATOR_BY_ARCHETYPE[arch.archetypeId] || null;
  if (recommendedOrchestrator) {
    const calibratedOrchCandidate =
      calibratedTarget?.primaryUiModel && isDynamicOrchestratorModel(calibratedTarget.primaryUiModel, reg)
        ? calibratedTarget.primaryUiModel
        : calibratedTarget?.alternativeUiModel && isDynamicOrchestratorModel(calibratedTarget.alternativeUiModel, reg)
          ? calibratedTarget.alternativeUiModel
          : null;
    if (calibratedOrchCandidate && calibratedOrchCandidate !== recommendedOrchestrator.model) {
      recommendedOrchestrator = {
        model: calibratedOrchCandidate,
        whenToSelectIt: /\bneon\b/i.test(calibratedOrchCandidate)
          ? 'Ideale per sviluppo e task agentici lunghi su singolo modulo: alterna Neon e Hydrogen automaticamente senza cambi manuali.'
          : /\bargon\b/i.test(calibratedOrchCandidate)
            ? 'Ideale per sviluppo e test su singolo modulo: alterna Argon e Hydrogen automaticamente senza cambi manuali.'
            : /\bcarbon\b/i.test(calibratedOrchCandidate)
              ? 'Ideale per refactoring multi-file e workflow end-to-end: alterna Carbon sui passaggi complessi e Hydrogen su quelli meccanici.'
              : recommendedOrchestrator.whenToSelectIt
      };
    }
  }

  let recommendedUiModel = calibratedTarget?.primaryUiModel || null;
  let alternativeUiModel =
    calibratedTarget?.alternativeUiModel || DEFAULT_ALT_UI_BY_ARCHETYPE[arch.archetypeId] || null;

  if (!recommendedUiModel) {
    if (arch.archetypeId === 'R5_MULTI_FILE_REFACTOR') {
      recommendedUiModel = 'Orchestrator (Carbon)';
    } else {
      const candidates = Object.entries(reg.models || {})
        .filter(([, m]) => m && m.tier === arch.tier && m.source === 'auto-discovered')
        .sort((a, b) => {
          const sampleDiff = (b[1].samples || 0) - (a[1].samples || 0);
          if (sampleDiff !== 0) return sampleDiff;
          const aGem = extractModelProvider(a[1].displayName || a[0]) === 'gemini' ? 1 : 0;
          const bGem = extractModelProvider(b[1].displayName || b[0]) === 'gemini' ? 1 : 0;
          return bGem - aGem;
        });
      recommendedUiModel =
        candidates.length > 0
          ? candidates[0][1].displayName || formatHumanModelLabel(candidates[0][0])
          : arch.tier === 'HIGH'
            ? 'Gemini 4 Carbon (High)'
            : arch.tier === 'MEDIUM'
              ? 'Gemini 4 Neon (Medium)'
              : 'Gemini 4 Hydrogen (Low)';
    }
  }

  const cleanActive = sanitizeModelSelectionName(activeUiModel);
  const hasExplicitActive = Boolean(cleanActive && !/^(?:auto|none|default)$/i.test(cleanActive));
  const activeProvider = hasExplicitActive ? extractModelProvider(cleanActive) : null;
  const primaryProvider = extractModelProvider(recommendedUiModel) === 'claude' ? 'claude' : 'gemini';

  const claudeFallbackDef = DEFAULT_CLAUDE_FALLBACK_BY_ARCHETYPE[arch.archetypeId] || DEFAULT_CLAUDE_FALLBACK_BY_ARCHETYPE.R4_SINGLE_MODULE_DEV;
  const geminiFallbackDef = DEFAULT_GEMINI_FALLBACK_BY_ARCHETYPE[arch.archetypeId] || DEFAULT_GEMINI_FALLBACK_BY_ARCHETYPE.R4_SINGLE_MODULE_DEV;

  const rawClaudeFallbackUiModel =
    calibratedTarget?.claudeFallbackUiModel || claudeFallbackDef.primaryUiModel;
  const rawClaudeFallbackAltUiModel =
    calibratedTarget?.claudeFallbackAlternativeUiModel || claudeFallbackDef.alternativeUiModel;
  const geminiFallbackUiModel =
    primaryProvider === 'gemini' ? recommendedUiModel : geminiFallbackDef.primaryUiModel;
  const geminiFallbackAltUiModel =
    primaryProvider === 'gemini'
      ? alternativeUiModel || geminiFallbackDef.alternativeUiModel
      : geminiFallbackDef.alternativeUiModel;

  const pools = evaluateProviderQuotaPools(reg, nowMs);
  const runtimeIdSetForResolve =
    Array.isArray(reg.allRuntimeModels) && reg.allRuntimeModels.length > 0
      ? new Set(reg.allRuntimeModels.map((s) => String(s).toLowerCase()))
      : null;

  // Strictly checks actual 0% quota exhaustion (never falsely flags newly released un-synced models as 0%)
  const isModelSlugExhausted = (label) => {
    if (!label) return false;
    const prov = extractModelProvider(label);
    if (prov !== 'gemini' && prov !== 'claude') return false;
    const pSummary = pools[prov];
    if (pSummary?.exhausted) return true;
    const slug = resolveRuntimeModelSlug(label, reg);
    return Boolean(slug && Array.isArray(pSummary?.exhaustedSlugs) && pSummary.exhaustedSlugs.includes(slug));
  };

  // Target selection filter: must not be quota-exhausted AND must exist in runtime catalog when catalog is synced
  const isCandidateSelectable = (label) => {
    if (!label || isModelSlugExhausted(label)) return false;
    if (!runtimeIdSetForResolve) return true;
    const slug = resolveRuntimeModelSlug(label, reg);
    return !slug || runtimeIdSetForResolve.has(slug);
  };

  const resolveModelEffectivePct = (label, fallbackPool) => {
    if (fallbackPool?.exhausted) return 0;
    const slug = label ? resolveRuntimeModelSlug(label, reg) : null;
    if (slug && (!runtimeIdSetForResolve || runtimeIdSetForResolve.has(slug))) {
      const qInfo = reg.liveQuotas?.[slug];
      const { effectivePct } = computeSlugEffectiveQuotaPct(qInfo, nowMs);
      if (effectivePct !== null) return effectivePct;
    }
    return fallbackPool?.remainingPct ?? null;
  };

  const pickHealthyInPool = (preferredLabels, poolSummary) => {
    for (const cand of preferredLabels) {
      if (cand && isCandidateSelectable(cand)) return cand;
    }
    const healthySlugs = Array.isArray(poolSummary?.healthySlugs) ? poolSummary.healthySlugs : [];
    if (healthySlugs.length === 0) return preferredLabels.find(Boolean) || null;
    const tierRanked = [...healthySlugs].sort((a, b) => {
      const aLabel = reg.swarmDisplayNames?.[a] || formatHumanModelLabel(a);
      const bLabel = reg.swarmDisplayNames?.[b] || formatHumanModelLabel(b);
      const aMatch = inferModelCapability(aLabel).tier === arch.tier ? 1 : 0;
      const bMatch = inferModelCapability(bLabel).tier === arch.tier ? 1 : 0;
      return bMatch - aMatch;
    });
    const bestSlug = tierRanked[0];
    return reg.swarmDisplayNames?.[bestSlug] || formatHumanModelLabel(bestSlug);
  };

  const claudeFallbackUiModel = !pools.claude.exhausted
    ? pickHealthyInPool([rawClaudeFallbackUiModel, rawClaudeFallbackAltUiModel], pools.claude)
    : rawClaudeFallbackUiModel;
  const claudeFallbackAltUiModel = !pools.claude.exhausted
    ? [rawClaudeFallbackUiModel, rawClaudeFallbackAltUiModel].find(
        (c) => c && c !== claudeFallbackUiModel && isCandidateSelectable(c)
      ) || null
    : rawClaudeFallbackAltUiModel;

  const referenceProvider = activeProvider === 'claude' || activeProvider === 'gemini'
    ? activeProvider
    : primaryProvider;
  const oppositeProvider = referenceProvider === 'gemini' ? 'claude' : 'gemini';
  const refPool = pools[referenceProvider];
  const oppPool = pools[oppositeProvider];

  const rawCrossCandidates =
    referenceProvider === 'gemini'
      ? [claudeFallbackUiModel, claudeFallbackAltUiModel]
      : [geminiFallbackUiModel, geminiFallbackAltUiModel];
  const crossFallbackUiModel = pickHealthyInPool(rawCrossCandidates, oppPool);
  const crossFallbackAltUiModel =
    rawCrossCandidates.find((c) => c && c !== crossFallbackUiModel && !isModelSlugExhausted(c)) || null;
  const crossFallbackSlug = resolveRuntimeModelSlug(crossFallbackUiModel, reg);

  const activeEffectivePct = hasExplicitActive
    ? resolveModelEffectivePct(cleanActive, refPool)
    : (refPool?.remainingPct ?? null);

  let quotaFallback = {
    active: false,
    state: 'OK',
    sourceProvider: referenceProvider,
    sourceLabel: referenceProvider === 'claude' ? 'Pool Claude' : 'Pool Gemini/Orchestrator',
    targetProvider: oppositeProvider,
    sourceRemainingPct: activeEffectivePct,
    targetRemainingPct: oppPool?.remainingPct ?? null,
    sourceResetsIso: refPool?.resetsIso ?? null,
    fallbackUiModel: crossFallbackUiModel,
    fallbackAlternativeUiModel: crossFallbackAltUiModel,
    fallbackModelSlug: crossFallbackSlug
  };

  // 1. Cross-provider promotion when primary pool is EXHAUSTED and opposite pool is available.
  // 2. Provider-affinity preservation when the user explicitly selected a healthy Claude model (`activeProvider === 'claude'`),
  //    keeping `recommendedUiModel` aligned with `evaluateUiModelAlignment` within the Claude family.
  const primaryPool = pools[primaryProvider];
  const primaryOppProvider = primaryProvider === 'gemini' ? 'claude' : 'gemini';
  const primaryOppPool = pools[primaryOppProvider];
  if (primaryPool?.exhausted && !primaryOppPool?.exhausted && primaryOppPool?.availableInRoster) {
    const oppCandidates =
      primaryProvider === 'gemini'
        ? [claudeFallbackUiModel, claudeFallbackAltUiModel]
        : [geminiFallbackUiModel, geminiFallbackAltUiModel];
    recommendedUiModel = pickHealthyInPool(oppCandidates, primaryOppPool);
    alternativeUiModel =
      oppCandidates.find((c) => c && c !== recommendedUiModel && !isModelSlugExhausted(c)) || null;
  } else if (
    activeProvider === 'claude' &&
    !pools.claude.exhausted &&
    primaryProvider === 'gemini'
  ) {
    recommendedUiModel = claudeFallbackUiModel;
    alternativeUiModel = claudeFallbackAltUiModel;
  }

  // Intra-provider heterogeneous quota or missing-from-roster guard on target recommendation
  if (!isCandidateSelectable(recommendedUiModel)) {
    const recProv = extractModelProvider(recommendedUiModel);
    const samePoolHealthy = pickHealthyInPool(
      [alternativeUiModel],
      recProv === 'claude' || recProv === 'gemini' ? pools[recProv] : null
    );
    if (samePoolHealthy && isCandidateSelectable(samePoolHealthy)) {
      recommendedUiModel = samePoolHealthy;
      alternativeUiModel = null;
    } else if (
      !oppPool?.exhausted &&
      oppPool?.availableInRoster &&
      crossFallbackUiModel &&
      isCandidateSelectable(crossFallbackUiModel)
    ) {
      recommendedUiModel = crossFallbackUiModel;
      alternativeUiModel = crossFallbackAltUiModel;
    }
  }
  if (pools.gemini.exhausted || extractModelProvider(recommendedUiModel) === 'claude') {
    recommendedOrchestrator = null;
  }

  const activeSpecificSlugExhausted = hasExplicitActive ? isModelSlugExhausted(cleanActive) : false;
  const noOppositeFallbackAvailable = !oppPool?.availableInRoster || Boolean(oppPool?.exhausted);
  if (refPool?.exhausted && noOppositeFallbackAvailable) {
    quotaFallback = {
      ...quotaFallback,
      active: true,
      state: 'BOTH_EXHAUSTED',
      sourceRemainingPct: 0,
      targetResetsIso: oppPool?.availableInRoster ? (oppPool?.resetsIso ?? null) : null
    };
  } else if (refPool?.exhausted && !oppPool?.exhausted && oppPool?.availableInRoster) {
    const healthyTarget = !isModelSlugExhausted(recommendedUiModel)
      ? recommendedUiModel
      : crossFallbackUiModel;
    quotaFallback = {
      ...quotaFallback,
      active: true,
      state: 'EXHAUSTED',
      sourceRemainingPct: 0,
      fallbackUiModel: healthyTarget,
      fallbackAlternativeUiModel: alternativeUiModel,
      fallbackModelSlug: resolveRuntimeModelSlug(healthyTarget, reg)
    };
  } else if (activeSpecificSlugExhausted && !isModelSlugExhausted(recommendedUiModel)) {
    const healthyTargetProv = extractModelProvider(recommendedUiModel);
    const activeSlug = resolveRuntimeModelSlug(cleanActive, reg);
    const specificResetIso =
      (activeSlug && reg.liveQuotas?.[activeSlug]?.quota_resets) || refPool?.resetsIso || null;
    quotaFallback = {
      ...quotaFallback,
      active: true,
      state: 'EXHAUSTED',
      sourceLabel: formatHumanModelLabel(cleanActive),
      targetProvider: healthyTargetProv === 'claude' || healthyTargetProv === 'gemini' ? healthyTargetProv : oppositeProvider,
      sourceRemainingPct: 0,
      targetRemainingPct: resolveModelEffectivePct(recommendedUiModel, pools[healthyTargetProv]),
      sourceResetsIso: specificResetIso,
      fallbackUiModel: recommendedUiModel,
      fallbackAlternativeUiModel: alternativeUiModel,
      fallbackModelSlug: resolveRuntimeModelSlug(recommendedUiModel, reg)
    };
  } else if (
    pools.enabled &&
    activeEffectivePct !== null &&
    activeEffectivePct > pools.criticalThresholdPct &&
    activeEffectivePct <= pools.warningThresholdPct &&
    !oppPool?.exhausted &&
    oppPool?.availableInRoster &&
    crossFallbackUiModel &&
    !isModelSlugExhausted(crossFallbackUiModel) &&
    (oppPool.remainingPct === null || oppPool.remainingPct > activeEffectivePct)
  ) {
    quotaFallback = {
      ...quotaFallback,
      active: true,
      state: 'LOW_WARNING',
      sourceRemainingPct: activeEffectivePct
    };
  }

  const desiredSubagentTier = calibratedTarget?.subagentModel || arch.defaultSubagentModel;
  const tierForSafeResolve =
    desiredSubagentTier === 'pro' ? 'HIGH' : desiredSubagentTier === 'flash' ? 'MEDIUM' : 'LOW';
  const executionSubagentModel = resolveSafeSubagentModel(tierForSafeResolve, reg, {
    activeUiModel: cleanActive || recommendedUiModel,
    nowMs
  });
  const executionSubagentType = calibratedTarget?.subagentType || arch.defaultSubagentType;

  const buildLutResult = (switchAction, rationaleIt) => ({
    archetypeId: arch.archetypeId,
    archetypeLabelIt: arch.labelIt,
    targetTier: arch.tier,
    recommendedUiModel,
    recommendedModelSlug: resolveRuntimeModelSlug(recommendedUiModel, reg),
    alternativeUiModel,
    claudeFallbackUiModel,
    claudeFallbackSlug: resolveRuntimeModelSlug(claudeFallbackUiModel, reg),
    recommendedOrchestrator,
    executionSubagentModel,
    executionSubagentType,
    quotaFallback,
    switchAction,
    rationaleIt
  });

  if (!hasExplicitActive) {
    return buildLutResult('NONE', null);
  }

  // All available quota pools are exhausted (both 'gemini' and 'claude' exhausted, or single-provider environment exhausted)
  if (
    (activeProvider === 'gemini' || activeProvider === 'claude') &&
    pools[activeProvider]?.exhausted &&
    (!pools[oppositeProvider]?.availableInRoster || pools[oppositeProvider]?.exhausted)
  ) {
    const gemReset = pools.gemini.resetsIso || 'n/d';
    const claudeReset = pools.claude.availableInRoster ? (pools.claude.resetsIso || 'n/d') : 'non disponibile';
    return buildLutResult(
      'QUOTA_BOTH_EXHAUSTED',
      `Nessun bacino con quota disponibile (Gemini reset ${gemReset}, Claude ${claudeReset}).`
    );
  }

  // Immediate failover switch when the active UI model (or its entire provider pool) is EXHAUSTED
  if (
    (activeProvider === 'gemini' || activeProvider === 'claude') &&
    ((pools[activeProvider]?.exhausted &&
      !pools[oppositeProvider]?.exhausted &&
      pools[oppositeProvider]?.availableInRoster) ||
      (activeSpecificSlugExhausted && !isModelSlugExhausted(recommendedUiModel)))
  ) {
    const targetModelLabel = quotaFallback.fallbackUiModel || crossFallbackUiModel;
    const targetProvLabel = extractModelProvider(targetModelLabel) === 'claude' ? 'Claude' : 'Gemini';
    const provLabel = activeSpecificSlugExhausted && !pools[activeProvider]?.exhausted
      ? formatHumanModelLabel(cleanActive)
      : activeProvider === 'gemini'
        ? 'Gemini/Orchestrator'
        : 'Claude';
    const resetNote = quotaFallback.sourceResetsIso
      ? ` (reset ${quotaFallback.sourceResetsIso})`
      : '';
    return buildLutResult(
      'QUOTA_FALLBACK_SWITCH',
      `Quota ${provLabel} esaurita${resetNote}: attivo fallback su ${targetProvLabel} (${targetModelLabel}).`
    );
  }

  if (arch.archetypeId === 'R1_MECHANICAL_OPS') {
    return buildLutResult('NONE', null);
  }

  const mappedDisplay = reg.swarmDisplayNames?.[cleanActive.toLowerCase()] || formatHumanModelLabel(cleanActive);
  const baseFamily = extractModelBaseFamily(mappedDisplay);
  const familyProfile = reg.lutCalibration?.calibratedFamilies?.[baseFamily] || null;
  const roleClass = normalizeRoleClass(
    familyProfile?.roleClass ||
      (isDynamicOrchestratorModel(mappedDisplay || cleanActive, reg) ? 'DYNAMIC_ORCHESTRATOR' : null)
  );
  const explicitMode = extractExplicitReasoningMode(mappedDisplay || cleanActive);
  const activeTier = explicitMode
    ? explicitMode.tier
    : inferModelCapability(mappedDisplay || cleanActive).tier;
  const isXHigh = Boolean(explicitMode && /^xhigh$/i.test(explicitMode.modeLabel));

  // Official-docs invariant: Antigravity Orchestrator natively swaps between Carbon/Argon/Neon and Hydrogen
  if (roleClass === 'DYNAMIC_ORCHESTRATOR') {
    return buildLutResult('NONE', familyProfile?.officialSummaryIt || null);
  }

  const recFamilyProfile =
    reg.lutCalibration?.calibratedFamilies?.[extractModelBaseFamily(recommendedUiModel)] || null;

  const TIER_RANK = { LOW: 1, MEDIUM: 2, HIGH: 3 };
  const recExplicitMode = extractExplicitReasoningMode(recommendedUiModel);
  const recTier = recExplicitMode
    ? recExplicitMode.tier
    : inferModelCapability(recommendedUiModel).tier;
  const isSameAsActive = Boolean(
    normalizeCanonicalModelId(recommendedUiModel) &&
      normalizeCanonicalModelId(recommendedUiModel) === normalizeCanonicalModelId(cleanActive)
  );
  const hasHigherUiTarget = !isSameAsActive && (TIER_RANK[recTier] || 2) > (TIER_RANK[activeTier] || 2);
  const hasLowerUiTarget = !isSameAsActive && (TIER_RANK[recTier] || 2) < (TIER_RANK[activeTier] || 2);
  const hasDistinctSubagentTier = Boolean(
    executionSubagentModel && executionSubagentModel !== 'inherit'
  );

  // 1-Click Upgrade check (underprovisioned mode or lightweight fast model on complex multi-file/audit task)
  const isFastFamilyOnHigh =
    roleClass === 'FAST_EXECUTION' &&
    arch.tier === 'HIGH' &&
    !isXHigh;
  const isLowOnMutativeMedium =
    arch.archetypeId === 'R4_SINGLE_MODULE_DEV' && activeTier === 'LOW';
  const isLowOnHigh = arch.tier === 'HIGH' && activeTier === 'LOW';

  if (
    (isLowOnHigh || isLowOnMutativeMedium || isFastFamilyOnHigh) &&
    (hasHigherUiTarget || (isFastFamilyOnHigh && !isSameAsActive && recTier === 'HIGH') || hasDistinctSubagentTier)
  ) {
    return buildLutResult(
      'ASK_1CLICK_UPGRADE',
      recFamilyProfile?.officialSummaryIt || `Richiede capacità ${arch.tier} (${arch.labelIt}).`
    );
  }

  // 0-Click Downgrade hint check (heavy frontier High mode used on lightweight R2/R3 tasks)
  const isHeavyHighOnLight =
    activeTier === 'HIGH' &&
    (arch.archetypeId === 'R2_QUICK_LOOKUP_MICROEDIT' || arch.archetypeId === 'R3_CODE_INSPECTION') &&
    (roleClass === 'FRONTIER_HEAVYWEIGHT' || roleClass === 'EFFICIENT_CODING' || !roleClass);

  if (isHeavyHighOnLight && hasLowerUiTarget) {
    return buildLutResult('SUGGEST_0CLICK_DOWNGRADE', recFamilyProfile?.officialSummaryIt || null);
  }

  return buildLutResult('NONE', null);
}

/**
 * Detects multi-phase sessions alternating across complexity tiers on a static UI model
 * and suggests Orchestrator (Carbon) or Orchestrator (Argon) at most once per session.
 */
export function evaluateMixedSessionOrchestratorHint({
  tierHistory = [],
  mismatchCountInSession = 0,
  currentRoute,
  activeUiModel,
  registry,
  lutSnoozed = false,
  orchestratorSuggestedAtMs = null,
  nowMs = Date.now()
} = {}) {
  const cleanActive = sanitizeModelSelectionName(activeUiModel);
  const pools = evaluateProviderQuotaPools(registry, nowMs);
  if (
    lutSnoozed ||
    orchestratorSuggestedAtMs ||
    pools.gemini.exhausted ||
    !cleanActive ||
    /^(?:auto|none|default)$/i.test(cleanActive) ||
    isDynamicOrchestratorModel(cleanActive, registry)
  ) {
    return { shouldSuggest: false, orchestratorModel: null, reasonIt: null, messageIt: null };
  }

  if (
    !currentRoute ||
    currentRoute.archetypeId === 'R1_MECHANICAL_OPS' ||
    currentRoute.signals?.includes('manual_force_low') ||
    currentRoute.signals?.includes('manual_force_high')
  ) {
    return { shouldSuggest: false, orchestratorModel: null, reasonIt: null, messageIt: null };
  }

  const history = Array.isArray(tierHistory) ? tierHistory : [];
  if (history.length < 2) {
    return { shouldSuggest: false, orchestratorModel: null, reasonIt: null, messageIt: null };
  }

  const hasHigh = history.some((h) => h && h.tier === 'HIGH');
  const hasMedium = history.some((h) => h && h.tier === 'MEDIUM');
  const hasDevMedium = history.some((h) => h && h.archetypeId === 'R4_SINGLE_MODULE_DEV');
  const hasLow = history.some((h) => h && h.tier === 'LOW');

  const isMixedHigh = hasHigh && (hasLow || hasMedium);
  const isMixedMediumLow = hasDevMedium && hasLow;
  const isRepeatedFriction = mismatchCountInSession >= 2;

  if (!isMixedHigh && !isMixedMediumLow && !isRepeatedFriction) {
    return { shouldSuggest: false, orchestratorModel: null, reasonIt: null, messageIt: null };
  }

  if (hasHigh) {
    return {
      shouldSuggest: true,
      orchestratorModel: 'Orchestrator (Carbon)',
      reasonIt: 'sessione mista multi-fase con passaggi HIGH',
      messageIt:
        'Sessione mista multi-fase rilevata: selezionando **Orchestrator (Carbon)** nel menu modello eviti cambi manuali (smista in automatico tra Carbon sui passaggi complessi e Hydrogen su quelli rapidi).'
    };
  }

  const calibratedR4Alt =
    registry?.lutCalibration?.archetypeTargets?.R4_SINGLE_MODULE_DEV?.alternativeUiModel;
  const mediumOrchModel =
    calibratedR4Alt && isDynamicOrchestratorModel(calibratedR4Alt, registry)
      ? calibratedR4Alt
      : 'Orchestrator (Argon)';
  const mediumOrchLead = /\bneon\b/i.test(mediumOrchModel) ? 'Neon' : 'Argon';

  return {
    shouldSuggest: true,
    orchestratorModel: mediumOrchModel,
    reasonIt: 'sessione operativa mista LOW/MEDIUM',
    messageIt:
      `Sessione operativa mista (\`LOW\`/\`MEDIUM\`): selezionando **${mediumOrchModel}** nel menu modello ottieni sviluppo fluido su singolo modulo (${mediumOrchLead} + Hydrogen) e risposte rapide sui comandi senza cambiare modalità.`
  };
}

/**
 * Classifies a prompt in < 0.5ms into LOW (T1_INSTANT), MEDIUM (T2_BALANCED), or HIGH (T3_DEEP),
 * resolving its 6-way LUT archetype (`R1..R6`), target UI model, subagent model, and UI alignment.
 *
 * @param {unknown} rawPrompt
 * @param {{ registry?: object, activeUiModel?: string | null }} [options]
 */
export function classifyPromptRoute(rawPrompt, options = {}) {
  const safeRaw = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
  const clean = normalizeRouterPrompt(safeRaw);
  const reg = options.registry || createDefaultCapabilityRegistry();
  const wordCount = clean ? clean.split(/\s+/).length : 0;

  const resolveArchetype = (tier, signals) => {
    if (tier === 'LOW') {
      if (signals.includes('guard_ops') || signals.includes('empty_input')) {
        return 'R1_MECHANICAL_OPS';
      }
      return 'R2_QUICK_LOOKUP_MICROEDIT';
    }
    if (tier === 'MEDIUM') {
      if (
        signals.includes('readonly_structured_explain') ||
        signals.includes('readonly_override_medium') ||
        /^\/how-its-made\b/i.test(clean)
      ) {
        return 'R3_CODE_INSPECTION';
      }
      return 'R4_SINGLE_MODULE_DEV';
    }
    if (IS_MUTATIVE_REFACTOR_RX.test(clean) && !IS_ARCH_PLAN_OR_AUDIT_RX.test(clean)) {
      return 'R5_MULTI_FILE_REFACTOR';
    }
    if (signals.includes('multi_file_scope') && !IS_ARCH_PLAN_OR_AUDIT_RX.test(clean)) {
      return 'R5_MULTI_FILE_REFACTOR';
    }
    return 'R6_DEEP_ARCH_TRADEOFF';
  };

  const buildResult = (tier, score, reason, signals) => {
    const profile = COGNITIVE_PROFILES[tier] || COGNITIVE_PROFILES.MEDIUM;
    const archetypeId = resolveArchetype(tier, signals);
    const lutRoute = resolveLutRoute(archetypeId, reg, options.activeUiModel, {
      nowMs: options.nowMs
    });
    const subagentModel = lutRoute.executionSubagentModel;
    const alignment = evaluateUiModelAlignment(tier, options.activeUiModel, reg, {
      nowMs: options.nowMs
    });
    return {
      tier,
      archetypeId,
      profileId: profile.profileId,
      effort: profile.effort,
      subagentModel,
      maxToolTurns: profile.maxToolTurns,
      recommendedSubagents: profile.recommendedSubagents,
      score,
      reason,
      signals,
      alignment,
      lutRoute
    };
  };

  if (!clean) {
    return buildResult('LOW', 0, 'messaggio vuoto o solo comando di stato', ['empty_input']);
  }

  // 1. Explicit user overrides
  const isForcedHigh = FORCE_HIGH_PATTERNS.some((rx) => rx.test(safeRaw));
  const isForcedLow = FORCE_LOW_PATTERNS.some((rx) => rx.test(safeRaw));
  if (isForcedHigh && !isForcedLow) {
    return buildResult('HIGH', 99, 'forzatura esplicita HIGH/Pro richiesta dall\'utente', ['manual_force_high']);
  }
  if (isForcedLow) {
    return buildResult('LOW', -50, 'forzatura esplicita LOW/Fast richiesta dall\'utente', ['manual_force_low']);
  }

  // 2. Pure mechanical ops (Git, test runner, sync, memory commands, plan confirmation)
  if (OPS_GUARD_PATTERNS.some((rx) => rx.test(clean))) {
    return buildResult('LOW', -99, 'comando operativo meccanico o conferma esecuzione', ['guard_ops']);
  }

  // 3. Compute additive dialectical tension score (0..7) + multi-file boost
  let score = 0;
  const signals = [];
  if (TENSION_ARCH_RX.test(clean)) {
    score += 2;
    signals.push('arch_tension');
  }
  if (TENSION_UX_RX.test(clean)) {
    score += 2;
    signals.push('ux_tension');
  }
  if (TENSION_EDGE_RX.test(clean)) {
    score += 2;
    signals.push('edge_tension');
  }
  if (TENSION_OPEN_RX.test(clean)) {
    score += 1;
    signals.push('open_tradeoff');
  }
  const fileMentions = (clean.match(/@[\w./-]+|\b[\w-]+\.(?:mjs|js|ts|md|json|html|css)\b/g) || []).length;
  if (fileMentions >= 3 && score < 4) {
    score += 2;
    signals.push('multi_file_scope');
  }

  const hasHighIntent = HIGH_INTENT_OR_TRADEOFF_RX.test(clean);
  const isReadonlyStart = READONLY_START_PATTERNS.some((rx) => rx.test(clean));
  const isReadonlyOverride = READONLY_OVERRIDE_PATTERNS.some((rx) => rx.test(clean));
  const isMicroEdit = MICRO_EDIT_PATTERNS.some((rx) => rx.test(clean));

  // 4. Hard read-only override clause ("non agire è solo una domanda") -> MEDIUM if analytical, LOW if trivial
  if (isReadonlyOverride) {
    if (score >= 3 || wordCount >= 12) {
      return buildResult('MEDIUM', 2, 'domanda analitica con clausola esplicita di sola lettura', [
        ...signals,
        'readonly_override_medium'
      ]);
    }
    return buildResult('LOW', -60, 'domanda rapida di sola lettura', ['readonly_override_low']);
  }

  // 5. Rescue false negatives where G2a (readonly start) or G3 (micro edit keyword) appears in a complex architectural prompt
  if ((isReadonlyStart || isMicroEdit) && hasHighIntent && wordCount >= 12) {
    return buildResult(
      'HIGH',
      Math.max(4, score),
      'problema architetturale o multi-dominio complesso (falso negativo G2a/G3 evitato)',
      [...signals, 'rescued_high_complexity']
    );
  }

  // 6. Surgical single-target micro-edit (short prompt without architectural tension) -> LOW
  if (isMicroEdit && wordCount <= 14 && !hasHighIntent) {
    return buildResult('LOW', 1, 'micro-correzione chirurgica a scelta unica', ['guard_micro_edit']);
  }

  // 7. Read-only inspection without high architectural/trade-off intent: trivial lookup (LOW) vs structured explanation (MEDIUM)
  if (isReadonlyStart && !hasHighIntent) {
    if (CODE_EXPLAIN_OR_SINGLE_MOD_RX.test(clean) || wordCount >= 10) {
      return buildResult('MEDIUM', 2, 'spiegazione o ispezione strutturata del codice', [
        ...signals,
        'readonly_structured_explain'
      ]);
    }
    return buildResult('LOW', 0, 'lookup informativo rapido', ['readonly_quick_lookup']);
  }

  // 8. High complexity / Multi-domain tension -> HIGH
  if (score >= 4 || (score >= 2 && hasHighIntent)) {
    return buildResult(
      'HIGH',
      Math.max(4, score),
      'scelta architetturale, refactoring multi-file o trade-off multi-dominio',
      [...signals, 'high_tier']
    );
  }

  // 9. Medium scope (single-module implementation, bugfix, or unit test) -> MEDIUM
  if (score >= 2 || CODE_EXPLAIN_OR_SINGLE_MOD_RX.test(clean) || wordCount >= 9) {
    return buildResult('MEDIUM', Math.max(2, score), 'sviluppo, bugfix o test su singolo modulo', [
      ...signals,
      'medium_single_module'
    ]);
  }

  return buildResult('LOW', score, 'richiesta semplice diretta', signals.length ? signals : ['direct_low']);
}

/**
 * Scans a raw `transcript.jsonl` string to discover newly used models, effort modes,
 * and empirical telemetry (duration, output tokens, tool error rates), updating the capability registry.
 *
 * @param {string} rawJsonl
 * @param {object} [existingRegistry]
 * @returns {{
 *   registry: object,
 *   newlyDiscoveredModels: string[],
 *   newlyDiscoveredModes: string[],
 *   recalibratedModels: string[]
 * }}
 */
export function discoverCapabilitiesFromTranscript(rawJsonl, existingRegistry, options = {}) {
  const allowSwarmCatalogImport = options.allowSwarmCatalogImport !== false;
  const base = existingRegistry
    ? JSON.parse(JSON.stringify(existingRegistry))
    : createDefaultCapabilityRegistry();

  if (!base.models) base.models = {};
  if (!base.effortModes) base.effortModes = {};
  if (!base.subagentTiers) base.subagentTiers = createDefaultCapabilityRegistry().subagentTiers;

  const newlyDiscoveredModels = [];
  const newlyDiscoveredModes = [];
  const recalibratedModels = [];

  if (typeof rawJsonl !== 'string' || !rawJsonl.trim()) {
    return { registry: base, newlyDiscoveredModels, newlyDiscoveredModes, recalibratedModels };
  }

  const resolveModelIdentity = (rawModelStr) => {
    const sanitized = sanitizeModelSelectionName(rawModelStr);
    const rawLower = sanitized.toLowerCase();
    const mapped =
      (base.swarmDisplayNames && typeof base.swarmDisplayNames === 'object'
        ? base.swarmDisplayNames[rawLower]
        : null) || null;
    const isTieredRuntimeSlug = !mapped && /[-_]tiered(?:[-_]|$)/i.test(sanitized);
    const display = mapped
      ? sanitizeModelSelectionName(mapped)
      : isTieredRuntimeSlug
        ? formatHumanModelLabel(sanitized)
        : sanitized;
    return {
      key: display.toLowerCase(),
      displayName: display,
      slug: mapped ? rawLower : undefined
    };
  };

  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let activeModel = null;
  let lastUserTs = null;
  let turnOutputTokens = 0;
  let turnToolCalls = 0;
  let turnToolErrors = 0;

  const recordTurnMetrics = (endTs) => {
    if (!activeModel) return;
    const { key, displayName } = resolveModelIdentity(activeModel);
    const entry = base.models[key];
    if (!entry) return;

    const prevTier = entry.tier;
    const hasMeasuredDuration =
      Boolean(lastUserTs && endTs && endTs > lastUserTs && endTs - lastUserTs <= 300000);
    const durationMs = hasMeasuredDuration ? endTs - lastUserTs : 0;

    const n = (entry.samples || 0) + 1;
    entry.samples = n;
    if (hasMeasuredDuration) {
      entry.avgDurationMs = entry.avgDurationMs
        ? Math.round((entry.avgDurationMs * (n - 1) + durationMs) / n)
        : durationMs;
    }
    if (turnOutputTokens > 0) {
      entry.avgOutputTokens = entry.avgOutputTokens
        ? Math.round((entry.avgOutputTokens * (n - 1) + turnOutputTokens) / n)
        : turnOutputTokens;
    }
    const turnErrRate = turnToolCalls > 0 ? turnToolErrors / turnToolCalls : 0;
    entry.errorRate = Number((((entry.errorRate || 0) * (n - 1) + turnErrRate) / n).toFixed(3));

    const inferred = inferModelCapability(displayName, entry);
    entry.tier = inferred.tier;
    entry.effort = inferred.effort;
    entry.confidence = inferred.confidence;

    if (prevTier && prevTier !== entry.tier && n >= CALIBRATION_MIN_SAMPLES) {
      if (!recalibratedModels.includes(key)) {
        recalibratedModels.push(key);
      }
    }
  };

  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }

    const stepTs = step.created_at ? new Date(step.created_at).getTime() : null;
    const content = typeof step.content === 'string' ? step.content : '';
    const isUserStep =
      step.type === 'USER_INPUT' || step.type === 'CORTEX_STEP_TYPE_USER_INPUT';

    // 0. Probe embedded `swarm{action:"models"}` catalog JSON outputs in dedicated swarm tool response steps only
    //    (never from read_file/run_command fixtures, and never when stepTs is missing or predates rosterSyncedAtMs).
    const stepToolName = String(
      step.tool || step.tool_name || step.toolCall?.name || ''
    ).toLowerCase();
    const isExplicitNonSwarmTool = Boolean(stepToolName && stepToolName !== 'swarm');
    const hasExistingRosterSync =
      typeof base.rosterSyncedAtMs === 'number' && base.rosterSyncedAtMs > 0;
    const isFreshSwarmStep =
      stepToolName === 'swarm'
        ? !hasExistingRosterSync || (typeof stepTs === 'number' && stepTs >= base.rosterSyncedAtMs)
        : !isExplicitNonSwarmTool && !hasExistingRosterSync;
    if (
      allowSwarmCatalogImport &&
      isFreshSwarmStep &&
      !isUserStep &&
      step.type !== 'SYSTEM_MESSAGE' &&
      step.type !== 'PLANNER_RESPONSE' &&
      content.trimStart().startsWith('{"models":[') &&
      content.includes('"display_names":{')
    ) {
      const jsonIdx = content.indexOf('{"models":[');
      if (jsonIdx !== -1) {
        try {
          const catalogObj = JSON.parse(content.slice(jsonIdx).trim());
          const imported = importSwarmModelsCatalog(base, catalogObj);
          Object.assign(base, imported.registry);
        } catch {
          // Ignore partial or truncated tool previews
        }
      }
    }

    // 1. Probe <USER_SETTINGS_CHANGE> ONLY inside real USER_INPUT steps (never tool outputs/file reads/docs)
    if (isUserStep && content.includes('<USER_SETTINGS_CHANGE>')) {
      const settingsBlocks = content.matchAll(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/gi);
      for (const match of settingsBlocks) {
        const block = match[1] || '';

        const modelMatch = block.match(/Model Selection`?\s+from\s+.*?\s+to\s+`?([^\r\n`]+?)`?\.?(?:\r|\n|$)/i);
        if (modelMatch && modelMatch[1]) {
          const { key: modelKey, displayName, slug } = resolveModelIdentity(modelMatch[1]);
          if (modelKey && modelKey !== 'none') {
            activeModel = displayName;
            if (!base.models[modelKey]) {
              const inferred = inferModelCapability(displayName);
              base.models[modelKey] = {
                ...(slug ? { slug } : {}),
                displayName,
                tier: inferred.tier,
                effort: inferred.effort,
                confidence: inferred.confidence,
                source: 'auto-discovered',
                samples: 0,
                avgDurationMs: 0,
                avgOutputTokens: 0,
                errorRate: 0
              };
              newlyDiscoveredModels.push(displayName);
            }
          }
        }

        const modeMatch = block.match(
          /(?:Thinking|Effort|Reasoning|Mode)\s*(?:Level|Mode)?`?\s+from\s+.*?\s+to\s+`?([^\r\n`]+?)`?\.?(?:\r|\n|$)/i
        );
        if (modeMatch && modeMatch[1]) {
          const rawMode = sanitizeModelSelectionName(modeMatch[1]);
          const modeKey = rawMode.toLowerCase();
          if (modeKey && modeKey !== 'none' && !base.effortModes[modeKey]) {
            const inferredMode = inferModeCapability(rawMode);
            base.effortModes[modeKey] = {
              mappedTier: inferredMode.mappedTier,
              effort: inferredMode.effort,
              source: 'auto-discovered'
            };
            newlyDiscoveredModes.push(rawMode);
          }
        }
      }
    }

    if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT') {
      if (lastUserTs && activeModel) {
        recordTurnMetrics(stepTs);
      }
      lastUserTs = stepTs;
      turnOutputTokens = 0;
      turnToolCalls = 0;
      turnToolErrors = 0;
    }

    if (step.type === 'PLANNER_RESPONSE' || step.source === 'MODEL') {
      if (typeof step.model === 'string' && step.model.trim()) {
        const { key: mKey, displayName, slug } = resolveModelIdentity(step.model);
        if (mKey && !/^(?:auto|none|default)$/i.test(mKey)) {
          activeModel = displayName;
          if (!base.models[mKey]) {
            const inferred = inferModelCapability(displayName);
            base.models[mKey] = {
              ...(slug ? { slug } : {}),
              displayName,
              tier: inferred.tier,
              effort: inferred.effort,
              confidence: inferred.confidence,
              source: 'auto-discovered',
              samples: 0,
              avgDurationMs: 0,
              avgOutputTokens: 0,
              errorRate: 0
            };
            newlyDiscoveredModels.push(displayName);
          }
        }
      }
      if (typeof step.output_tokens === 'number') {
        turnOutputTokens += step.output_tokens;
      }
      if (Array.isArray(step.tool_calls)) {
        turnToolCalls += step.tool_calls.length;
      }
    }

    if (step.status === 'ERROR') {
      turnToolErrors += 1;
    }
  }

  if (lastUserTs && activeModel) {
    const lastLineTs = lines.length > 0 ? Date.now() : lastUserTs;
    recordTurnMetrics(lastLineTs);
  }

  base.updatedAtMs = Date.now();
  const sanitizedBase = cleanPollutedModelRegistry(base);
  return {
    registry: sanitizedBase,
    newlyDiscoveredModels,
    newlyDiscoveredModes,
    recalibratedModels
  };
}

/**
 * Cleans and merges model registry entries polluted by trailing `<USER_SETTINGS_CHANGE>` boilerplate,
 * recomputing tiers so explicit `(Low)` / `(Medium)` / `(High)` modes remain accurate.
 *
 * @param {object} registry
 * @returns {object}
 */
export function cleanPollutedModelRegistry(registry) {
  const cloned = registry ? JSON.parse(JSON.stringify(registry)) : createDefaultCapabilityRegistry();

  if (cloned.swarmDisplayNames && typeof cloned.swarmDisplayNames === 'object') {
    const cleanSwarm = {};
    for (const [slug, disp] of Object.entries(cloned.swarmDisplayNames)) {
      const cleanSlug = sanitizeModelSelectionName(slug).toLowerCase();
      if (cleanSlug) {
        cleanSwarm[cleanSlug] = sanitizeModelSelectionName(disp) || formatHumanModelLabel(cleanSlug);
      }
    }
    cloned.swarmDisplayNames = cleanSwarm;
  }

  if (!cloned.models || typeof cloned.models !== 'object') {
    cloned.models = {};
    return cloned;
  }

  const nextModels = {};
  for (const [rawKey, rawEntry] of Object.entries(cloned.models)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const rawCleanDisplay = sanitizeModelSelectionName(rawEntry.displayName || rawKey);
    const rawCleanKey = rawCleanDisplay.toLowerCase();
    if (!rawCleanKey || rawCleanKey === 'none') continue;

    const mappedDisplay = cloned.swarmDisplayNames?.[rawCleanKey] || null;
    const isTieredRuntimeSlug = !mappedDisplay && /[-_]tiered(?:[-_]|$)/i.test(rawCleanDisplay);
    const cleanDisplay = mappedDisplay
      ? sanitizeModelSelectionName(mappedDisplay)
      : isTieredRuntimeSlug
        ? formatHumanModelLabel(rawCleanDisplay)
        : rawCleanDisplay;
    const cleanKey = cleanDisplay.toLowerCase();
    if (!cleanKey || cleanKey === 'none') continue;

    const existing = nextModels[cleanKey];
    if (!existing) {
      const resolvedSlug = rawEntry.slug || (mappedDisplay ? rawCleanKey : undefined);
      const entry = {
        ...rawEntry,
        displayName: rawEntry.displayName || mappedDisplay ? cleanDisplay : undefined,
        slug: resolvedSlug
      };
      if (entry.displayName === undefined) delete entry.displayName;
      if (entry.slug === undefined) delete entry.slug;
      const inferred = inferModelCapability(cleanDisplay, entry);
      entry.tier = inferred.tier;
      entry.effort = inferred.effort;
      entry.confidence = inferred.confidence;
      nextModels[cleanKey] = entry;
    } else {
      const prevSamples = existing.samples || 0;
      const addSamples = rawEntry.samples || 0;
      const totalSamples = prevSamples + addSamples;
      if (totalSamples > 0) {
        existing.avgDurationMs = Math.round(
          ((existing.avgDurationMs || 0) * prevSamples + (rawEntry.avgDurationMs || 0) * addSamples) /
            totalSamples
        );
        existing.avgOutputTokens = Math.round(
          ((existing.avgOutputTokens || 0) * prevSamples + (rawEntry.avgOutputTokens || 0) * addSamples) /
            totalSamples
        );
        existing.errorRate = Number(
          (
            ((existing.errorRate || 0) * prevSamples + (rawEntry.errorRate || 0) * addSamples) /
            totalSamples
          ).toFixed(3)
        );
      }
      existing.samples = totalSamples;
      if (!existing.displayName && (rawEntry.displayName || mappedDisplay)) {
        existing.displayName = cleanDisplay;
      }
      if (existing.source === 'seed' && rawEntry.source && rawEntry.source !== 'seed') {
        existing.source = rawEntry.source;
      }
      if (!existing.slug && (rawEntry.slug || mappedDisplay)) {
        existing.slug = rawEntry.slug || rawCleanKey;
      }
      const inferred = inferModelCapability(cleanDisplay, existing);
      existing.tier = inferred.tier;
      existing.effort = inferred.effort;
      existing.confidence = inferred.confidence;
    }
  }

  cloned.models = nextModels;

  if (cloned.pendingRosterRefresh && Array.isArray(cloned.pendingRosterRefresh.notifiedConversationIds)) {
    cloned.pendingRosterRefresh.notifiedConversationIds = [
      ...new Set(
        cloned.pendingRosterRefresh.notifiedConversationIds.filter(
          (id) => typeof id === 'string' && id.trim()
        )
      )
    ];
  }

  if (cloned.pendingDocCalibration && Array.isArray(cloned.pendingDocCalibration.notifiedConversationIds)) {
    cloned.pendingDocCalibration.notifiedConversationIds = [
      ...new Set(
        cloned.pendingDocCalibration.notifiedConversationIds.filter(
          (id) => typeof id === 'string' && id.trim()
        )
      )
    ];
  }

  if (cloned.pendingDocCalibration && Array.isArray(cloned.pendingDocCalibration.uncalibratedFamilies)) {
    const rosterIsFresh = !cloned.pendingRosterRefresh?.required;
    const hasRoster =
      rosterIsFresh && Array.isArray(cloned.availableRoster) && cloned.availableRoster.length > 0;
    const rosterFamilies = hasRoster
      ? new Set(
          cloned.availableRoster
            .map((slug) =>
              extractModelBaseFamily(cloned.swarmDisplayNames?.[String(slug).toLowerCase()] || slug)
            )
            .filter(Boolean)
        )
      : null;
    const calibratedMap = cloned.lutCalibration?.calibratedFamilies || {};
    const cleanedFamilies = [
      ...new Set(
        cloned.pendingDocCalibration.uncalibratedFamilies
          .map((fam) => extractModelBaseFamily(fam))
          .filter((fam) => fam && !calibratedMap[fam] && (!rosterFamilies || rosterFamilies.has(fam)))
      )
    ];
    cloned.pendingDocCalibration.uncalibratedFamilies = cleanedFamilies;
    if (cleanedFamilies.length === 0) {
      cloned.pendingDocCalibration.required = false;
    }
  }

  return cloned;
}

const SUBAGENT_HEAD_RX =
  /Skill Attive \(|Agisci (?:esclusivamente )?come \*\*(?:Subagent|Blind Diff Critic)|Sei \*\*Subagent (?:Alpha|Beta|Gamma)|Subagent (?:Alpha|Beta|Gamma)\b|Dialectical Mediator & Conflict Resolver|You have been spawned as a subagent|<subagent_context>|Oracolo (?:di Test )?(?:Tecnico|di Dominio)|\[Message\] timestamp=[^\]]+sender=[0-9a-f-]{36}/i;

/**
 * Returns true when the given prompt payload or transcript file belongs to an autonomous subagent
 * rather than an interactive human conversation.
 *
 * @param {unknown} promptText
 * @param {string | null | undefined} [transcriptSource]
 * @returns {boolean}
 */
export function isSubagentPromptOrTranscript(promptText, transcriptSource) {
  if (typeof promptText === 'string' && promptText && SUBAGENT_HEAD_RX.test(promptText)) {
    return true;
  }
  if (!transcriptSource || typeof transcriptSource !== 'string' || !existsSync(transcriptSource)) {
    return false;
  }
  try {
    const head = readFileSync(transcriptSource, 'utf-8').slice(0, 12288);
    if (!head.includes('<USER_REQUEST>') && !head.includes('"source":"USER_EXPLICIT"')) {
      return true;
    }
    const firstUserIdx = head.indexOf('<USER_REQUEST>');
    const headSlice = firstUserIdx !== -1 ? head.slice(0, firstUserIdx + 1500) : head.slice(0, 2500);
    return SUBAGENT_HEAD_RX.test(headSlice);
  } catch {
    return false;
  }
}

/**
 * Counts explicit human `USER_INPUT` turns in a transcript file, returning `null` if unavailable.
 *
 * @param {string | null | undefined} transcriptSource
 * @returns {number | null}
 */
export function countExplicitUserTurnsInTranscript(transcriptSource) {
  if (!transcriptSource || typeof transcriptSource !== 'string' || !existsSync(transcriptSource)) {
    return null;
  }
  try {
    const raw = readFileSync(transcriptSource, 'utf-8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let count = 0;
    for (const line of lines) {
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      const isUser = step.type === 'USER_INPUT' || step.type === 'CORTEX_STEP_TYPE_USER_INPUT';
      if (
        isUser &&
        (step.source === 'USER_EXPLICIT' ||
          (typeof step.content === 'string' && step.content.includes('<USER_REQUEST>')))
      ) {
        count += 1;
      }
    }
    return count;
  } catch {
    return null;
  }
}

/**
 * Extracts only the slice of `rawJsonl` starting from the most recent explicit human `USER_INPUT` step
 * so `Stop` hooks record metrics in O(1) without recounting earlier turns.
 *
 * @param {string} rawJsonl
 * @returns {string}
 */
export function sliceLatestExplicitUserTurnJsonl(rawJsonl) {
  if (typeof rawJsonl !== 'string' || !rawJsonl.trim()) return '';
  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let lastIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const isUser = step.type === 'USER_INPUT' || step.type === 'CORTEX_STEP_TYPE_USER_INPUT';
    if (
      isUser &&
      (step.source === 'USER_EXPLICIT' ||
        (typeof step.content === 'string' && step.content.includes('<USER_REQUEST>')))
    ) {
      lastIdx = i;
      break;
    }
  }
  return lastIdx >= 0 ? lines.slice(lastIdx).join('\n') : rawJsonl;
}

/**
 * Resolves the latest active UI model and reasoning mode from a `transcript.jsonl` path or raw JSONL string.
 * Scans from the end of the transcript so the most recent `<USER_SETTINGS_CHANGE>` or `PLANNER_RESPONSE` wins.
 *
 * @param {string | null | undefined} transcriptSource
 * @returns {string | null}
 */
export function resolveActiveUiModelFromTranscript(transcriptSource) {
  if (!transcriptSource || typeof transcriptSource !== 'string' || !transcriptSource.trim()) {
    return null;
  }

  let rawJsonl = '';
  if (transcriptSource.includes('{') || transcriptSource.includes('\n')) {
    rawJsonl = transcriptSource;
  } else {
    try {
      if (!existsSync(transcriptSource)) return null;
      rawJsonl = readFileSync(transcriptSource, 'utf-8');
    } catch {
      return null;
    }
  }

  let latestStepModel = null;
  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }

    const content = typeof step.content === 'string' ? step.content : '';
    const isUserStep =
      step.type === 'USER_INPUT' || step.type === 'CORTEX_STEP_TYPE_USER_INPUT';
    if (isUserStep && content.includes('<USER_SETTINGS_CHANGE>')) {
      const matches = [...content.matchAll(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/gi)];
      for (let m = matches.length - 1; m >= 0; m -= 1) {
        const block = matches[m][1] || '';
        const modelMatch = block.match(/Model Selection`?\s+from\s+.*?\s+to\s+`?([^\r\n`]+?)`?\.?(?:\r|\n|$)/i);
        if (modelMatch && modelMatch[1]) {
          const cleaned = sanitizeModelSelectionName(modelMatch[1]);
          if (cleaned && cleaned.toLowerCase() !== 'none') {
            if (
              latestStepModel &&
              !(isDynamicOrchestratorModel(cleaned) && extractModelProvider(latestStepModel) === 'gemini')
            ) {
              return latestStepModel;
            }
            return cleaned;
          }
        }
      }
    }

    if (
      !latestStepModel &&
      (step.type === 'PLANNER_RESPONSE' || step.source === 'MODEL') &&
      typeof step.model === 'string'
    ) {
      const cleaned = sanitizeModelSelectionName(step.model);
      if (cleaned && !/^(?:auto|none)$/i.test(cleaned)) {
        latestStepModel = cleaned;
      }
    }
  }

  return latestStepModel;
}

/**
 * Inspects only the most recent `USER_INPUT` step in a transcript to check whether the user
 * explicitly changed `Model Selection` right before submitting the current prompt.
 *
 * @param {string | null | undefined} transcriptSource
 * @returns {{ fromModel: string | null, toModel: string } | null}
 */
export function extractLatestTurnSettingsChange(transcriptSource) {
  if (!transcriptSource || typeof transcriptSource !== 'string' || !transcriptSource.trim()) {
    return null;
  }

  let rawJsonl = '';
  if (transcriptSource.includes('{') || transcriptSource.includes('\n')) {
    rawJsonl = transcriptSource;
  } else {
    try {
      if (!existsSync(transcriptSource)) return null;
      rawJsonl = readFileSync(transcriptSource, 'utf-8');
    } catch {
      return null;
    }
  }

  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }

    if (step.type === 'USER_INPUT') {
      const content = typeof step.content === 'string' ? step.content : '';
      if (!content.includes('<USER_SETTINGS_CHANGE>')) return null;

      const matches = [...content.matchAll(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/gi)];
      for (let m = matches.length - 1; m >= 0; m -= 1) {
        const block = matches[m][1] || '';
        const modelMatch = block.match(
          /Model Selection`?\s+from\s+`?([^\r\n`]+?)`?\s+to\s+`?([^\r\n`]+?)`?\.?(?:\r|\n|$)/i
        );
        if (modelMatch && modelMatch[2]) {
          const rawFrom = sanitizeModelSelectionName(modelMatch[1]);
          const rawTo = sanitizeModelSelectionName(modelMatch[2]);
          if (rawTo && !/^(?:none|auto)$/i.test(rawTo)) {
            return {
              fromModel: rawFrom && !/^(?:none|default|auto)$/i.test(rawFrom) ? rawFrom : null,
              toModel: rawTo
            };
          }
        }
      }
      return null;
    }
  }

  return null;
}

/**
 * Imports the live runtime model list returned by `swarm{action:"models"}` into the capability registry,
 * filtering by `providerFilter` ('all' by default) and flagging newly introduced families
 * for one-time official-documentation LUT calibration.
 *
 * @param {object} registry
 * @param {{ models?: string[], display_names?: Record<string, string>, quotas?: Record<string, object> }} swarmPayload
 * @param {{ providerFilter?: 'all' | 'gemini-ui' | 'claude-ui' }} [options]
 */
export function importSwarmModelsCatalog(registry, swarmPayload = {}, options = {}) {
  const cloned = registry ? JSON.parse(JSON.stringify(registry)) : createDefaultCapabilityRegistry();
  if (!cloned.lutConfig) {
    cloned.lutConfig = createDefaultCapabilityRegistry().lutConfig;
  }
  if (!cloned.lutConfig.quotaFallbackPolicy) {
    cloned.lutConfig.quotaFallbackPolicy = createDefaultCapabilityRegistry().lutConfig.quotaFallbackPolicy;
  }
  const validOptionFilter = normalizeProviderFilter(options.providerFilter);
  if (validOptionFilter) {
    cloned.lutConfig.providerFilter = validOptionFilter;
  } else {
    cloned.lutConfig.providerFilter = normalizeProviderFilter(cloned.lutConfig.providerFilter) || 'all';
  }
  const providerFilter = cloned.lutConfig.providerFilter;

  const rawIds = Array.isArray(swarmPayload.models) ? swarmPayload.models : [];
  const displayNames =
    swarmPayload.display_names && typeof swarmPayload.display_names === 'object'
      ? swarmPayload.display_names
      : {};
  const quotas =
    swarmPayload.quotas && typeof swarmPayload.quotas === 'object' ? swarmPayload.quotas : {};

  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const criticalPct =
    typeof cloned.lutConfig?.quotaFallbackPolicy?.criticalThresholdPct === 'number'
      ? cloned.lutConfig.quotaFallbackPolicy.criticalThresholdPct
      : 0;

  const filteredIds = rawIds
    .filter((id) => typeof id === 'string' && id.trim().length > 0)
    .filter((id) => {
      if (providerFilter === 'all') return true;
      const disp = displayNames[id] || '';
      if (providerFilter === 'claude-ui') {
        return /^claude-/i.test(id) || /^claude\b/i.test(disp);
      }
      return /^(?:gemini-|orchestrator)/i.test(id) || /^(?:gemini\b|orchestrator\b)/i.test(disp);
    })
    .sort();

  // Always update liveQuotas and display names across all providers so cross-provider fallback
  // knows Claude's remaining quota even if providerFilter === 'gemini-ui'.
  if (!cloned.swarmDisplayNames) cloned.swarmDisplayNames = {};
  if (!cloned.liveQuotas) cloned.liveQuotas = {};
  if (!cloned.providerQuotaState) cloned.providerQuotaState = {};

  const normalizedRawSet = new Set(
    rawIds
      .filter((id) => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim().toLowerCase())
  );

  // Prune retired model slugs from liveQuotas & swarmDisplayNames only when a valid full catalog sync runs
  if (filteredIds.length > 0 && normalizedRawSet.size > 0) {
    cloned.allRuntimeModels = [...normalizedRawSet].sort();
    cloned.rosterSyncedAtMs = nowMs;
    for (const oldKey of Object.keys(cloned.liveQuotas)) {
      if (!normalizedRawSet.has(oldKey.toLowerCase())) {
        delete cloned.liveQuotas[oldKey];
      }
    }
    for (const oldKey of Object.keys(cloned.swarmDisplayNames)) {
      if (!normalizedRawSet.has(oldKey.toLowerCase())) {
        delete cloned.swarmDisplayNames[oldKey];
      }
    }
  }

  const provHasPositive = new Set();
  const provHasExhausted = new Set();
  for (const rawId of rawIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const cleanKey = rawId.trim().toLowerCase();
    const label = sanitizeModelSelectionName(displayNames[rawId] || formatHumanModelLabel(rawId));
    if (label) cloned.swarmDisplayNames[cleanKey] = label;
    if (quotas[rawId]) {
      cloned.liveQuotas[cleanKey] = {
        ...quotas[rawId],
        observedAtMs: typeof quotas[rawId].observedAtMs === 'number' ? quotas[rawId].observedAtMs : nowMs
      };
      const pct = parseQuotaRemainingPct(quotas[rawId].quota_remaining);
      const prov = extractModelProvider(rawId);
      if (pct !== null && (prov === 'gemini' || prov === 'claude')) {
        if (pct <= criticalPct) {
          provHasExhausted.add(prov);
        } else {
          provHasPositive.add(prov);
        }
      }
    }
  }
  // Whenever a fresh swarm{action:"models"} snapshot reports at least one model with quota > 0% for a provider,
  // clear any coarse pool-wide runtime lock so liveQuotas per-slug truth (exhaustedSlugs vs healthySlugs) governs.
  for (const prov of provHasPositive) {
    delete cloned.providerQuotaState[prov];
  }

  if (filteredIds.length === 0) {
    return {
      registry: cloned,
      rosterChanged: false,
      uncalibratedFamilies: Array.isArray(cloned.pendingDocCalibration?.uncalibratedFamilies)
        ? cloned.pendingDocCalibration.uncalibratedFamilies
        : []
    };
  }

  const prevSorted = Array.isArray(cloned.availableRoster)
    ? [...cloned.availableRoster].sort()
    : [];
  const rosterChanged = filteredIds.join('|') !== prevSorted.join('|');

  cloned.availableRoster = filteredIds;
  if (!cloned.swarmDisplayNames) cloned.swarmDisplayNames = {};
  if (!cloned.liveQuotas) cloned.liveQuotas = {};
  if (!cloned.models) cloned.models = {};

  const discoveredFamilies = new Set();
  for (const slug of filteredIds) {
    const label = sanitizeModelSelectionName(displayNames[slug] || formatHumanModelLabel(slug));
    cloned.swarmDisplayNames[slug.toLowerCase()] = label;
    const baseFam = extractModelBaseFamily(label);
    if (baseFam) discoveredFamilies.add(baseFam);

    const modelKey = label.toLowerCase();
    if (!cloned.models[modelKey]) {
      const inferred = inferModelCapability(label);
      cloned.models[modelKey] = {
        slug,
        displayName: label,
        tier: inferred.tier,
        effort: inferred.effort,
        confidence: inferred.confidence,
        source: 'auto-discovered',
        samples: 0,
        avgDurationMs: 0,
        avgOutputTokens: 0,
        errorRate: 0
      };
    } else {
      cloned.models[modelKey].slug = slug;
      cloned.models[modelKey].displayName = label;
    }
  }

  if (filteredIds.length > 0) {
    cloned.pendingRosterRefresh = {
      required: false,
      detectedAtMs: null,
      notifiedAtMs: null,
      notifiedConversationIds: []
    };
  }

  const calibratedMap = cloned.lutCalibration?.calibratedFamilies || {};
  const uncalibratedFamilies = [...discoveredFamilies].filter((fam) => !calibratedMap[fam]);

  if (uncalibratedFamilies.length > 0) {
    cloned.pendingDocCalibration = {
      required: true,
      uncalibratedFamilies,
      detectedAtMs: Date.now(),
      notifiedAtMs: null,
      notifiedConversationIds: []
    };
  } else if (cloned.pendingDocCalibration) {
    cloned.pendingDocCalibration.required = false;
    cloned.pendingDocCalibration.uncalibratedFamilies = [];
    cloned.pendingDocCalibration.detectedAtMs = null;
    cloned.pendingDocCalibration.notifiedAtMs = null;
    cloned.pendingDocCalibration.notifiedConversationIds = [];
  }

  cloned.updatedAtMs = Date.now();
  return {
    registry: cloned,
    rosterChanged,
    uncalibratedFamilies
  };
}

/**
 * Applies a one-time official-documentation calibration payload to `registry.lutCalibration`,
 * clearing `pendingDocCalibration` once all active roster families are covered.
 *
 * @param {object} registry
 * @param {{
 *   sourceDocs?: string[],
 *   calibratedFamilies?: Record<string, { roleClass: string, officialSummaryIt: string }>,
 *   archetypeTargets?: Record<string, { primaryUiModel: string, alternativeUiModel?: string, subagentModel: string, subagentType: string }>
 * }} calibrationPayload
 */
export function applyOfficialDocsCalibration(registry, calibrationPayload = {}) {
  const cloned = registry ? JSON.parse(JSON.stringify(registry)) : createDefaultCapabilityRegistry();
  if (!cloned.lutCalibration) {
    cloned.lutCalibration = {
      calibratedAtMs: null,
      sourceDocs: [],
      calibratedFamilies: {},
      archetypeTargets: {}
    };
  }

  if (Array.isArray(calibrationPayload.sourceDocs)) {
    cloned.lutCalibration.sourceDocs = calibrationPayload.sourceDocs;
  }
  if (calibrationPayload.calibratedFamilies && typeof calibrationPayload.calibratedFamilies === 'object') {
    cloned.lutCalibration.calibratedFamilies = {
      ...(cloned.lutCalibration.calibratedFamilies || {}),
      ...calibrationPayload.calibratedFamilies
    };
  }
  if (calibrationPayload.archetypeTargets && typeof calibrationPayload.archetypeTargets === 'object') {
    cloned.lutCalibration.archetypeTargets = {
      ...(cloned.lutCalibration.archetypeTargets || {}),
      ...calibrationPayload.archetypeTargets
    };
  }
  cloned.lutCalibration.calibratedAtMs = Date.now();

  const activeFamilies = new Set(
    (cloned.availableRoster || []).map((slug) =>
      extractModelBaseFamily(cloned.swarmDisplayNames?.[slug.toLowerCase()] || slug)
    )
  );
  const remainingUncalibrated = [...activeFamilies].filter(
    (fam) => fam && !cloned.lutCalibration.calibratedFamilies[fam]
  );

  cloned.pendingDocCalibration = {
    required: remainingUncalibrated.length > 0,
    uncalibratedFamilies: remainingUncalibrated,
    detectedAtMs: remainingUncalibrated.length > 0 ? Date.now() : null,
    notifiedAtMs: null,
    notifiedConversationIds: []
  };
  const hasRoster = Array.isArray(cloned.availableRoster) && cloned.availableRoster.length > 0;
  if (hasRoster || !cloned.pendingRosterRefresh?.required) {
    cloned.pendingRosterRefresh = {
      required: false,
      detectedAtMs: null,
      notifiedAtMs: null,
      notifiedConversationIds: []
    };
  }
  cloned.updatedAtMs = Date.now();
  return cloned;
}

const PRE_TOOL_QUICK_LOOKUP_RX =
  /^(?:trova|cerca|elenca|dove\s+si\s+trova|find\b|locate\b|list\b|where\s+is\b)/i;

const FAST_READONLY_AUDIT_ROLE_RX =
  /\b(?:blind\s+(?:diff\s+critic|ux\s+auditor|skill\s+auditor|tone\s*&\s*integrity\s+auditor)|post-edit\s+first-principles\s+auditor)\b/i;

/**
 * Detects whether the active session runs inside a dynamic Orchestrator (`Orchestrator` UI selection
 * or Antigravity's native two-phase `Plan -> Execute` protocol via `exit_plan_mode`/`enter_plan_mode` tool calls).
 *
 * @param {{ activeUiModel?: string | null, transcriptSource?: string | null, registry?: object }} [input]
 * @returns {{ isOrchestrator: boolean, reason: 'explicit_orchestrator_model' | 'plan_execute_protocol' | null }}
 */
export function detectOrchestratorContext({ activeUiModel = null, transcriptSource = null, registry = null } = {}) {
  const reg = registry || createDefaultCapabilityRegistry();
  if (isDynamicOrchestratorModel(activeUiModel, reg)) {
    return { isOrchestrator: true, reason: 'explicit_orchestrator_model' };
  }
  if (activeUiModel && extractModelProvider(activeUiModel) === 'claude') {
    return { isOrchestrator: false, reason: null };
  }

  if (!transcriptSource || typeof transcriptSource !== 'string' || !transcriptSource.trim()) {
    return { isOrchestrator: false, reason: null };
  }

  let rawJsonl = '';
  if (transcriptSource.includes('{') || transcriptSource.includes('\n')) {
    rawJsonl = transcriptSource;
  } else {
    try {
      if (!existsSync(transcriptSource)) return { isOrchestrator: false, reason: null };
      rawJsonl = readFileSync(transcriptSource, 'utf-8');
    } catch {
      return { isOrchestrator: false, reason: null };
    }
  }

  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }

    const content = typeof step.content === 'string' ? step.content : '';
    const isUserStep =
      step.type === 'USER_INPUT' || step.type === 'CORTEX_STEP_TYPE_USER_INPUT';
    if (isUserStep && content.includes('<USER_SETTINGS_CHANGE>')) {
      const matches = [...content.matchAll(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/gi)];
      if (matches.length > 0) {
        const lastBlock = matches[matches.length - 1][1] || '';
        const modelMatch = lastBlock.match(/Model Selection`?\s+from\s+.*?\s+to\s+`?([^\r\n`]+?)`?\.?(?:\r|\n|$)/i);
        if (modelMatch && modelMatch[1]) {
          const cleaned = sanitizeModelSelectionName(modelMatch[1]);
          if (isDynamicOrchestratorModel(cleaned, reg)) {
            return { isOrchestrator: true, reason: 'explicit_orchestrator_model' };
          }
          if (cleaned && cleaned.toLowerCase() !== 'none') {
            return { isOrchestrator: false, reason: null };
          }
        }
      }
    }

    // Scope plan_execute_protocol (`exit_plan_mode`) strictly to the active explicit user turn
    const isExplicitUserTurnBoundary =
      isUserStep && (step.source === 'USER_EXPLICIT' || content.includes('<USER_REQUEST>'));
    if (isExplicitUserTurnBoundary) {
      break;
    }

    if ((step.type === 'PLANNER_RESPONSE' || step.source === 'MODEL') && Array.isArray(step.tool_calls)) {
      const hasPlanTransition = step.tool_calls.some(
        (tc) => tc && tc.name === 'exit_plan_mode'
      );
      if (hasPlanTransition) {
        return { isOrchestrator: true, reason: 'plan_execute_protocol' };
      }
    }
  }

  return { isOrchestrator: false, reason: null };
}

/**
 * Normalizes `PreToolUse` hook stdin payloads across top-level `toolCall` (`docs/hooks.md`)
 * and nested `preToolHookArgs` / `toolHookArgs` envelopes, parsing stringified JSON tool arguments.
 *
 * @param {object} payload
 * @returns {{ toolName: string, toolArgs: Record<string, any> | null, modelKey: 'Model' | 'model' }}
 */
export function extractPreToolCallFromPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { toolName: '', toolArgs: null, modelKey: 'Model' };
  }
  const scope =
    payload.preToolHookArgs && typeof payload.preToolHookArgs === 'object'
      ? payload.preToolHookArgs
      : payload.toolHookArgs && typeof payload.toolHookArgs === 'object'
        ? payload.toolHookArgs
        : payload;
  const tc = scope.toolCall && typeof scope.toolCall === 'object' ? scope.toolCall : null;
  const toolName = String(tc?.name || scope.tool_name || scope.toolName || '').trim();
  const rawArgs = tc?.args ?? scope.tool_input ?? scope.toolArgs ?? null;

  let toolArgs = null;
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    toolArgs = rawArgs;
  } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        toolArgs = parsed;
      }
    } catch {
      toolArgs = null;
    }
  }

  const modelKey =
    toolArgs && 'model' in toolArgs && !('Model' in toolArgs) ? 'model' : 'Model';
  return { toolName, toolArgs, modelKey };
}

/**
 * Computes deterministic `PreToolUse` overwrite routing for `invoke_subagent` and `swarm`:
 * - Enforces `Model: 'inherit'` when the `gemini` pool is exhausted (`0%`) or `Claude` is active.
 * - Dynamically routes `Orchestrator` dispatches (`invoke_subagent` tiers & `swarm` multi-provider slugs) via `R1..R6` LUT.
 * - Fails over `swarm` `add`/`model` workers across `Gemini <-> Claude` on quota exhaustion,
 *   while returning `{ action: 'PASSTHROUGH' }` on aligned calls and unrelated tools.
 *
 * @param {{
 *   toolName: string,
 *   toolArgs: Record<string, any> | null,
 *   activeUiModel?: string | null,
 *   isOrchestrator?: boolean,
 *   lutSnoozed?: boolean,
 *   lastUserInput?: string
 * }} input
 * @param {{ registry?: object, nowMs?: number }} [options]
 */
export function resolvePreToolSubagentRouting(input = {}, options = {}) {
  const cleanTool = String(input.toolName || '').trim().toLowerCase();
  const toolArgs = input.toolArgs;
  const passthrough = (reason, extra = {}) => ({
    action: 'PASSTHROUGH',
    overwrite: null,
    targetModel: null,
    reason,
    ...extra
  });

  if (
    (cleanTool !== 'invoke_subagent' && cleanTool !== 'swarm') ||
    !toolArgs ||
    typeof toolArgs !== 'object' ||
    Array.isArray(toolArgs)
  ) {
    return passthrough('unrelated_or_malformed_tool');
  }

  const reg = options.registry || createDefaultCapabilityRegistry();
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const activeUiModel = input.activeUiModel || null;
  const isOrchestrator = Boolean(input.isOrchestrator);
  const lutSnoozed = Boolean(input.lutSnoozed);
  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';
  const pools = evaluateProviderQuotaPools(reg, nowMs);
  const activeProvider = activeUiModel ? extractModelProvider(activeUiModel) : null;

  if (cleanTool === 'invoke_subagent') {
    const typeName = String(toolArgs.TypeName || toolArgs.SubagentName || '')
      .trim()
      .toLowerCase();
    if (typeName === 'image-generator') {
      return passthrough('specialized_image_subagent');
    }

    const rawModel =
      typeof toolArgs.Model === 'string'
        ? toolArgs.Model.trim()
        : typeof toolArgs.model === 'string'
          ? toolArgs.model.trim()
          : '';
    const effectiveCurrent = rawModel ? rawModel.toLowerCase() : 'inherit';
    const outKey = 'model' in toolArgs && !('Model' in toolArgs) ? 'model' : 'Model';

    // Rule 1: Hard Quota & Claude Affinity Circuit-Breaker (always active even if lutSnoozed)
    if (pools.gemini.exhausted || (activeProvider === 'claude' && !pools.claude.exhausted)) {
      if (effectiveCurrent !== 'inherit') {
        return {
          action: 'OVERWRITE',
          overwrite: { [outKey]: 'inherit' },
          targetModel: 'inherit',
          reason: pools.gemini.exhausted
            ? 'gemini_pool_exhausted_force_inherit'
            : 'claude_affinity_force_inherit'
        };
      }
      return passthrough('already_inherit');
    }

    const isReadonlyAuditSubagent =
      typeName === 'anti-ricettoni' ||
      typeName === 'telemetry-chart-critic' ||
      FAST_READONLY_AUDIT_ROLE_RX.test(String(toolArgs.Role || ''));
    const userForcedHigh = FORCE_HIGH_PATTERNS.some((rx) => rx.test(lastUserInput));

    // Rule 2: Orchestrator Dynamic LUT Dispatch
    if (isOrchestrator && !lutSnoozed) {
      let tier = 'MEDIUM';
      let archetypeId = 'R4_SINGLE_MODULE_DEV';

      if (userForcedHigh) {
        tier = 'HIGH';
        archetypeId = 'R6_DEEP_ARCH_TRADEOFF';
      } else if (FORCE_LOW_PATTERNS.some((rx) => rx.test(lastUserInput))) {
        tier = 'LOW';
        archetypeId = 'R2_QUICK_LOOKUP_MICROEDIT';
      } else if (isReadonlyAuditSubagent) {
        tier = 'MEDIUM';
        archetypeId = 'R3_CODE_INSPECTION';
      } else if (typeName === 'browser') {
        tier = 'MEDIUM';
        archetypeId = 'R4_SINGLE_MODULE_DEV';
      } else if (typeName === 'mapek-analyst') {
        tier = 'HIGH';
        archetypeId = 'R6_DEEP_ARCH_TRADEOFF';
      } else {
        const rawTask = [toolArgs.Prompt, toolArgs.Role]
          .filter((s) => typeof s === 'string' && s.trim())
          .join('\n');
        const cleanedTask = rawTask
          .replace(/^Skill Attive\s*\([^)]*\)\s*:?[^\r\n]*/gim, '')
          .trim();
        const taskWords = cleanedTask.split(/\s+/).filter(Boolean).length;
        if (
          cleanedTask &&
          taskWords <= 18 &&
          PRE_TOOL_QUICK_LOOKUP_RX.test(cleanedTask) &&
          !HIGH_INTENT_OR_TRADEOFF_RX.test(cleanedTask)
        ) {
          tier = 'LOW';
          archetypeId = 'R2_QUICK_LOOKUP_MICROEDIT';
        } else {
          const classified = classifyPromptRoute(cleanedTask || lastUserInput || 'task', {
            registry: reg,
            activeUiModel: 'Gemini 4 Carbon (High)',
            nowMs
          });
          tier = classified.tier;
          archetypeId = classified.archetypeId;
        }
      }

      const targetModel = resolveSafeSubagentModel(tier, reg, {
        activeUiModel: 'Gemini 4 Carbon (High)',
        nowMs
      });
      if (targetModel && targetModel !== effectiveCurrent) {
        return {
          action: 'OVERWRITE',
          overwrite: { [outKey]: targetModel },
          targetModel,
          archetypeId,
          tier,
          reason: 'orchestrator_lut_subagent_dispatch'
        };
      }
      return passthrough('already_aligned', { archetypeId, tier });
    }

    // Rule 2B: Fast Read-Only Audit Subagent Dispatch on Static Gemini Parents
    if (
      !isOrchestrator &&
      !lutSnoozed &&
      isReadonlyAuditSubagent &&
      effectiveCurrent === 'inherit' &&
      !userForcedHigh &&
      activeProvider === 'gemini'
    ) {
      const targetModel = resolveSafeSubagentModel('MEDIUM', reg, {
        activeUiModel,
        nowMs
      });
      if (targetModel && targetModel !== 'inherit') {
        return {
          action: 'OVERWRITE',
          overwrite: { [outKey]: targetModel },
          targetModel,
          archetypeId: 'R3_CODE_INSPECTION',
          tier: 'MEDIUM',
          reason: 'fast_readonly_audit_subagent_dispatch'
        };
      }
    }

    // Rule 3: Static Gemini Parent Partial-Quota Guard
    if (
      effectiveCurrent === 'pro' ||
      effectiveCurrent === 'flash' ||
      effectiveCurrent === 'flash_lite'
    ) {
      const mappedTier = SUBAGENT_TIER_RANK_MAP[effectiveCurrent] || 'MEDIUM';
      const safe = resolveSafeSubagentModel(mappedTier, reg, { activeUiModel, nowMs });
      if (safe && safe !== effectiveCurrent) {
        return {
          action: 'OVERWRITE',
          overwrite: { [outKey]: safe },
          targetModel: safe,
          reason: 'partial_quota_tier_stepdown'
        };
      }
    }

    return passthrough('static_parent_passthrough');
  }

  // cleanTool === 'swarm'
  const swarmAction = String(toolArgs.action || '').trim().toLowerCase();
  if (swarmAction !== 'add' && swarmAction !== 'model') {
    return passthrough('non_model_swarm_action');
  }

  const rawSwarmModel = typeof toolArgs.model === 'string' ? toolArgs.model.trim() : '';

  const isSwarmModelExhausted = (modelStr) => {
    if (!modelStr) return false;
    const prov = extractModelProvider(modelStr);
    if ((prov === 'gemini' || prov === 'claude') && pools[prov]?.exhausted) return true;
    const slug = resolveRuntimeModelSlug(modelStr, reg);
    return Boolean(
      slug &&
        (pools.gemini.exhaustedSlugs?.includes(slug) || pools.claude.exhaustedSlugs?.includes(slug))
    );
  };

  const resolveConcreteWorkerSlug = (lutRoute) => {
    if (!lutRoute) return null;
    const candidates = [
      lutRoute.recommendedUiModel,
      lutRoute.alternativeUiModel,
      lutRoute.targetTier === 'HIGH'
        ? 'Gemini 4 Carbon (High)'
        : lutRoute.targetTier === 'MEDIUM'
          ? 'Gemini 4 Neon (Medium)'
          : 'Gemini 4 Hydrogen (Low)',
      lutRoute.targetTier === 'HIGH'
        ? 'Claude Opus 5.5 (High)'
        : lutRoute.targetTier === 'MEDIUM'
          ? 'Claude Sonnet 5.5 (Medium)'
          : 'Claude Sonnet 5.5 (Low)'
    ].filter(Boolean);

    for (const candLabel of candidates) {
      if (isDynamicOrchestratorModel(candLabel, reg)) continue;
      const slug = resolveRuntimeModelSlug(candLabel, reg);
      if (slug && !isDynamicOrchestratorModel(slug, reg) && !isSwarmModelExhausted(slug)) {
        return slug;
      }
    }

    const healthyAll = [...(pools.gemini.healthySlugs || []), ...(pools.claude.healthySlugs || [])].filter(
      (s) => !isDynamicOrchestratorModel(s, reg)
    );
    if (healthyAll.length > 0) {
      const matchTier = healthyAll.find((s) => {
        const lbl = reg.swarmDisplayNames?.[s.toLowerCase()] || formatHumanModelLabel(s);
        return inferModelCapability(lbl).tier === lutRoute.targetTier;
      });
      return matchTier || healthyAll[0];
    }

    const rawRec = lutRoute.recommendedModelSlug;
    return rawRec && !isDynamicOrchestratorModel(rawRec, reg) ? rawRec : null;
  };

  if (swarmAction === 'model') {
    if (rawSwarmModel && isSwarmModelExhausted(rawSwarmModel)) {
      const route = classifyPromptRoute(lastUserInput || 'task', {
        registry: reg,
        activeUiModel: rawSwarmModel,
        nowMs
      });
      const candidateSlugs = [
        route.lutRoute?.quotaFallback?.fallbackModelSlug,
        resolveConcreteWorkerSlug(route.lutRoute)
      ].filter(Boolean);
      const fallbackSlug = candidateSlugs.find(
        (cand) =>
          !isDynamicOrchestratorModel(cand, reg) &&
          !isSwarmModelExhausted(cand) &&
          normalizeCanonicalModelId(cand) !== normalizeCanonicalModelId(rawSwarmModel)
      );
      if (fallbackSlug) {
        return {
          action: 'OVERWRITE',
          overwrite: { model: fallbackSlug },
          targetModel: fallbackSlug,
          archetypeId: route.archetypeId,
          tier: route.tier,
          reason: 'swarm_hot_swap_quota_failover'
        };
      }
    }
    return passthrough('swarm_model_healthy_or_unchanged');
  }

  // swarmAction === 'add'
  const briefText =
    [toolArgs.brief, ...(Array.isArray(toolArgs.tasks) ? toolArgs.tasks : [])]
      .filter((s) => typeof s === 'string' && s.trim())
      .join('\n') ||
    lastUserInput ||
    '';

  let route;
  if (FORCE_HIGH_PATTERNS.some((rx) => rx.test(lastUserInput)) && !FORCE_LOW_PATTERNS.some((rx) => rx.test(lastUserInput))) {
    route = {
      tier: 'HIGH',
      archetypeId: 'R6_DEEP_ARCH_TRADEOFF',
      lutRoute: resolveLutRoute('R6_DEEP_ARCH_TRADEOFF', reg, activeUiModel, { nowMs })
    };
  } else if (FORCE_LOW_PATTERNS.some((rx) => rx.test(lastUserInput))) {
    route = {
      tier: 'LOW',
      archetypeId: 'R2_QUICK_LOOKUP_MICROEDIT',
      lutRoute: resolveLutRoute('R2_QUICK_LOOKUP_MICROEDIT', reg, activeUiModel, { nowMs })
    };
  } else {
    route = classifyPromptRoute(briefText, { registry: reg, activeUiModel, nowMs });
  }
  const targetSlug = resolveConcreteWorkerSlug(route.lutRoute);
  if (!targetSlug || isSwarmModelExhausted(targetSlug)) {
    return passthrough('no_healthy_swarm_target');
  }

  const rawFamily = rawSwarmModel ? extractModelBaseFamily(rawSwarmModel).toLowerCase() : '';
  const userExplicitlyNamedModel = Boolean(
    rawSwarmModel &&
      rawFamily &&
      !isSwarmModelExhausted(rawSwarmModel) &&
      lastUserInput.toLowerCase().includes(rawFamily)
  );
  if (userExplicitlyNamedModel) {
    return passthrough('explicit_user_swarm_model');
  }

  const rawIsExhausted = Boolean(rawSwarmModel && isSwarmModelExhausted(rawSwarmModel));
  const parentPoolExhaustedWithoutExplicitWorkerModel = Boolean(
    !rawSwarmModel &&
      ((activeProvider && pools[activeProvider]?.exhausted) ||
        (pools.gemini.exhausted && !pools.claude.exhausted))
  );
  const shouldRouteOrchestratorWorker = isOrchestrator && !lutSnoozed;

  if (
    (rawIsExhausted || parentPoolExhaustedWithoutExplicitWorkerModel || shouldRouteOrchestratorWorker) &&
    normalizeCanonicalModelId(rawSwarmModel) !== normalizeCanonicalModelId(targetSlug)
  ) {
    return {
      action: 'OVERWRITE',
      overwrite: { model: targetSlug },
      targetModel: targetSlug,
      archetypeId: route.archetypeId,
      tier: route.tier,
      reason:
        rawIsExhausted || parentPoolExhaustedWithoutExplicitWorkerModel
          ? 'swarm_add_quota_failover'
          : 'swarm_lut_worker_routing'
    };
  }

  return passthrough('swarm_add_aligned', {
    archetypeId: route.archetypeId,
    tier: route.tier
  });
}
