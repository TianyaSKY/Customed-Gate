import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { ProviderDraft } from "../src/core/service.ts";
import { createModelLookup } from "../src/core/catalog.ts";
import { resolveModelParams } from "../src/core/knownModels.ts";
import { json, makeServiceEnv, createProviderViaService, startMockServer } from "./helpers.ts";

function modelsServer(initialIds: string[]) {
  const state = {
    ids: [...initialIds],
    status: 200,
    chatStatus: 200,
    chatRequests: [] as string[],
    modelRequests: 0,
  };
  return { state };
}

async function startModelsServer(ids: string[]) {
  const { state } = modelsServer(ids);
  const server = await startMockServer((req, res, body) => {
    if (req.url?.endsWith("/models")) {
      state.modelRequests += 1;
      if (state.status !== 200) {
        json(res, state.status, { error: { message: "failure" } });
        return;
      }
      json(res, 200, { data: state.ids.map((id) => ({ id })) });
      return;
    }
    if (req.url?.endsWith("/chat/completions") || req.url?.endsWith("/responses")) {
      state.chatRequests.push(body);
      if (state.chatStatus !== 200) {
        json(res, state.chatStatus, { error: { message: "chat failure" } });
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "OK" } }],
        output: [{ type: "message", content: [] }],
      });
      return;
    }
    json(res, 404, { error: { message: "not found" } });
  });
  return { server, state };
}

