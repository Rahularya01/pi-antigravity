import type { AntigravityModelConfig, AntigravityRouting, ThinkingWire } from "../types/types.js";
import { ThinkingEffort } from "../types/enums.js";
import type { AntigravityCatalog } from "./grouping.js";

export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Antigravity";

/**
 * Antigravity serves every turn from one stateful ACP session. A side turn that
 * reuses the session's model (omp's `title-fork`, recaps, predictions, …) sends
 * its `session/prompt` while the main turn still owns the session, so the CLI
 * answers `the running prompt is being cancelled; wait for it to finish, then
 * send this prompt again`. Tell hosts that read `sideTurnCache` that forked side
 * turns cannot share this transport's cache.
 */
export const ANTIGRAVITY_SIDE_TURN_CACHE = "never" as const;

/**
 * Public selectable model IDs → backend request model IDs by thinking effort.
 *
 * Catalog mirrors `agy models` (Antigravity CLI), which currently advertises:
 * - Gemini 3.8 Flash (Low / Medium / High)
 * - Gemini 3.7 Flash (Low / Medium / High)
 * - Gemini 3.6 Flash (Low / Medium / High)
 * - Gemini 3.5 Flash (Low / Medium / High)
 * - Gemini 3.1 Pro (Low / High)
 * - Claude Sonnet 4.6 (Thinking)
 * - Claude Opus 4.6 (Thinking)
 * - GPT-OSS 120B (Medium)
 *
 * Pi exposes those as public model IDs and only surfaces the exact thinking levels
 * advertised by the backend for each model.
 */
export const ANTIGRAVITY_ROUTING: Record<string, AntigravityRouting> = {
  "claude-opus-4-6": {
    routing: {
      minimal: "claude-opus-4-6-thinking",
      low: "claude-opus-4-6-thinking",
      medium: "claude-opus-4-6-thinking",
      high: "claude-opus-4-6-thinking",
    },
    defaultRequestId: "claude-opus-4-6-thinking",
  },
  // Live fetchAvailableModels exposes `claude-sonnet-4-6` (display: Thinking), not a separate *-thinking id.
  "claude-sonnet-4-6": {
    off: "claude-sonnet-4-6",
    routing: {
      minimal: "claude-sonnet-4-6",
      low: "claude-sonnet-4-6",
      medium: "claude-sonnet-4-6",
      high: "claude-sonnet-4-6",
      xhigh: "claude-sonnet-4-6",
    },
    defaultRequestId: "claude-sonnet-4-6",
  },
  "gemini-3.1-pro": {
    // `gemini-3.1-pro-high` is advertised but currently 400s for agent streamGenerateContent;
    // `gemini-pro-agent` is the working High runtime id (same display name in fetchAvailableModels).
    off: "gemini-3.1-pro-low",
    routing: {
      minimal: "gemini-3.1-pro-low",
      low: "gemini-3.1-pro-low",
      medium: "gemini-3.1-pro-low",
      high: "gemini-pro-agent",
      xhigh: "gemini-pro-agent",
    },
    defaultRequestId: "gemini-3.1-pro-low",
  },
  "gemini-3.8-flash": {
    off: "gemini-3.8-flash-low",
    routing: {
      minimal: "gemini-3.8-flash-low",
      low: "gemini-3.8-flash-low",
      medium: "gemini-3.8-flash-medium",
      high: "gemini-3.8-flash-high",
      xhigh: "gemini-3.8-flash-high",
    },
    defaultRequestId: "gemini-3.8-flash-low",
  },
  "gemini-3.7-flash": {
    off: "gemini-3.7-flash-low",
    routing: {
      minimal: "gemini-3.7-flash-low",
      low: "gemini-3.7-flash-low",
      medium: "gemini-3.7-flash-medium",
      high: "gemini-3.7-flash-high",
      xhigh: "gemini-3.7-flash-high",
    },
    defaultRequestId: "gemini-3.7-flash-low",
  },
  "gemini-3.6-flash": {
    // agy models: gemini-3.6-flash-low / -medium / -high
    off: "gemini-3.6-flash-low",
    routing: {
      minimal: "gemini-3.6-flash-low",
      low: "gemini-3.6-flash-low",
      medium: "gemini-3.6-flash-medium",
      high: "gemini-3.6-flash-high",
      xhigh: "gemini-3.6-flash-high",
    },
    defaultRequestId: "gemini-3.6-flash-low",
  },
  "gemini-3.5-flash": {
    off: "gemini-3.5-flash-extra-low",
    routing: {
      minimal: "gemini-3.5-flash-extra-low",
      low: "gemini-3.5-flash-extra-low",
      medium: "gemini-3.5-flash-low",
      high: "gemini-3-flash-agent",
      xhigh: "gemini-3-flash-agent",
    },
    defaultRequestId: "gemini-3.5-flash-extra-low",
  },
  "gpt-oss-120b": {
    off: "gpt-oss-120b-medium",
    routing: {
      minimal: "gpt-oss-120b-medium",
      low: "gpt-oss-120b-medium",
      medium: "gpt-oss-120b-medium",
      high: "gpt-oss-120b-medium",
    },
    defaultRequestId: "gpt-oss-120b-medium",
  },
};

