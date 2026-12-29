import type { EffectiveModelParams, ModelParamsOverride, ModelRecord } from "./types.ts";

export const DEFAULT_CONTEXT_WINDOW = 32768;
export const DEFAULT_MAX_OUTPUT = 4096;

export interface KnownModelInfo {
  contextWindow: number;
  maxOutput: number;
  images: boolean;
  reasoning: boolean;
  inputCost: number;
  outputCost: number;
}

/**
 * Known-model metadata used for conservative defaults. Entries are matched by
 * exact model ID (case-insensitive); no fuzzy matching is attempted.
 * Prices are USD per million tokens.
 */
const KNOWN_MODELS: Record<string, KnownModelInfo> = {
  "gpt-5": {
    contextWindow: 400000,
    maxOutput: 128000,
    images: true,
    reasoning: true,
    inputCost: 1.25,
    outputCost: 10,
  },
  "gpt-5-mini": {
    contextWindow: 400000,
    maxOutput: 128000,
    images: true,
    reasoning: true,
    inputCost: 0.25,
    outputCost: 2,
  },
  "gpt-5-nano": {
    contextWindow: 400000,
    maxOutput: 128000,
    images: true,
    reasoning: true,
    inputCost: 0.05,
    outputCost: 0.4,
  },
  "gpt-4.1": {
    contextWindow: 1047576,
    maxOutput: 32768,
    images: true,
    reasoning: false,
    inputCost: 2,
    outputCost: 8,
  },
  "gpt-4.1-mini": {
    contextWindow: 1047576,
    maxOutput: 32768,
    images: true,
    reasoning: false,
    inputCost: 0.4,
    outputCost: 1.6,
  },
  "gpt-4.1-nano": {
    contextWindow: 1047576,
    maxOutput: 32768,
    images: true,
    reasoning: false,
    inputCost: 0.1,
    outputCost: 0.4,
  },
  "gpt-4o": {
    contextWindow: 128000,
    maxOutput: 16384,
    images: true,
    reasoning: false,
    inputCost: 2.5,
    outputCost: 10,
  },
  "gpt-4o-mini": {
    contextWindow: 128000,
    maxOutput: 16384,
    images: true,
    reasoning: false,
    inputCost: 0.15,
    outputCost: 0.6,
  },
  o3: {
    contextWindow: 200000,
    maxOutput: 100000,
    images: true,
    reasoning: true,
    inputCost: 2,
    outputCost: 8,
  },
  "o4-mini": {
    contextWindow: 200000,
    maxOutput: 100000,
    images: true,
    reasoning: true,
    inputCost: 1.1,
    outputCost: 4.4,
  },
  "claude-sonnet-4": {
    contextWindow: 200000,
    maxOutput: 64000,
    images: true,
    reasoning: true,
    inputCost: 3,
    outputCost: 15,
  },
  "claude-sonnet-4-20250514": {
    contextWindow: 200000,
    maxOutput: 64000,
    images: true,
    reasoning: true,
    inputCost: 3,
    outputCost: 15,
  },
  "claude-sonnet-4-5": {
    contextWindow: 200000,
    maxOutput: 64000,
    images: true,
    reasoning: true,
    inputCost: 3,
    outputCost: 15,
  },
  "claude-opus-4": {
    contextWindow: 200000,
    maxOutput: 32000,
    images: true,
    reasoning: true,
    inputCost: 15,
    outputCost: 75,
  },
  "claude-3-5-haiku": {
    contextWindow: 200000,
    maxOutput: 8192,
    images: true,
    reasoning: false,
    inputCost: 0.8,
    outputCost: 4,
  },
  "claude-3-7-sonnet": {
    contextWindow: 200000,
    maxOutput: 64000,
    images: true,
    reasoning: true,
    inputCost: 3,
    outputCost: 15,
  },
  "gemini-2.5-pro": {
    contextWindow: 1048576,
    maxOutput: 65536,
    images: true,
    reasoning: true,
    inputCost: 1.25,
    outputCost: 10,
  },
  "gemini-2.5-flash": {
    contextWindow: 1048576,
    maxOutput: 65536,
    images: true,
    reasoning: true,
    inputCost: 0.3,
    outputCost: 2.5,
  },
  "gemini-2.0-flash": {
    contextWindow: 1048576,
    maxOutput: 8192,
    images: true,
    reasoning: false,
    inputCost: 0.1,
    outputCost: 0.4,
  },
};

export function knownModelInfo(id: string): KnownModelInfo | undefined {
  return KNOWN_MODELS[id.trim().toLowerCase()];
}