test("add: validates, fetches list without chat, persists state and secrets separately", async () => {
  const { server, state } = await startModelsServer(["gpt-4o", "custom-one"]);
  try {
    const env = await makeServiceEnv();
    const draft: ProviderDraft = {
      name: " 主站 ",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/relay/v1`,
      apiKey: "sk-secret-1234567890",
      headers: [{ slot: "h1", name: "X-Client", value: "hdr-sensitive-value" }],
      manual: false,
    };
    const prep = await env.service.prepareDraft(draft);
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    assert.equal(prep.prepared.normalized.name, "主站");
    assert.equal(prep.prepared.renameOnly, false);
    assert.equal(prep.prepared.needsNetwork, true);
    assert.equal(state.chatRequests.length, 0);
    const fetched = await env.service.fetchModels(prep.prepared);
    assert.equal(fetched.ok, true);
    if (!fetched.ok) return;
    assert.deepEqual(fetched.value, [{ id: "gpt-4o" }, { id: "custom-one" }]);
    assert.equal(state.chatRequests.length, 0);
    assert.equal(server.requests[0].headers["x-client"], "hdr-sensitive-value");

    const committed = await env.service.commitAdd(prep.prepared, { remoteModels: fetched.value });
    assert.equal(committed.ok, true);
    if (!committed.ok) return;
    const provider = committed.provider;
    assert.match(provider.id, /^customed-gate-/);
    assert.equal(provider.models.length, 2);
    assert.equal(provider.models.every((m) => m.enabled && !m.manual), true);
    assert.deepEqual(provider.headers, [{ name: "X-Client", slot: "h1" }]);
    assert.equal(env.secrets.apiKeys.get(provider.id), "sk-secret-1234567890");
    assert.equal(env.secrets.headerValues.get(`${provider.id}\u0000h1`), "hdr-sensitive-value");
    assert.equal(env.runtime.getCurrentModel(), undefined);
    assert.equal(env.runtime.applied.length, 1);
    const raw = await readFile(env.store.filePath, "utf8");
    assert.equal(raw.includes("sk-secret"), false);
    assert.equal(raw.includes("hdr-sensitive-value"), false);
    assert.equal(raw.includes("X-Client"), true);
    assert.equal(await env.service.getMaskedKey(provider.id), "••••••••7890");

    // Rename in state does not lose models/params; state file still has no secrets.
    const loaded = await env.store.load();
    assert.equal(loaded.providers[0].name, "主站");
    assert.equal(loaded.providers[0].models.length, 2);
  } finally {
    await server.close();
  }
});

test("add validation: names, URLs, API keys, headers and duplicates", async () => {
  const env = await makeServiceEnv();
  const base: ProviderDraft = {
    name: "主站",
    protocol: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-test-1234",
    headers: [],
    manual: false,
  };
  assert.equal((await env.service.prepareDraft({ ...base, name: "   " })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, apiKey: "" })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, baseUrl: "ftp://x" })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, baseUrl: "https://u:p@x/v1" })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, headers: [{ slot: "h1", name: "Bad Name", value: "v" }] })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, headers: [{ slot: "h1", name: "X-A", value: "v" }, { slot: "h2", name: "x-a", value: "v" }] })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, headers: [{ slot: "h1", name: "X-A", value: "" }] })).ok, false);
  assert.equal((await env.service.prepareDraft({ ...base, headers: [{ slot: "h1", name: "X-A", value: null }] })).ok, false);

  const okPrep = await env.service.prepareDraft(base);
  assert.equal(okPrep.ok, true);
  if (okPrep.ok) {
    const committed = await env.service.commitAdd(okPrep.prepared, { manualOverride: true });
    assert.equal(committed.ok, true);
    const dup = await env.service.prepareDraft({ ...base, name: "主站" });
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.field, "name");
  }
});

test("add failure paths: auth rejection, transient failure and 404 manual fallback leave no residue", async () => {
  const { server, state } = await startModelsServer(["gpt-4o"]);
  try {
    state.status = 401;
    const env = await makeServiceEnv();
    const draft: ProviderDraft = {
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: "sk-bad-key-1234",
      headers: [],
      manual: false,
    };
    const prep = await env.service.prepareDraft(draft);
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    const fetched = await env.service.fetchModels(prep.prepared);
    assert.equal(fetched.ok, false);
    if (!fetched.ok) {
      assert.equal(fetched.kind, "auth");
      assert.match(fetched.message, /认证被拒绝/);
    }
    // Caller should not commit after failure; service also refuses non-manual add without list.
    const noList = await env.service.commitAdd(prep.prepared);
    assert.equal(noList.ok, false);
    assert.equal(env.service.getProviders().length, 0);
    assert.equal(env.secrets.apiKeys.size, 0);
    assert.equal((await env.store.load()).providers.length, 0);

    state.status = 404;
    const res404 = await env.service.fetchModels(prep.prepared);
    assert.equal(res404.ok, false);
    if (!res404.ok) assert.equal(res404.kind, "unsupported");
    // Manual fallback explicitly confirmed by UI/user.
    const manual = await env.service.commitAdd(prep.prepared, { manualOverride: true });
    assert.equal(manual.ok, true);
    if (manual.ok) {
      assert.equal(manual.provider.manual, true);
      assert.equal(manual.provider.models.length, 0);
      assert.equal(env.secrets.apiKeys.get(manual.provider.id), "sk-bad-key-1234");
    }

    state.status = 200;
    const env2 = await makeServiceEnv();
    const prep2 = await env2.service.prepareDraft({ ...draft, name: "第二", manual: true });
    assert.equal(prep2.ok, true);
    if (prep2.ok) {
      const manualAdd = await env2.service.commitAdd(prep2.prepared);
      assert.equal(manualAdd.ok, true);
      if (manualAdd.ok) {
        assert.equal(manualAdd.provider.manual, true);
        assert.equal(manualAdd.provider.models.length, 0);
      }
    }
  } finally {
    await server.close();
  }
});

test("model metadata updates independently of IDs, host defaults and manual overrides", async () => {
  let limit = 65536;
  let fail = false;
  const server = await startMockServer((_req, res) => {
    json(res, fail ? 500 : 200, {
      data: [{ id: "relay-chat", context_length: limit, images: false, pricing: { prompt: "0.00000015" } }],
    });
  });
  try {
    const env = await makeServiceEnv();
    env.runtime.lookupModel = createModelLookup(() => [
      { id: "relay-chat", provider: "native", contextWindow: 128000, maxTokens: 8192,
        input: ["text", "image"], reasoning: true, cost: { input: 1, output: 3 } },
    ]);
    const { providerId } = await createProviderViaService(env, server.baseUrl);
    const current = () => env.service.getProvider(providerId)!.models[0];
    const effective = env.service.effectiveParams(current());
    assert.deepEqual(effective, {
      contextWindow: 65536, maxOutput: 8192, images: false, reasoning: true, inputCost: 0.15, outputCost: 3,
    });
    const save = await env.service.saveManualModel(providerId, {
      ...effective, id: "relay-chat", editing: true, reasoning: false, outputCost: undefined,
    });
    assert.equal(save.ok, true);
    assert.deepEqual(current().params, { reasoning: false, outputCost: null });
    limit = 4096;
    const update = await env.service.updateProviderModels(providerId);
    assert.equal(update.status, "updated");
    const reloaded = (await env.store.load()).providers[0].models[0];
    assert.deepEqual(env.service.effectiveParams(reloaded), {
      contextWindow: 4096, maxOutput: 4096, images: false, reasoning: false, inputCost: 0.15, outputCost: undefined,
    });
    assert.equal((await env.service.updateProviderModels(providerId)).status, "unchanged");
    fail = true;
    limit = 2048;
    assert.equal((await env.service.updateProviderModels(providerId)).status, "failed");
    assert.deepEqual(current(), reloaded);
  } finally {
    await server.close();
  }
});

test("catalog uses exact chat IDs, prefers publishers and discards disputed fields", async () => {
  const env = await makeServiceEnv();
  env.runtime.lookupModel = createModelLookup(() => [
    { id: "gemini-test", provider: "relay", contextWindow: 100000, reasoning: false },
    { id: "gemini-test", provider: "google", contextWindow: 1048576, reasoning: true },
    { id: "vendor/chat:free", provider: "a", contextWindow: 64000, maxTokens: 8192, reasoning: false },
    { id: "vendor/chat:free", provider: "b", contextWindow: 64000, maxTokens: 16384, reasoning: true },
    { id: "vendor/chat:free", provider: "c", kind: "embedding", contextWindow: 1024 },
  ]);
  const gemini = env.service.effectiveParams({ id: "gemini-test" });
  assert.equal(gemini.contextWindow, 1048576);
  assert.equal(gemini.reasoning, true);
  const qualified = env.service.effectiveParams({ id: "Vendor/Chat:free" });
  assert.equal(qualified.contextWindow, 64000);
  assert.equal(qualified.maxOutput, 4096);
  assert.equal(qualified.reasoning, false);
  assert.equal(env.service.effectiveParams({ id: "vendor/chat" }).contextWindow, 32768);
  assert.equal(env.service.effectiveParams({ id: "chat:free" }).contextWindow, 32768);
});

test("edit rename-only preserves credentials and models without network request", async () => {
  const { server, state } = await startModelsServer(["gpt-4o", "o4-mini"]);
  try {
    const env = await makeServiceEnv();
    const { providerId } = await createProviderViaService(env, server.baseUrl, {
      headers: [{ slot: "h1", name: "X-Client", value: "hdr-value-123" }],
    });
    // Add parameter override to verify preservation.
    const saved = await env.service.saveManualModel(providerId, {
      id: "o4-mini",
      editing: true,
      contextWindow: 123456,
      maxOutput: 4096,
      images: false,
      reasoning: false,
      inputCost: 9.5,
      outputCost: 19,
    });
    assert.equal(saved.ok, true);
    const before = state.modelRequests;
    const prep = await env.service.prepareDraft({
      id: providerId,
      name: "主站改名",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: "",
      headers: [{ slot: "h1", name: "X-Client", value: null }],
      manual: false,
    });
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    assert.equal(prep.prepared.renameOnly, true);
    assert.equal(prep.prepared.needsNetwork, false);
    assert.equal(prep.prepared.needsUrlCredentialConfirm, false);
    const committed = await env.service.commitEdit(prep.prepared);
    assert.equal(committed.ok, true);
    assert.equal(state.modelRequests, before);
    const provider = env.service.getProvider(providerId)!;
    assert.equal(provider.name, "主站改名");
    assert.equal(provider.models.length, 2);
    const model = provider.models.find((m) => m.id === "o4-mini")!;
    const eff = resolveModelParams(model.id, model.params);
    assert.equal(eff.contextWindow, 123456);
    assert.equal(eff.inputCost, 9.5);
    assert.equal(env.secrets.apiKeys.get(providerId), "sk-test-1234567890");
    assert.equal(env.secrets.headerValues.get(`${providerId}\u0000h1`), "hdr-value-123");
  } finally {
    await server.close();
  }
});

test("edit URL change requires confirmation metadata and uses preserved credentials only when fetched", async () => {
  const oldSrv = await startModelsServer(["gpt-4o"]);
  const newSrv = await startModelsServer(["gpt-4o", "new-model"]);
  try {
    const env = await makeServiceEnv();
    const { providerId } = await createProviderViaService(env, oldSrv.server.baseUrl, {
      headers: [{ slot: "h1", name: "X-Client", value: "old-header-secret" }],
    });
    const prep = await env.service.prepareDraft({
      id: providerId,
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${newSrv.server.baseUrl}/v2`,
      apiKey: "",
      headers: [{ slot: "h1", name: "X-Client", value: null }],
      manual: false,
    });
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    assert.equal(prep.prepared.renameOnly, false);
    assert.equal(prep.prepared.urlChanged, true);
    assert.equal(prep.prepared.needsUrlCredentialConfirm, true);
    assert.equal(prep.prepared.reuseKeyOnUrlChange, true);
    assert.equal(prep.prepared.reusedHeaderCountOnUrlChange, 1);
    assert.equal(prep.prepared.requiresHttpRiskConfirmation, false);
    // Preparing alone must not send any request to the new address.
    assert.equal(newSrv.server.requests.length, 0);
    const fetched = await env.service.fetchModels(prep.prepared);
    assert.equal(fetched.ok, true);
    assert.equal(newSrv.server.requests.length, 1);
    assert.equal(newSrv.server.requests[0].headers.authorization, "Bearer sk-test-1234567890");
    assert.equal(newSrv.server.requests[0].headers["x-client"], "old-header-secret");
    assert.equal(oldSrv.server.requests.length, 1);
    const committed = await env.service.commitEdit(prep.prepared, { remoteModels: fetched.ok ? fetched.value : [] });
    assert.equal(committed.ok, true);
    const provider = env.service.getProvider(providerId)!;
    assert.equal(provider.baseUrl, `${newSrv.server.baseUrl}/v2`);
    assert.deepEqual(provider.models.map((m) => m.id), ["gpt-4o", "new-model"]);
  } finally {
    await oldSrv.server.close();
    await newSrv.server.close();
  }
});