/**
 * Verified maximum output tokens accepted by the Cloud Code Assist backend per model/runtime ID.
 * Requesting more than these limits returns a 400 Bad Request from the API.
 */
export const RUNTIME_MAX_OUTPUT_TOKENS: Record<string, number> = {
  "gemini-4-neon": 262144,
  "gemini-4-neon-low": 262144,
  "gemini-4-neon-medium": 262144,
  "gemini-4-neon-high": 262144,
  "gemini-4-neon-xhigh": 262144,
  "gemini-4-argon": 65536,
  "gemini-4-argon-low": 65536,
  "gemini-4-argon-medium": 65536,
  "gemini-4-argon-high": 65536,
  "gemini-4-hydrogen": 262144,
  "gemini-4-hydrogen-low": 262144,
  "gemini-4-hydrogen-medium": 262144,
  "gemini-4-hydrogen-high": 262144,
  "gemini-4-hydrogen-xhigh": 262144,
  "claude-opus-5-5": 128000,
  "claude-opus-5-5-low": 128000,
  "claude-opus-5-5-medium": 128000,
  "claude-opus-5-5-high": 128000,
  "claude-sonnet-5-5": 128000,
  "claude-sonnet-5-5-low": 128000,
  "claude-sonnet-5-5-medium": 128000,
  "claude-sonnet-5-5-high": 128000,
  "gemini-3.8-flash": 65536,
  "gemini-3.8-flash-low": 65536,
  "gemini-3.8-flash-medium": 65536,
  "gemini-3.8-flash-high": 65536,
  "gemini-3.7-flash": 65536,
  "gemini-3.7-flash-tiered": 65536,
  // Retain rollout-era IDs for compatibility with pinned runtime overrides.
  "gemini-3.7-flash-low": 65536,
  "gemini-3.7-flash-medium": 65536,
  "gemini-3.7-flash-high": 65536,
  "gemini-3.6-flash": 65536,
  "gemini-3.6-flash-low": 65536,
  "gemini-3.6-flash-medium": 65536,
  "gemini-3.6-flash-high": 65536,
  "gemini-3.5-flash": 65536,
  "gemini-3.5-flash-extra-low": 65536,
  "gemini-3.5-flash-low": 65536,
  "gemini-3-flash-agent": 65536,
  "gemini-3.1-pro": 65535,
  "gemini-3.1-pro-low": 65535,
  "gemini-3.1-pro-high": 65535,
  "gemini-pro-agent": 65535,
  "claude-opus-4-6": 64000,
  "claude-opus-4-6-thinking": 64000,
  "claude-sonnet-4-6": 64000,
  "gpt-oss-120b": 32768,
  "gpt-oss-120b-medium": 32768,
};

