import type { EffectiveModelParams } from "./types.ts";

interface CatalogModel {
  provider: string;
  id: string;
  kind?: string;
  type?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly string[];
  reasoning?: boolean;
  cost?: { input?: number; output?: number };
}

export type ModelLookup = (id: string) => Partial<EffectiveModelParams> | undefined;

// Prefer the publisher's own entry over relay-specific limits. Never strip a
// namespace, revision, or route suffix: these can identify different models.
const publishers: Record<string, true> = {
  openai: true, anthropic: true, google: true, deepseek: true, mistral: true, xai: true, qwen: true,
};

function priority(model: CatalogModel): number {
  if (Object.hasOwn(publishers, model.provider) || model.id.startsWith(`${model.provider}/`)) return 2;
  if (model.id.includes("/") && (model.provider === "openrouter" || model.provider === "huggingface")) return 1;
  return 0;
}

function metadata(model: CatalogModel): Partial<EffectiveModelParams> {
  const { contextWindow, maxTokens, input, reasoning, cost } = model;
  const fields: Partial<EffectiveModelParams> = {};
  if (contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0) fields.contextWindow = contextWindow;
  if (maxTokens && Number.isSafeInteger(maxTokens) && maxTokens > 0) fields.maxOutput = maxTokens;
  if (input?.length) fields.images = input.includes("image");
  if (typeof reasoning === "boolean") fields.reasoning = reasoning;
  // Both SDKs also use all-zero costs when the price is unknown.
  if (cost?.input && Number.isFinite(cost.input) && cost.input > 0) fields.inputCost = cost.input;
  if (cost?.output && Number.isFinite(cost.output) && cost.output > 0) fields.outputCost = cost.output;
  return fields;
}

/** Build once on first use, only from bundled models, never Gate's own registrations. */
export function createModelLookup(models: () => Iterable<CatalogModel>): ModelLookup {
  let index: Map<string, CatalogModel[]> | undefined;
  return (id) => {
    if (!id) return undefined;
    if (!index) {
      index = new Map();
      for (const model of models()) {
        if ((model.kind ?? model.type ?? "chat") !== "chat") continue;
        const key = model.id.toLowerCase();
        const matches = index.get(key);
        const rank = matches ? priority(model) - priority(matches[0]) : 1;
        if (!matches || rank > 0) index.set(key, [model]);
        else if (rank === 0) matches.push(model);
      }
    }
    const matches = index.get(id.toLowerCase());
    if (!matches) return undefined;
    const result = metadata(matches[0]);
    // Equally authoritative catalogs may disagree. Only use fields they agree on.
    for (let i = 1; i < matches.length; i++) {
      const other = metadata(matches[i]);
      for (const key of Object.keys(result) as Array<keyof EffectiveModelParams>) {
        if (result[key] !== other[key]) delete result[key];
      }
    }
    return result;
  };
}