test("edit validation failure keeps old config, credentials and models; manual 404 switch preserves models", async () => {
  const serverInfo = await startModelsServer(["gpt-4o", "o4-mini"]);
  const { server, state } = serverInfo;
  try {
    const env = await makeServiceEnv();
    const { providerId } = await createProviderViaService(env, server.baseUrl);
    const beforeProvider = JSON.stringify(env.service.getProvider(providerId));
    const beforeSecrets = JSON.stringify(env.secrets.snapshot());
    const beforeApplied = env.runtime.applied.length;

    state.status = 401;
    const prep = await env.service.prepareDraft({
      id: providerId,
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: "sk-new-bad-key-9999",
      headers: [],
      manual: false,
    });
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    const fetched = await env.service.fetchModels(prep.prepared);
    assert.equal(fetched.ok, false);
    if (!fetched.ok) assert.equal(fetched.kind, "auth");
    // Nothing was committed; old config/credentials/models still intact.
    assert.equal(JSON.stringify(env.service.getProvider(providerId)), beforeProvider);
    assert.equal(JSON.stringify(env.secrets.snapshot()), beforeSecrets);
    assert.equal(env.runtime.applied.length, beforeApplied);

    state.status = 404;
    const prep2 = await env.service.prepareDraft({
      id: providerId,
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: "sk-new-bad-key-9999",
      headers: [],
      manual: false,
    });
    assert.equal(prep2.ok, true);
    if (!prep2.ok) return;
    const fetch404 = await env.service.fetchModels(prep2.prepared);
    assert.equal(fetch404.ok, false);
    if (!fetch404.ok) assert.equal(fetch404.kind, "unsupported");
    // User explicitly chooses manual mode in edit flow.
    const manualCommit = await env.service.commitEdit(prep2.prepared, { manualOverride: true });
    assert.equal(manualCommit.ok, true);
    if (manualCommit.ok) {
      assert.equal(manualCommit.provider.manual, true);
      assert.deepEqual(manualCommit.provider.models.map((m) => m.id), ["gpt-4o", "o4-mini"]);
      assert.equal(env.secrets.apiKeys.get(providerId), "sk-new-bad-key-9999");
    }
  } finally {
    await server.close();
  }
});