export function getMaxOutputTokens(modelId: string, runtimeModel?: string): number {
  // Refreshed (and restored) catalog limits take precedence over static defaults.
  const discovered = currentModels.find((model) => model.id === modelId);
  if (currentModels !== ANTIGRAVITY_MODELS && discovered) return discovered.maxTokens;
  if (runtimeModel && RUNTIME_MAX_OUTPUT_TOKENS[runtimeModel] !== undefined) {
    return RUNTIME_MAX_OUTPUT_TOKENS[runtimeModel];
  }
  if (RUNTIME_MAX_OUTPUT_TOKENS[modelId] !== undefined) {
    return RUNTIME_MAX_OUTPUT_TOKENS[modelId];
  }
  if (runtimeModel) {
    if (/^claude-(?:opus|sonnet)-5-/i.test(runtimeModel)) return 128000;
    if (runtimeModel.startsWith("claude-")) return 64000;
    if (runtimeModel.startsWith("gpt-oss-")) return 32768;
    if (runtimeModel.startsWith("gemini-4-neon") || runtimeModel.startsWith("gemini-4-hydrogen"))
      return 262144;
    if (runtimeModel.startsWith("gemini-3.1-pro") || runtimeModel === "gemini-pro-agent")
      return 65535;
    if (runtimeModel.startsWith("gemini-")) return 65536;
  }
  return 8192;
}

/**
 * Per-model list prices, in USD per million tokens.
 *
 * Every Flash model used to share one flat placeholder ($0.10 / $0.40 / $0.025),
 * which understated Gemini usage by roughly 4-7x. Rates below come from the
 * LiteLLM public catalog (the same source Pi's own cost reporting uses), which
 * tracks Google's published per-model pricing:
 * https://ai.google.dev/gemini-api/docs/pricing
 *
 * gemini-3.8-flash sits on Google's 50%-off launch rate ($0.75 / $3.75 / $0.075),
 * which is valid through 2026-12-31 and becomes $1.50 / $7.50 / $0.15 on
 * 2027-01-01. Revisit this table when that date passes.
 *
 * Gemini bills cached content for storage per hour rather than per token, so
 * there is no cache-write rate to publish; the input rate is used.
 */
const gemini38FlashCost = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 };
const gemini4HydrogenCost = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 };
const gemini37FlashCost = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 };
const gemini36FlashCost = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 };
const gemini35FlashCost = { input: 1.5, output: 9.0, cacheRead: 0.15, cacheWrite: 1.5 };
const gemini35FlashLiteCost = { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 };
const gemini31FlashLiteCost = { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.25 };
const gemini25FlashCost = { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 };
const gemini25FlashLiteCost = { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 };
const gemini31ProCost = { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.0 };
const gemini25ProCost = { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 };
const claudeSonnetCost = { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 };
const claudeOpusCost = { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 };
const gptOssCost = { input: 0.6, output: 2.4, cacheRead: 0.15, cacheWrite: 0.6 };

/**
 * Prices for models this package can discover dynamically but does not ship as
 * a static entry. Keyed by public model id.
 */
export const ANTIGRAVITY_DISCOVERED_MODEL_COSTS: Record<
  string,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
> = {
  "gemini-4-hydrogen": gemini4HydrogenCost,
  "gemini-3.5-flash": gemini35FlashCost,
  "gemini-3.5-flash-lite": gemini35FlashLiteCost,
  "gemini-3.1-flash-lite": gemini31FlashLiteCost,
  "gemini-2.5-flash": gemini25FlashCost,
  "gemini-2.5-flash-lite": gemini25FlashLiteCost,
  "gemini-2.5-pro": gemini25ProCost,
};

/**
 * Look up a model's list price by public id. Returns undefined when the model
 * is not priced here, so callers can fall back rather than publish a guess.
 */
export function getAntigravityModelCost(
  publicId: string,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  const discovered = ANTIGRAVITY_DISCOVERED_MODEL_COSTS[publicId];
  if (discovered) return discovered;
  const staticModel = ANTIGRAVITY_MODELS.find((model) => model.id === publicId);
  return staticModel?.cost;
}

