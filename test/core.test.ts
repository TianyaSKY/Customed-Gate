import assert from "node:assert/strict";
import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  buildModelOverrideForSave,
  defaultParamsFor,
  knownModelInfo,
  resolveModelParams,
  validateModelParamInput,
} from "../src/core/knownModels.ts";
import { GateStore, parseState } from "../src/core/store.ts";
import { syncModels } from "../src/core/sync.ts";
import { emptyState, type ModelRecord } from "../src/core/types.ts";
import { maskSecret, parsePrice, parsePositiveInt, visibleWidth, truncateVisible, wrapText } from "../src/core/util.ts";
import { makeTempDir } from "./helpers.ts";

test("known model params and conservative defaults", () => {
  assert.ok(knownModelInfo("gpt-4o"));
  const known = resolveModelParams("gpt-4o", undefined);
  assert.equal(known.contextWindow, 128000);
  assert.equal(known.maxOutput, 16384);
  assert.equal(known.images, true);
  assert.equal(known.reasoning, false);
  assert.equal(known.inputCost, 2.5);
  assert.equal(known.outputCost, 10);

  const unknown = resolveModelParams("acme-private-llm", undefined);
  assert.equal(unknown.contextWindow, 32768);
  assert.equal(unknown.maxOutput, 4096);
  assert.equal(unknown.images, false);
  assert.equal(unknown.reasoning, false);
  assert.equal(unknown.inputCost, undefined);
  assert.equal(unknown.outputCost, undefined);
});

test("model params precedence: explicit > known > default, field independent", () => {
  const resolved = resolveModelParams("gpt-4o", {
    contextWindow: 50000,
    images: false,
    inputCost: null,
    outputCost: 1.5,
  });
  assert.equal(resolved.contextWindow, 50000);
  assert.equal(resolved.maxOutput, 16384);
  assert.equal(resolved.images, false);
  assert.equal(resolved.reasoning, false);
  assert.equal(resolved.inputCost, undefined);
  assert.equal(resolved.outputCost, 1.5);
});

test("model param validation rejects negatives and output > context", () => {
  assert.equal(
    validateModelParamInput({ contextWindow: 1000, maxOutput: 1001, images: false, reasoning: false }),
    "最大输出不能超过上下文窗口",
  );
  assert.ok(validateModelParamInput({ contextWindow: 0, maxOutput: 1, images: false, reasoning: false }));
  assert.ok(validateModelParamInput({ contextWindow: 100, maxOutput: 10, images: false, reasoning: false, inputCost: -1 }));
  assert.ok(validateModelParamInput({ contextWindow: 100, maxOutput: 10, images: false, reasoning: false, outputCost: -0.1 }));
  assert.equal(
    validateModelParamInput({ contextWindow: 100, maxOutput: 10, images: false, reasoning: false, inputCost: 0 }),
    undefined,
  );
  assert.equal(parsePositiveInt("12"), 12);
  assert.equal(parsePositiveInt("1.5"), undefined);
  assert.equal(parsePositiveInt("0"), undefined);
  assert.equal(parsePositiveInt("-3"), undefined);
  assert.equal(parsePrice(""), undefined);
  assert.equal(parsePrice("0"), 0);
  assert.equal(parsePrice("2.5"), 2.5);
  assert.equal(parsePrice("-2"), "negative");
  assert.equal(parsePrice("abc"), "invalid");
});

test("buildModelOverrideForSave keeps explicit values and drops values reset to automatic", () => {
  const existing: ModelRecord = {
    id: "gpt-4o",
    enabled: true,
    manual: false,
    params: { contextWindow: 64000, images: false, inputCost: 1.0 },
  };
  const previous = resolveModelParams(existing.id, existing.params);
  // Submit unchanged effective values: overrides stay.
  const keep = buildModelOverrideForSave(existing.id, existing, {
    contextWindow: previous.contextWindow,
    maxOutput: previous.maxOutput,
    images: previous.images,
    reasoning: previous.reasoning,
    inputCost: previous.inputCost,
    outputCost: previous.outputCost,
  });
  assert.equal(keep.contextWindow, 64000);
  assert.equal(keep.images, false);
  assert.equal(keep.inputCost, 1.0);
  assert.equal(keep.maxOutput, undefined);

  // Reset fields back to known defaults: overrides disappear.
  const reset = buildModelOverrideForSave(existing.id, existing, {
    contextWindow: 128000,
    maxOutput: 16384,
    images: true,
    reasoning: false,
    inputCost: 2.5,
    outputCost: 10,
  });
  assert.deepEqual(reset, {});

  // Clearing a known price marks it explicitly unknown.
  const unknownPrice = buildModelOverrideForSave(existing.id, existing, {
    contextWindow: 64000,
    maxOutput: 16384,
    images: true,
    reasoning: false,
    inputCost: undefined,
    outputCost: 10,
  });
  assert.equal(unknownPrice.inputCost, null);
  assert.equal(unknownPrice.contextWindow, 64000);
});