test("delete: blocks current model, removes config/secrets/models, supports last-item empty state", async () => {
  const { server } = await startModelsServer(["gpt-4o"]);
  try {
    const env = await makeServiceEnv();
    const first = await createProviderViaService(env, server.baseUrl, { name: "主站" });
    const second = await createProviderViaService(env, server.baseUrl, { name: "备用", apiKey: "sk-second-9999" });

    env.runtime.current = { providerId: first.providerId, modelId: "gpt-4o" };
    const blocked = await env.service.commitDelete(first.providerId);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(blocked.error, /正在使用中/);
    assert.equal(env.service.getProviders().length, 2);
    assert.ok(env.secrets.apiKeys.has(first.providerId));

    env.runtime.current = { providerId: second.providerId, modelId: "gpt-4o" };
    const deleted = await env.service.commitDelete(first.providerId);
    assert.equal(deleted.ok, true);
    assert.equal(env.service.getProviders().length, 1);
    assert.equal(env.secrets.apiKeys.has(first.providerId), false);
    assert.equal(env.secrets.headerValues.has(`${first.providerId}\u0000h1`), false);
    assert.ok(env.secrets.apiKeys.has(second.providerId));

    env.runtime.current = undefined;
    const deleted2 = await env.service.commitDelete(second.providerId);
    assert.equal(deleted2.ok, true);
    assert.equal(env.service.getProviders().length, 0);
    assert.equal(env.secrets.apiKeys.size, 0);
    const loaded = await env.store.load();
    assert.equal(loaded.providers.length, 0);
  } finally {
    await server.close();
  }
});