// A null entry is intentionally hidden by Pi. Do not collapse levels that happen to
// route to the same runtime ID: the UI must reflect the levels the backend advertises.
const thinkingLevelMaps = {
  lowMediumHigh: {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  lowHigh: {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  },
  thinking: {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  },
  medium: {
    off: null,
    minimal: null,
    low: null,
    medium: "medium",
    high: null,
    xhigh: null,
    max: null,
  },
} satisfies Record<string, AntigravityModelConfig["thinkingLevelMap"]>;

/** Same set as `agy models`, collapsed to public Pi model IDs. */
export const ANTIGRAVITY_MODELS: AntigravityModelConfig[] = [
  {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
    input: ["text", "image"],
    cost: gemini38FlashCost,
    contextWindow: 1048576,
    maxTokens: 65536,
  },
  {
    id: "gemini-3.7-flash",
    name: "Gemini 3.7 Flash",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
    input: ["text", "image"],
    cost: gemini37FlashCost,
    contextWindow: 1048576,
    maxTokens: 65536,
  },
  {
    id: "gemini-3.6-flash",
    name: "Gemini 3.6 Flash",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
    input: ["text", "image"],
    cost: gemini36FlashCost,
    contextWindow: 1048576,
    maxTokens: 65536,
  },
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.thinking,
    input: ["text", "image"],
    cost: claudeOpusCost,
    contextWindow: 250000,
    maxTokens: 64000,
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.thinking,
    input: ["text", "image"],
    cost: claudeSonnetCost,
    contextWindow: 200000,
    maxTokens: 64000,
  },
  {
    id: "gemini-3.1-pro",
    name: "Gemini 3.1 Pro",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowHigh,
    input: ["text", "image"],
    cost: gemini31ProCost,
    contextWindow: 1048576,
    maxTokens: 65535,
  },
  {
    id: "gemini-3.5-flash",
    name: "Gemini 3.5 Flash",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
    input: ["text", "image"],
    cost: gemini35FlashCost,
    contextWindow: 1048576,
    maxTokens: 65536,
  },
  {
    id: "gpt-oss-120b",
    name: "GPT-OSS 120B",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.medium,
    input: ["text"],
    cost: gptOssCost,
    contextWindow: 131072,
    maxTokens: 32768,
  },
];

let currentModels: AntigravityModelConfig[] = ANTIGRAVITY_MODELS;
let currentRouting: Record<string, AntigravityRouting> = { ...ANTIGRAVITY_ROUTING };

export function getCurrentAntigravityModels(): AntigravityModelConfig[] {
  return currentModels;
}

export function getCurrentAntigravityRouting(): Record<string, AntigravityRouting> {
  return currentRouting;
}

export function getCurrentAntigravityCatalog(): AntigravityCatalog {
  return { models: currentModels, routing: currentRouting };
}

/**
 * Attach the transport's side-turn capability to a model entry. Hosts that predate
 * `sideTurnCache` simply keep an unknown field.
 */
export function withSideTurnCache(model: AntigravityModelConfig): AntigravityModelConfig {
  return { ...model, sideTurnCache: ANTIGRAVITY_SIDE_TURN_CACHE };
}

/** Stamp every model of a catalog with the transport's side-turn capability. */
export function stampSideTurnCache(
  models: readonly AntigravityModelConfig[],
): AntigravityModelConfig[] {
  return models.map(withSideTurnCache);
}

export function applyAntigravityCatalog(catalog: AntigravityCatalog): void {
  currentModels = catalog.models;
  currentRouting = catalog.routing;
}

export function resetAntigravityCatalogForTests(): void {
  currentModels = ANTIGRAVITY_MODELS;
  currentRouting = { ...ANTIGRAVITY_ROUTING };
}

/** Resolve public model id + thinking effort to Antigravity runtime model id. */
export function getAntigravityRequestModelId(modelId: string, effort: string | undefined): string {
  // A selected model can outlive a catalog refresh (for example in a resumed
  // session). Do not resurrect a retired route from the bootstrap catalog.
  if (
    currentModels !== ANTIGRAVITY_MODELS &&
    !currentRouting[modelId] &&
    ANTIGRAVITY_ROUTING[modelId]
  ) {
    throw new Error(
      `Antigravity model ${modelId} is absent from the current catalog. Next: run /antigravity.refresh and select an available model.`,
    );
  }
  const r = currentRouting[modelId];
  if (!r) return modelId;

  if (effort === undefined || effort === "off") {
    return r.off ?? r.routing?.minimal ?? r.routing?.low ?? r.defaultRequestId ?? modelId;
  }

  const effortKey = effort as ThinkingEffort;
  if (effortKey === ThinkingEffort.Xhigh) {
    return (
      r.routing?.xhigh ??
      r.routing?.high ??
      r.routing?.low ??
      r.routing?.minimal ??
      r.off ??
      r.defaultRequestId ??
      modelId
    );
  }

  return (
    r.routing?.[effortKey] ??
    r.routing?.low ??
    r.routing?.minimal ??
    r.off ??
    r.defaultRequestId ??
    modelId
  );
}