test("syncModels handles add, keep, remove, manual merge, duplicates and missing manual", () => {
  const local: ModelRecord[] = [
    { id: "keep", enabled: false, manual: false, params: { contextWindow: 5000 } },
    { id: "gone", enabled: true, manual: false, params: {} },
    { id: "manual-keep", enabled: false, manual: true, params: { images: true } },
    { id: "manual-remote", enabled: true, manual: true, params: { maxOutput: 100 } },
  ];
  const result = syncModels(local, ["keep", "new-a", "new-a", "manual-remote", "new-b"]);
  assert.deepEqual(result.added, ["new-a", "new-b"]);
  assert.deepEqual(result.removed, ["gone"]);
  assert.deepEqual(
    result.models.map((m) => m.id),
    ["keep", "manual-keep", "manual-remote", "new-a", "new-b"],
  );
  assert.equal(result.models.length, new Set(result.models.map((m) => m.id)).size);
  assert.equal(result.models.find((m) => m.id === "keep")?.enabled, false);
  assert.equal(result.models.find((m) => m.id === "keep")?.params.contextWindow, 5000);
  const merged = result.models.find((m) => m.id === "manual-remote");
  assert.equal(merged?.manual, true);
  assert.equal(merged?.params.maxOutput, 100);
  assert.equal(result.models.find((m) => m.id === "new-a")?.enabled, true);
  assert.equal(result.models.find((m) => m.id === "new-a")?.manual, false);
});

test("maskSecret shows at most last four chars and never fully shows short secrets", () => {
  assert.equal(maskSecret(undefined), "未设置");
  assert.equal(maskSecret(""), "未设置");
  assert.equal(maskSecret("abcd"), "••••");
  assert.equal(maskSecret("abc"), "••••");
  assert.equal(maskSecret("abcde"), "••••••••bcde");
  assert.equal(maskSecret("sk-1234567890").endsWith("7890"), true);
  assert.equal(maskSecret("sk-1234567890").includes("sk-1234"), false);
});

test("display width utilities handle CJK and ANSI", () => {
  assert.equal(visibleWidth("中文abc"), 7);
  assert.equal(visibleWidth("\x1b[31mred\x1b[39m"), 3);
  assert.equal(truncateVisible("中文abc", 4), "中文");
  assert.equal(truncateVisible("中文abc", 3), "中");
  assert.equal(visibleWidth(truncateVisible("中文abc", 5)), 5);
  assert.deepEqual(wrapText("中文换行测试", 4), ["中文", "换行", "测试"]);
});

test("store persists atomically per host and rejects cross-host state", async () => {
  const dir = await makeTempDir();
  const ompStore = new GateStore(dir, "omp");
  const piStore = new GateStore(dir, "pi");
  assert.notEqual(ompStore.filePath, piStore.filePath);
  assert.equal(ompStore.filePath.includes(path.join("customed-gate", "omp")), true);
  assert.equal(piStore.filePath.includes(path.join("customed-gate", "pi")), true);

  const state = emptyState("omp");
  state.providers.push({
    id: "customed-gate-abc123",
    name: "主站",
    baseUrl: "https://relay.example.com/v1",
    protocol: "openai-completions",
    manual: false,
    headers: [{ name: "X-Client", slot: "h1" }],
    models: [{ id: "gpt-4o", enabled: true, manual: false, params: { contextWindow: 64000 } }],
    createdAt: 1,
    updatedAt: 2,
  });
  await ompStore.save(state);
  const loaded = await ompStore.load();
  assert.deepEqual(loaded, state);
  const raw = await readFile(ompStore.filePath, "utf8");
  assert.equal(raw.includes("sk-"), false);
  assert.equal(raw.includes("secret-value"), false);
  const mode = (await stat(ompStore.filePath)).mode & 0o777;
  assert.equal(mode & 0o077, 0, "state file should not be group/world readable");

  // Pi store stays empty in the same base directory.
  const piState = await piStore.load();
  assert.equal(piState.host, "pi");
  assert.equal(piState.providers.length, 0);

  // Cross-host state is rejected when copied into another host's location.
  await mkdir(piStore.dir, { recursive: true });
  await writeFile(piStore.filePath, raw, "utf8");
  await assert.rejects(() => piStore.load(), /宿主/);

  assert.throws(() => parseState({ version: 1, host: "omp", providers: "bad" }, "omp"));
  await assert.rejects(
    async () => {
      await writeFile(ompStore.filePath, "{bad", "utf8");
      await ompStore.load();
    },
    /损坏/,
  );
});

test("defaultParamsFor returns independent objects", () => {
  const a = defaultParamsFor("unknown-model");
  a.images = true;
  const b = defaultParamsFor("unknown-model");
  assert.equal(b.images, false);
});