test("model management: enable/disable, batch, current model warning, manual add/merge and params", async () => {
  const { server } = await startModelsServer(["gpt-4o", "o4-mini"]);
  try {
    const env = await makeServiceEnv();
    const { providerId } = await createProviderViaService(env, server.baseUrl);
    env.runtime.current = { providerId, modelId: "gpt-4o" };

    const disable = await env.service.setModelEnabled(providerId, "gpt-4o", false);
    assert.equal(disable.ok, true);
    assert.match(disable.warning ?? "", /当前会话模型/);
    assert.equal(env.service.getProvider(providerId)?.models.find((m) => m.id === "gpt-4o")?.enabled, false);
    // disabling keeps model record and params
    assert.equal(env.service.getProvider(providerId)?.models.length, 2);

    const disableAll = await env.service.setAllModelsEnabled(providerId, false);
    assert.equal(disableAll.ok, true);
    assert.match(disableAll.warning ?? "", /当前会话模型/);
    assert.equal(env.service.getProvider(providerId)?.models.every((m) => !m.enabled), true);
    const loaded = await env.store.load();
    assert.equal(loaded.providers[0].models.every((m) => !m.enabled), true);

    const enableAll = await env.service.setAllModelsEnabled(providerId, true);
    assert.equal(enableAll.ok, true);
    assert.equal(env.service.getProvider(providerId)?.models.every((m) => m.enabled), true);

    const manualAdd = await env.service.saveManualModel(providerId, {
      id: "my-model",
      contextWindow: 8192,
      maxOutput: 1024,
      images: false,
      reasoning: true,
      inputCost: 0.5,
      outputCost: undefined,
    });
    assert.equal(manualAdd.ok, true);
    assert.equal(manualAdd.merged, false);
    const added = env.service.getProvider(providerId)?.models.find((m) => m.id === "my-model")!;
    assert.equal(added.manual, true);
    assert.equal(added.enabled, true);
    assert.equal(added.params.reasoning, true);
    assert.equal(added.params.outputCost, undefined);
    const effUnknown = resolveModelParams("my-model", added.params);
    assert.equal(effUnknown.reasoning, true);
    assert.equal(effUnknown.outputCost, undefined);

    // Disable existing synced model and override params. Then manually add same ID:
    // merges to single manual record keeping enabled=false and params.
    await env.service.setModelEnabled(providerId, "o4-mini", false);
    const editParams = await env.service.saveManualModel(providerId, {
      id: "o4-mini",
      editing: true,
      contextWindow: 300000,
      maxOutput: 50000,
      images: false,
      reasoning: true,
      inputCost: 0,
      outputCost: 5,
    });
    assert.equal(editParams.ok, true);
    const merged = await env.service.saveManualModel(providerId, {
      id: "o4-mini",
      contextWindow: 300000,
      maxOutput: 50000,
      images: false,
      reasoning: true,
      inputCost: 0,
      outputCost: 5,
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.merged, true);
    const records = env.service.getProvider(providerId)!.models.filter((m) => m.id === "o4-mini");
    assert.equal(records.length, 1);
    assert.equal(records[0].manual, true);
    assert.equal(records[0].enabled, false);
    assert.equal(records[0].params.contextWindow, 300000);
    assert.equal(records[0].params.outputCost, 5);

    const invalid = await env.service.saveManualModel(providerId, {
      id: "bad",
      contextWindow: 1000,
      maxOutput: 2000,
      images: false,
      reasoning: false,
    });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error ?? "", /最大输出不能超过上下文窗口/);
    const negative = await env.service.saveManualModel(providerId, {
      id: "bad2",
      contextWindow: 1000,
      maxOutput: 100,
      images: false,
      reasoning: false,
      inputCost: -1,
    });
    assert.equal(negative.ok, false);
    assert.match(negative.error ?? "", /不得为负/);
    const emptyId = await env.service.saveManualModel(providerId, {
      id: "  ",
      contextWindow: 1000,
      maxOutput: 100,
      images: false,
      reasoning: false,
    });
    assert.equal(emptyId.ok, false);
  } finally {
    await server.close();
  }
});