/**
 * If a next-gen model (e.g. Gemini 3.8 Flash) is not yet available on the backend,
 * provide a fallback runtime model ID (e.g. Gemini 3.7 Flash) to maintain availability.
 */
export function getFallbackRuntimeModel(runtimeModel: string, effort?: string): string | undefined {
  const fallback = legacyFallbackRuntimeModel(runtimeModel, effort);
  if (!fallback || currentModels === ANTIGRAVITY_MODELS) return fallback;
  // Compatibility fallbacks are only valid while the backend still advertises
  // their runtime ID. Never downgrade into a retired Flash generation.
  return Object.values(currentRouting).some((route) =>
    [route.off, route.defaultRequestId, ...Object.values(route.routing ?? {})].includes(fallback),
  )
    ? fallback
    : undefined;
}

/** Return the legacy Flash downgrade candidate before checking current catalog availability. */
function legacyFallbackRuntimeModel(runtimeModel: string, effort?: string): string | undefined {
  if (runtimeModel.startsWith("gemini-3.8-flash-")) {
    return runtimeModel.replace("gemini-3.8-flash-", "gemini-3.7-flash-");
  }
  if (runtimeModel === "gemini-3.8-flash") {
    return "gemini-3.7-flash-low";
  }
  if (runtimeModel === "gemini-3.7-flash-tiered") {
    const route = currentRouting["gemini-3.6-flash"];
    return route ? getAntigravityRequestModelId("gemini-3.6-flash", effort) : undefined;
  }
  if (runtimeModel.startsWith("gemini-3.7-flash-")) {
    return runtimeModel.replace("gemini-3.7-flash-", "gemini-3.6-flash-");
  }
  if (runtimeModel === "gemini-3.7-flash") {
    return "gemini-3.6-flash-low";
  }
  return undefined;
}

const RUNTIME_TIER_SUFFIXES = ["-extra-low", "-low", "-medium", "-high", "-max", "-xhigh"] as const;

/** Split `gemini-3.8-flash-low` into its family and tier. Thinking-only ids are not tiers. */
export function runtimeTier(runtimeModel: string): { base: string; suffix: string } | undefined {
  for (const suffix of RUNTIME_TIER_SUFFIXES) {
    if (runtimeModel.endsWith(suffix) && runtimeModel.length > suffix.length) {
      return { base: runtimeModel.slice(0, -suffix.length), suffix };
    }
  }
  return undefined;
}

/**
 * Same-generation tiers to try after one tier answers with a generic
 * RESOURCE_EXHAUSTED. Highest remaining tier first, so a dead `-low` route
 * (Gemini 3.8 Flash with reasoning off, #125) moves to `-high` / `-medium`,
 * and `gemini-4-argon-high` can step down to `-medium` (#122).
 */
export function siblingRuntimeModels(runtimeModel: string): string[] {
  const tier = runtimeTier(runtimeModel);
  if (!tier) return [];
  const preferred = ["-high", "-medium", "-xhigh", "-low", "-extra-low", "-max"];
  return preferred.filter((suffix) => suffix !== tier.suffix).map((suffix) => tier.base + suffix);
}

/** Sibling tiers this process already knows how to route, capped for dynamic families. */
export function advertisedSiblingRuntimes(runtimeModel: string): string[] {
  const candidates = siblingRuntimeModels(runtimeModel);
  if (!candidates.length) return [];
  const known = new Set<string>();
  for (const route of Object.values(currentRouting)) {
    if (route.off) known.add(route.off);
    if (route.defaultRequestId) known.add(route.defaultRequestId);
    for (const id of Object.values(route.routing ?? {})) {
      if (id) known.add(id);
    }
  }
  const routed = candidates.filter((id) => known.has(id));
  if (routed.length) return routed;
  const tier = runtimeTier(runtimeModel);
  if (!tier) return [];
  if (tier.base.startsWith("gemini-") || tier.base.startsWith("claude-")) {
    return candidates.slice(0, 2);
  }
  return [];
}