export function defaultParamsFor(id: string): EffectiveModelParams {
  const known = knownModelInfo(id);
  if (!known) {
    return {
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutput: DEFAULT_MAX_OUTPUT,
      images: false,
      reasoning: false,
      inputCost: undefined,
      outputCost: undefined,
    };
  }
  return {
    contextWindow: known.contextWindow,
    maxOutput: known.maxOutput,
    images: known.images,
    reasoning: known.reasoning,
    inputCost: known.inputCost,
    outputCost: known.outputCost,
  };
}

export function resolveModelParams(
  id: string,
  overrides: ModelParamsOverride | undefined,
): EffectiveModelParams {
  const base = defaultParamsFor(id);
  if (!overrides) return base;
  const inputCost =
    overrides.inputCost === null
      ? undefined
      : overrides.inputCost !== undefined
        ? overrides.inputCost
        : base.inputCost;
  const outputCost =
    overrides.outputCost === null
      ? undefined
      : overrides.outputCost !== undefined
        ? overrides.outputCost
        : base.outputCost;
  return {
    contextWindow: overrides.contextWindow ?? base.contextWindow,
    maxOutput: overrides.maxOutput ?? base.maxOutput,
    images: overrides.images ?? base.images,
    reasoning: overrides.reasoning ?? base.reasoning,
    inputCost,
    outputCost,
  };
}

export interface ModelParamInput {
  contextWindow: number;
  maxOutput: number;
  images: boolean;
  reasoning: boolean;
  inputCost?: number;
  outputCost?: number;
}

export function validateModelParamInput(input: ModelParamInput): string | undefined {
  if (!Number.isSafeInteger(input.contextWindow) || input.contextWindow <= 0) {
    return "上下文窗口必须为正整数";
  }
  if (!Number.isSafeInteger(input.maxOutput) || input.maxOutput <= 0) {
    return "最大输出 Token 必须为正整数";
  }
  if (input.maxOutput > input.contextWindow) {
    return "最大输出不能超过上下文窗口";
  }
  if (input.inputCost !== undefined) {
    if (!Number.isFinite(input.inputCost) || input.inputCost < 0) return "输入价格不得为负";
  }
  if (input.outputCost !== undefined) {
    if (!Number.isFinite(input.outputCost) || input.outputCost < 0) return "输出价格不得为负";
  }
  if (typeof input.images !== "boolean" || typeof input.reasoning !== "boolean") {
    return "模型能力参数无效";
  }
  return undefined;
}

/**
 * Derive the minimal override object from a submitted parameter form. Fields
 * equal to their previous effective value keep the previous override state;
 * fields changed back to the automatic default drop their override.
 */
export function buildModelOverrideForSave(
  id: string,
  existing: ModelRecord | undefined,
  input: ModelParamInput,
): ModelParamsOverride {
  const base = resolveModelParams(id, undefined);
  const previous = existing ? resolveModelParams(id, existing.params) : base;
  const override: ModelParamsOverride = {};

  if (input.contextWindow === previous.contextWindow) {
    if (existing?.params.contextWindow !== undefined) override.contextWindow = existing.params.contextWindow;
  } else if (input.contextWindow !== base.contextWindow) {
    override.contextWindow = input.contextWindow;
  }

  if (input.maxOutput === previous.maxOutput) {
    if (existing?.params.maxOutput !== undefined) override.maxOutput = existing.params.maxOutput;
  } else if (input.maxOutput !== base.maxOutput) {
    override.maxOutput = input.maxOutput;
  }

  if (input.images === previous.images) {
    if (existing?.params.images !== undefined) override.images = existing.params.images;
  } else if (input.images !== base.images) {
    override.images = input.images;
  }

  if (input.reasoning === previous.reasoning) {
    if (existing?.params.reasoning !== undefined) override.reasoning = existing.params.reasoning;
  } else if (input.reasoning !== base.reasoning) {
    override.reasoning = input.reasoning;
  }

  if (input.inputCost === previous.inputCost) {
    if (existing?.params.inputCost !== undefined) override.inputCost = existing.params.inputCost;
  } else if (input.inputCost !== base.inputCost) {
    override.inputCost = input.inputCost === undefined ? null : input.inputCost;
  }

  if (input.outputCost === previous.outputCost) {
    if (existing?.params.outputCost !== undefined) override.outputCost = existing.params.outputCost;
  } else if (input.outputCost !== base.outputCost) {
    override.outputCost = input.outputCost === undefined ? null : input.outputCost;
  }

  return override;
}

export function formatPrice(price: number | undefined): string {
  if (price === undefined) return "未知";
  return `$${formatNumber(price)} / 百万 Token`;
}

export function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

export function hasAnyOverride(params: ModelParamsOverride): boolean {
  return (
    params.contextWindow !== undefined ||
    params.maxOutput !== undefined ||
    params.images !== undefined ||
    params.reasoning !== undefined ||
    params.inputCost !== undefined ||
    params.outputCost !== undefined
  );
}

export function cloneParams(params: ModelParamsOverride): ModelParamsOverride {
  return { ...params };
}