test("update: sync adds/removes, preserves manual, failed/empty/incomplete keep old list", async () => {
  const { server, state } = await startModelsServer(["a", "b"]);
  try {
    const env = await makeServiceEnv();
    const { providerId } = await createProviderViaService(env, server.baseUrl);
    // Manual model on same provider and custom params on synced model.
    await env.service.saveManualModel(providerId, {
      id: "manual-only",
      contextWindow: 4096,
      maxOutput: 512,
      images: false,
      reasoning: false,
    });
    const saved = await env.service.saveManualModel(providerId, {
      id: "a",
      editing: true,
      contextWindow: 12345,
      maxOutput: 1000,
      images: false,
      reasoning: false,
    });
    assert.equal(saved.ok, true);
    await env.service.setModelEnabled(providerId, "a", false);

    // Update: b stays, c added, a (synced) would be removed only if not manual; it is synced here.
    state.ids = ["b", "c", "c"];
    env.runtime.current = { providerId, modelId: "a" };
    const updated = await env.service.updateProviderModels(providerId);
    assert.equal(updated.status, "updated");
    assert.deepEqual(updated.added, ["c"]);
    assert.deepEqual(updated.removed, ["a"]);
    assert.equal(updated.currentModelRemoved, true);
    const provider = env.service.getProvider(providerId)!;
    assert.deepEqual(provider.models.map((m) => m.id).sort(), ["b", "c", "manual-only"]);
    assert.equal(provider.models.find((m) => m.id === "manual-only")?.manual, true);
    assert.equal(env.runtime.current?.modelId, "a", "current model must not be switched silently");

    // Unchanged update.
    const unchanged = await env.service.updateProviderModels(providerId);
    assert.equal(unchanged.status, "unchanged");
    assert.deepEqual(unchanged.added, []);
    assert.deepEqual(unchanged.removed, []);

    // Empty list => failure, models preserved.
    state.ids = [];
    const empty = await env.service.updateProviderModels(providerId);
    assert.equal(empty.status, "failed");
    assert.match(empty.reason ?? "", /空/);
    assert.match(empty.preserved ?? "", /已保留/);
    assert.deepEqual(env.service.getProvider(providerId)!.models.map((m) => m.id).sort(), ["b", "c", "manual-only"]);

    // Auth failure => failure, models preserved.
    state.status = 401;
    const authFail = await env.service.updateProviderModels(providerId);
    assert.equal(authFail.status, "failed");
    assert.match(authFail.reason ?? "", /认证/);
    assert.match(authFail.nextStep ?? "", /API Key/);
    assert.deepEqual(env.service.getProvider(providerId)!.models.map((m) => m.id).sort(), ["b", "c", "manual-only"]);

    // Manual provider is skipped without network request.
    state.status = 200;
    const env2 = await makeServiceEnv();
    const manual = await createProviderViaService(env2, server.baseUrl, { name: "手动", manual: true });
    await env2.service.saveManualModel(manual.providerId, {
      id: "m1",
      contextWindow: 32768,
      maxOutput: 4096,
      images: false,
      reasoning: false,
    });
    const before = state.modelRequests;
    const skipped = await env2.service.updateProviderModels(manual.providerId);
    assert.equal(skipped.status, "skipped");
    assert.equal(state.modelRequests, before);
    assert.equal(env2.service.getProvider(manual.providerId)!.models.length, 1);
  } finally {
    await server.close();
  }
});