export type { ThinkingWire };

export const ANTIGRAVITY_MODEL_ENUM: Record<string, string> = {
  // Gemini 4 Neon
  "gemini-4-neon": "MODEL_PLACEHOLDER_M534",
  "gemini-4-neon-high": "MODEL_PLACEHOLDER_M532",
  "gemini-4-neon-xhigh": "MODEL_PLACEHOLDER_M535",
  "gemini-4-neon-medium": "MODEL_PLACEHOLDER_M533",
  "gemini-4-neon-low": "MODEL_PLACEHOLDER_M534",
  // Gemini 4 Argon
  "gemini-4-argon": "MODEL_PLACEHOLDER_M419",
  "gemini-4-argon-high": "MODEL_PLACEHOLDER_M417",
  "gemini-4-argon-medium": "MODEL_PLACEHOLDER_M418",
  "gemini-4-argon-low": "MODEL_PLACEHOLDER_M419",
  // Gemini 4 Hydrogen
  "gemini-4-hydrogen": "MODEL_PLACEHOLDER_M527",
  "gemini-4-hydrogen-high": "MODEL_PLACEHOLDER_M525",
  "gemini-4-hydrogen-xhigh": "MODEL_PLACEHOLDER_M528",
  "gemini-4-hydrogen-medium": "MODEL_PLACEHOLDER_M526",
  "gemini-4-hydrogen-low": "MODEL_PLACEHOLDER_M527",
  // Claude 5.5
  "claude-opus-5-5": "MODEL_PLACEHOLDER_M400",
  "claude-opus-5-5-low": "MODEL_PLACEHOLDER_M400",
  "claude-opus-5-5-medium": "MODEL_PLACEHOLDER_M401",
  "claude-opus-5-5-high": "MODEL_PLACEHOLDER_M402",
  "claude-sonnet-5-5": "MODEL_PLACEHOLDER_M403",
  "claude-sonnet-5-5-low": "MODEL_PLACEHOLDER_M403",
  "claude-sonnet-5-5-medium": "MODEL_PLACEHOLDER_M404",
  "claude-sonnet-5-5-high": "MODEL_PLACEHOLDER_M405",
  // Gemini 3.8 Flash
  "gemini-3.8-flash": "MODEL_PLACEHOLDER_M318",
  "gemini-3.8-flash-high": "MODEL_PLACEHOLDER_M318",
  "gemini-3.8-flash-medium": "MODEL_PLACEHOLDER_M319",
  "gemini-3.8-flash-low": "MODEL_PLACEHOLDER_M320",
  "gemini-3.8-flash-tiered": "MODEL_PLACEHOLDER_M322",
  // Gemini 3.7 Flash
  "gemini-3.7-flash": "MODEL_PLACEHOLDER_M298",
  "gemini-3.7-flash-high": "MODEL_PLACEHOLDER_M298",
  "gemini-3.7-flash-medium": "MODEL_PLACEHOLDER_M299",
  "gemini-3.7-flash-low": "MODEL_PLACEHOLDER_M300",
  "gemini-3.7-flash-tiered": "MODEL_PLACEHOLDER_M301",
  // Gemini 3.6 Flash
  "gemini-3.6-flash": "MODEL_PLACEHOLDER_M71",
  "gemini-3.6-flash-high": "MODEL_PLACEHOLDER_M71",
  "gemini-3.6-flash-medium": "MODEL_PLACEHOLDER_M72",
  "gemini-3.6-flash-low": "MODEL_PLACEHOLDER_M73",
  "gemini-3.6-flash-tiered": "MODEL_PLACEHOLDER_M196",
  // Gemini 3.5 Flash
  "gemini-3.5-flash": "MODEL_PLACEHOLDER_M20",
  "gemini-3.5-flash-extra-low": "MODEL_PLACEHOLDER_M187",
  "gemini-3.5-flash-low": "MODEL_PLACEHOLDER_M20",
  "gemini-3-flash-agent": "MODEL_PLACEHOLDER_M84",
  // Gemini 3.1 Pro
  "gemini-3.1-pro": "MODEL_PLACEHOLDER_M36",
  "gemini-3.1-pro-low": "MODEL_PLACEHOLDER_M36",
  "gemini-3.1-pro-high": "MODEL_PLACEHOLDER_M37",
  "gemini-pro-agent": "MODEL_PLACEHOLDER_M16",
  // Claude
  "claude-sonnet-4-6": "MODEL_PLACEHOLDER_M35",
  "claude-opus-4-6": "MODEL_PLACEHOLDER_M26",
  "claude-opus-4-6-thinking": "MODEL_PLACEHOLDER_M26",
  // GPT-OSS
  "gpt-oss-120b": "MODEL_OPENAI_GPT_OSS_120B_MEDIUM",
  "gpt-oss-120b-medium": "MODEL_OPENAI_GPT_OSS_120B_MEDIUM",
};