test("update all processes providers independently and is idempotent", async () => {
  const server = await startMockServer((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/ok/v1/models")) {
      const stage = (globalThis as any).__stage ?? "initial";
      json(res, 200, { data: [{ id: stage === "initial" ? "old" : "new" }] });
    } else if (url.startsWith("/fail/v1/models")) {
      json(res, 500, { error: "down" });
    } else if (url.startsWith("/same/v1/models")) {
      json(res, 200, { data: [{ id: "same-model" }] });
    } else {
      json(res, 404, { error: "not found" });
    }
  });
  try {
    (globalThis as any).__stage = "initial";
    const env = await makeServiceEnv();
    const ok = await createProviderViaService(env, `${server.baseUrl}/ok`, { name: "变更站" });
    const fail = await createProviderViaService(env, `${server.baseUrl}/same`, { name: "失败站" });
    // switch fail provider to a failing base URL by manual add impossible; create with fail URL initially requires success.
    // Instead mutate server behavior by URL path: create provider against /fail path while returning success once.
    // Simpler: create via state edit is complex; use a server whose failure toggles.
    await env.service.setModelEnabled(fail.providerId, "same-model", true);
    // Make the "failure" provider fail by changing its baseUrl through a serving-like edit is not needed:
    // create a third provider against /ok but switch global stage only affects /ok; use dedicated server behavior below.
    const same = await createProviderViaService(env, `${server.baseUrl}/same`, { name: "无变化站" });
    const manual = await createProviderViaService(env, `${server.baseUrl}/ok`, { name: "手动站", manual: true });
    await env.service.saveManualModel(manual.providerId, {
      id: "m",
      contextWindow: 1000,
      maxOutput: 100,
      images: false,
      reasoning: false,
    });
    // Flip the fail provider's stored baseUrl to a failing path directly in state for the test.
    const state = env.service.getState();
    if (fail.providerId === same.providerId) throw new Error("ids must differ");
    const failProvider = state.providers.find((p) => p.id === fail.providerId)!;
    const patched = {
      ...state,
      providers: state.providers.map((p) =>
        p.id === fail.providerId ? { ...p, baseUrl: `${server.baseUrl}/fail/v1` } : p,
      ),
    };
    (env.service as any).state = patched;
    void failProvider;

    (globalThis as any).__stage = "changed";
    const progress: string[] = [];
    const results = await env.service.updateAllProviders((p) => progress.push(`${p.index}/${p.total}:${p.name}:${p.phase}`));
    const byName = new Map(results.map((r) => [r.name, r]));
    const rOk = byName.get("变更站")!;
    assert.equal(rOk.status, "updated");
    assert.deepEqual(rOk.added, ["new"]);
    assert.deepEqual(rOk.removed, ["old"]);
    const rFail = byName.get("失败站")!;
    assert.equal(rFail.status, "failed");
    assert.match(rFail.reason ?? "", /服务端异常/);
    assert.deepEqual(env.service.getProvider(fail.providerId)!.models.map((m) => m.id), ["same-model"]);
    const rSame = byName.get("无变化站")!;
    assert.equal(rSame.status, "unchanged");
    const rManual = byName.get("手动站")!;
    assert.equal(rManual.status, "skipped");
    assert.equal(env.service.getProvider(manual.providerId)!.models.length, 1);
    assert.equal(ok.providerId !== fail.providerId, true);
    assert.ok(progress.length > 0);

    // Repeat update: no duplicate records, unchanged statuses for stable providers.
    const results2 = await env.service.updateAllProviders();
    const again = new Map(results2.map((r) => [r.name, r]));
    assert.equal(again.get("变更站")!.status, "unchanged");
    const ids = env.service.getProvider(ok.providerId)!.models.map((m) => m.id);
    assert.deepEqual(ids, ["new"]);
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    await server.close();
  }
});

test("test connection sends one minimal chat to selected model and does not change session model", async () => {
  const { server, state } = await startModelsServer(["gpt-4o", "o4-mini"]);
  try {
    const env = await makeServiceEnv();
    const { providerId } = await createProviderViaService(env, server.baseUrl, {
      headers: [{ slot: "h1", name: "X-Client", value: "hdr-val-999" }],
    });
    env.runtime.current = { providerId: "other-provider", modelId: "other" };
    const before = JSON.stringify(env.service.getState());
    const result = await env.service.testProviderModel(providerId, "o4-mini");
    assert.equal(result.ok, true);
    assert.equal(state.chatRequests.length, 1);
    const body = JSON.parse(state.chatRequests[0]);
    assert.equal(body.model, "o4-mini");
    assert.deepEqual(body.messages, [{ role: "user", content: "Reply with OK." }]);
    assert.equal(JSON.stringify(env.service.getState()), before);
    assert.equal(env.runtime.getCurrentModel()?.providerId, "other-provider");

    const disabled = await env.service.setModelEnabled(providerId, "o4-mini", false);
    assert.equal(disabled.ok, true);
    const resDisabled = await env.service.testProviderModel(providerId, "o4-mini");
    assert.equal(resDisabled.ok, false);
    assert.equal(state.chatRequests.length, 1);

    state.chatStatus = 401;
    const resAuth = await env.service.testProviderModel(providerId, "gpt-4o");
    assert.equal(resAuth.ok, false);
    assert.match(resAuth.error ?? "", /认证被拒绝/);

    const shapeServer = await startMockServer((req, res) => {
      if (req.method === "GET") json(res, 200, { data: [{ id: "gpt-4o" }] });
      else json(res, 200, { error: { message: "quota" } });
    });
    try {
      const env2 = await makeServiceEnv();
      const { providerId: pid2 } = await createProviderViaService(env2, shapeServer.baseUrl);
      const badShape = await env2.service.testProviderModel(pid2, "gpt-4o");
      assert.equal(badShape.ok, false);
      assert.match(badShape.error ?? "", /错误/);
    } finally {
      await shapeServer.close();
    }
  } finally {
    await server.close();
  }
});

test("missing credentials fail closed without borrowing other providers or hosts", async () => {
  const { server } = await startModelsServer(["gpt-4o"]);
  try {
    const dir = await (await import("./helpers.ts")).makeTempDir();
    const ompEnv = await makeServiceEnv({ host: "omp", agentDir: dir });
    const piEnv = await makeServiceEnv({ host: "pi", agentDir: dir });
    const omp = await createProviderViaService(ompEnv, server.baseUrl, { name: "主站" });
    // Pi is isolated: no providers even with same agentDir.
    assert.equal(piEnv.service.getProviders().length, 0);

    // Simulate missing credential only in Pi environment? Add same-name config manually to Pi
    // by creating provider then deleting its secret.
    const pi = await createProviderViaService(piEnv, server.baseUrl, { name: "主站", apiKey: "sk-pi-different-0000" });
    assert.equal(ompEnv.secrets.apiKeys.get(omp.providerId), "sk-test-1234567890");
    assert.equal(piEnv.secrets.apiKeys.get(pi.providerId), "sk-pi-different-0000");

    piEnv.secrets.apiKeys.delete(pi.providerId);
    assert.equal(await piEnv.service.getMaskedKey(pi.providerId), "未设置");
    const update = await piEnv.service.updateProviderModels(pi.providerId);
    assert.equal(update.status, "failed");
    assert.match(update.reason ?? "", /未找到/);
    assert.deepEqual(piEnv.service.getProvider(pi.providerId)!.models.map((m) => m.id), ["gpt-4o"]);
    // Other host still has its credential and can update.
    const ompUpdate = await ompEnv.service.updateProviderModels(omp.providerId);
    assert.equal(ompUpdate.status, "unchanged");
    // Non-rename edit without key fails closed.
    const edit = await piEnv.service.prepareDraft({
      id: pi.providerId,
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v2`,
      apiKey: "",
      headers: [],
      manual: false,
    });
    assert.equal(edit.ok, false);
    if (!edit.ok) assert.equal(edit.field, "apiKey");
  } finally {
    await server.close();
  }
});

test("rollback on host apply failure restores state, secrets and host for add/edit/delete", async () => {
  const { server } = await startModelsServer(["gpt-4o"]);
  try {
    const env = await makeServiceEnv();
    const draft: ProviderDraft = {
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: "sk-rollback-1234",
      headers: [{ slot: "h1", name: "X-Client", value: "rollback-header" }],
      manual: true,
    };
    const prep = await env.service.prepareDraft(draft);
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    env.runtime.failNext = true;
    const failedAdd = await env.service.commitAdd(prep.prepared);
    assert.equal(failedAdd.ok, false);
    assert.match(failedAdd.error ?? "", /已恢复|未保留/);
    assert.equal(env.service.getProviders().length, 0);
    assert.equal(env.secrets.apiKeys.size, 0);
    assert.equal(env.secrets.headerValues.size, 0);
    assert.equal((await env.store.load()).providers.length, 0);

    const created = await env.service.commitAdd(prep.prepared);
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const id = created.provider.id;
    const before = JSON.stringify(env.service.getState());
    const beforeSecrets = JSON.stringify(env.secrets.snapshot());

    // Rename-only apply failure must roll back state.
    const renamePrep = await env.service.prepareDraft({
      id,
      name: "改名",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: "",
      headers: [{ slot: "h1", name: "X-Client", value: null }],
      manual: true,
    });
    assert.equal(renamePrep.ok, true);
    if (!renamePrep.ok) return;
    env.runtime.failNext = true;
    const failedEdit = await env.service.commitEdit(renamePrep.prepared);
    assert.equal(failedEdit.ok, false);
    assert.equal(JSON.stringify(env.service.getState()), before);
    assert.equal(JSON.stringify(env.secrets.snapshot()), beforeSecrets);

    // Edit with new secrets + apply failure must restore old secrets.
    const keyChange = await env.service.prepareDraft({
      id,
      name: "主站",
      protocol: "openai-completions",
      baseUrl: `${server.baseUrl}/v2`,
      apiKey: "sk-new-rollback-9999",
      headers: [{ slot: "h1", name: "X-Client", value: "new-header-val" }],
      manual: true,
    });
    assert.equal(keyChange.ok, true);
    if (!keyChange.ok) return;
    // URL changed + key re-entered + header re-entered: no confirm needed.
    assert.equal(keyChange.prepared.needsUrlCredentialConfirm, false);
    env.runtime.failNext = true;
    const failedKeyEdit = await env.service.commitEdit(keyChange.prepared);
    assert.equal(failedKeyEdit.ok, false);
    assert.equal(JSON.stringify(env.service.getState()), before);
    assert.equal(JSON.stringify(env.secrets.snapshot()), beforeSecrets);

    // Delete apply failure must restore provider and secrets.
    env.runtime.current = undefined;
    env.runtime.failNext = true;
    const failedDelete = await env.service.commitDelete(id);
    assert.equal(failedDelete.ok, false);
    assert.equal(JSON.stringify(env.service.getState()), before);
    assert.equal(JSON.stringify(env.secrets.snapshot()), beforeSecrets);
  } finally {
    await server.close();
  }
});