const modelEnumCache = new Map<string, string>();

/** Register dynamically discovered model enum (e.g. from fetchAvailableModels). */
export function registerModelEnum(wireModelId: string, modelEnum: string): void {
  if (wireModelId && modelEnum) {
    modelEnumCache.set(wireModelId, modelEnum);
  }
}

/** Register batch of discovered model enums from fetchAvailableModels raw models dictionary. */
export function registerDiscoveredModelEnums(
  models: Record<string, { model?: unknown }> | undefined,
): void {
  if (!models) return;
  for (const [wireId, info] of Object.entries(models)) {
    if (typeof info?.model === "string" && info.model) {
      modelEnumCache.set(wireId, info.model);
    }
  }
}

/** Get model_enum label for a given wire model id (dynamic cache first, then static fallback). */
export function getModelEnum(wireModelId: string): string | undefined {
  const direct = modelEnumCache.get(wireModelId) || ANTIGRAVITY_MODEL_ENUM[wireModelId];
  if (direct) return direct;

  // Runtime overrides may name a public/base model while discovery only returned
  // an enum for its selected runtime variant (for example `-low`).
  const routed = getAntigravityRequestModelId(wireModelId, undefined);
  return modelEnumCache.get(routed) || ANTIGRAVITY_MODEL_ENUM[routed];
}

/** Return a serializable snapshot of model enums learned from discovery. */
export function snapshotDynamicModelEnums(): Record<string, string> {
  return Object.fromEntries(modelEnumCache);
}

/** Replace dynamically learned model enums with a previously persisted snapshot. */
export function restoreDynamicModelEnums(modelEnums: Record<string, string>): void {
  modelEnumCache.clear();
  for (const [wireModelId, modelEnum] of Object.entries(modelEnums)) {
    if (wireModelId && modelEnum) modelEnumCache.set(wireModelId, modelEnum);
  }
}

export function clearModelEnumCache(): void {
  modelEnumCache.clear();
}

export function getThinkingConfig(
  modelId: string,
  effort: string | undefined,
): ThinkingWire | undefined {
  if (modelId.startsWith("claude-")) {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    return { includeThoughts: true, thinkingBudget: 1024 };
  }
  if (modelId.startsWith("gpt-oss-")) {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    return { includeThoughts: true, thinkingBudget: 8192 };
  }
  if (modelId.startsWith("gemini-3.5-flash") || modelId === "gemini-3-flash-agent") {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    const thinkingBudget =
      effort === "high" || effort === "xhigh" ? 10_000 : effort === "medium" ? 4_000 : 1_000;
    return { includeThoughts: true, thinkingBudget };
  }
  if (modelId.startsWith("gemini-3.1-pro") || modelId === "gemini-pro-agent") {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    return {
      includeThoughts: true,
      thinkingBudget: effort === "high" || effort === "xhigh" ? 10_001 : 1_001,
    };
  }
  // Gemini 4 Argon rejects thinkingBudget 0 and any budget under 1000 (#93).
  if (modelId.includes("argon") || modelId.startsWith("gemini-4")) {
    if (!effort || effort === "off") return undefined;
    const thinkingBudget =
      effort === "high" || effort === "xhigh" ? -1 : effort === "medium" ? 4_000 : 1_000;
    return { includeThoughts: true, thinkingBudget };
  }
  if (modelId.startsWith("gemini-")) {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    const thinkingBudget =
      effort === "high" || effort === "xhigh" ? -1 : effort === "medium" ? 4_000 : 1_000;
    return { includeThoughts: true, thinkingBudget };
  }
  return undefined;
}
