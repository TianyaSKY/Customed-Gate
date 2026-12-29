import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { GateApp, type GateAppResult } from "../src/core/app.ts";
import type { HostRuntime, SecretBackend } from "../src/core/service.ts";
import { GateService } from "../src/core/service.ts";
import { GateStore } from "../src/core/store.ts";
import { makeServiceEnv, makeTempDir, type TestEnv } from "./helpers.ts";

function plain(lines: string[]): string {
  return lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
}

function makeApp(
  env: TestEnv,
  options: {
    initial?: ConstructorParameters<typeof GateApp>[1];
    columns?: number;
    rows?: number;
    loginFlow?: boolean;
  } = {},
) {
  let closed: GateAppResult | undefined;
  let closedCount = 0;
  let renders = 0;
  const columns = options.columns ?? 120;
  const rows = options.rows ?? 32;
  const app = new GateApp(
    {
      hostLabel: "test",
      service: env.service,
      loginFlow: options.loginFlow,
      getSize: () => ({ columns, rows }),
      requestRender: () => {
        renders += 1;
      },
      close: (result) => {
        closed = result;
        closedCount += 1;
      },
    },
    options.initial ?? { type: "home" },
  );
  return {
    app,
    screen: (w = columns, h = rows) => plain(app.renderToLines(w, h)),
    closed: () => closed,
    closedCount: () => closedCount,
    renders: () => renders,
  };
}

async function seedProvider(env: TestEnv, name: string, ids: string[], baseUrl = "https://relay.example.com/v1") {
  const prepared = await env.service.prepareDraft({
    name,
    protocol: "openai-completions",
    baseUrl,
    apiKey: `sk-${name}-secret-9876`,
    headers: [],
    manual: false,
  });
  assert.equal(prepared.ok, true);
  if (!prepared.ok) throw new Error(prepared.error);
  const committed = await env.service.commitAdd(prepared.prepared, { remoteModels: ids.map((id) => ({ id })) });
  assert.equal(committed.ok, true);
  if (!committed.ok) throw new Error(committed.error);
  return committed.provider;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("empty home renders wide and narrow layouts with add entry and no color-only markers", async () => {
  const env = await makeServiceEnv();
  const { app, screen } = makeApp(env);
  const wide = screen(120, 32);
  assert.match(wide, /Customed Gate · 服务商管理/);
  assert.match(wide, /尚未添加服务商/);
  assert.match(wide, /添加服务商  \[Enter \/ A\]/);
  const narrow = screen(64, 24);
  assert.match(narrow, /尚未添加服务商/);
  assert.ok(narrow.split("\n").every((line) => line.length <= 64));
  assert.ok(narrow.includes("Enter/A"));
  app.handleInput("a");
  assert.match(screen(), /添加服务商/);
});

test("Esc returns from a form and exits Gate once per press across terminal protocols", async () => {
  const env = await makeServiceEnv();
  for (const esc of ["\x1b", "\x1b[27u", "\x1b[27;1u", "\x1b[27;1:1u", "\x1b[27;193u", "\x1b[27;1;27~"]) {
    const { app, screen, closedCount } = makeApp(env);
    app.handleInput("\x1b[13u");
    assert.match(screen(), /服务商名称/);
    app.handleInput("\x1b[27;3u"); // Alt+Esc is not Esc.
    app.handleInput("\x1b[200~\x1b[27u\x1b[201~");
    assert.match(screen(), /服务商名称/);
    app.handleInput(esc);
    assert.match(screen(), /尚未添加服务商/, JSON.stringify(esc));
    app.handleInput("\x1b[27;1:2u");
    app.handleInput("\x1b[27;1:3u");
    assert.equal(closedCount(), 0);
    app.handleInput(esc);
    assert.equal(closedCount(), 1, JSON.stringify(esc));
  }
});

test("caret stays inside the focused box after text, including wide and scrolled input", async () => {
  const env = await makeServiceEnv();
  const { app, screen } = makeApp(env, { initial: { type: "add" } });
  assert.match(screen(), /\[▌例如 主站/);
  app.handleInput("主站A");
  assert.match(screen(), /\[主站A▌ +\]/);
  app.handleInput("\x7f");
  assert.match(screen(), /\[主站▌ +\]/);
  app.handleInput("1234567890末尾");
  assert.match(screen(24), /\[…\d+末尾▌ *\]/);
  app.handleInput("\t");
  assert.doesNotMatch(screen(), /▌/);
  app.handleInput("\t");
  assert.match(screen(), /\[▌https:/);
  app.handleInput("\t");
  app.handleInput("secret");
  assert.match(screen(), /\[••••••▌ +\]/);
  assert.doesNotMatch(screen(), /secret|\]▌/);
  app.handleInput("long-secret-value");
  assert.match(screen(20), /\[•+▌\]/);
});

test("shortcut keys are typed into text fields and secrets stay masked", async () => {
  const env = await makeServiceEnv();
  const { app, screen } = makeApp(env, { initial: { type: "add" } });
  for (const ch of "A M U E T D") app.handleInput(ch);
  const filled = screen();
  assert.match(filled, /服务商名称\s+\[A M U E T D/);
  assert.match(filled, /添加服务商/);
  assert.ok(!filled.includes("管理模型"));
  // Move to Base URL then API Key.
  app.handleInput("\t");
  app.handleInput("\t");
  for (const ch of "http://127.0.0.1:1234/v1") app.handleInput(ch);
  app.handleInput("\t");
  const secret = "sk-ui-secret-abcd1234";
  for (const ch of secret) app.handleInput(ch);
  const masked = screen();
  assert.ok(!masked.includes(secret));
  assert.match(masked, /••••/);
  assert.match(masked, /已遮蔽显示/);
  assert.match(masked, /API Key/);
  // Shortcut letters in the key field also stay in the field.
  for (const ch of "A") app.handleInput(ch);
  assert.ok(!screen().includes(secret + "A"));
});

test("models view handles 300 models: search, single toggle, scoped batch actions", async () => {
  const env = await makeServiceEnv();
  const ids = Array.from({ length: 300 }, (_, i) => `model-${String(i).padStart(3, "0")}`);
  const big = await seedProvider(env, "Big", ids);
  const other = await seedProvider(env, "Other", ["other-a", "other-b"]);
  const { app, screen } = makeApp(env);
  app.handleInput("m");
  let text = screen();
  assert.match(text, /Big · 管理模型/);
  assert.match(text, /已启用 300 \/ 300/);
  // Focus search with "/", filter to one model.
  app.handleInput("/");
  for (const ch of "model-299") app.handleInput(ch);
  text = screen();
  assert.match(text, /匹配 1/);
  assert.match(text, /model-299/);
  assert.ok(!text.includes("model-001"));
  // Tab to list, toggle the filtered model off.
  app.handleInput("\t");
  app.handleInput(" ");
  await tick();
  text = screen();
  assert.match(text, /已启用 299 \/ 300/);
  assert.equal(env.service.getProvider(big.id)?.models.find((m) => m.id === "model-299")?.enabled, false);
  // Back to search (shift-tab), clear query with Esc, then Tab twice to actions.
  app.handleInput("\x1b[Z");
  app.handleInput("\x1b");
  app.handleInput("\t");
  app.handleInput("\t");
  app.handleInput("\x1b[C");
  app.handleInput("\r");
  await tick();
  text = screen();
  assert.match(text, /已启用 0 \/ 300/);
  assert.match(text, /全部模型（共 300 个，仅作用于当前服务商）/);
  assert.equal(env.service.getProvider(big.id)?.models.every((m) => !m.enabled), true);
  assert.equal(env.service.getProvider(other.id)?.models.every((m) => m.enabled), true);
  // All enable.
  app.handleInput("\x1b[D");
  app.handleInput("\r");
  await tick();
  text = screen();
  assert.match(text, /已启用 300 \/ 300/);
});

test("model form displays host parameters without pinning automatic prices when saved", async () => {
  const env = await makeServiceEnv();
  env.runtime.lookupModel = (id) => id === "publisher/chat"
    ? { contextWindow: 262144, maxOutput: 65536, inputCost: 0.12345678, reasoning: true }
    : undefined;
  const provider = await seedProvider(env, "Main", ["publisher/chat"]);
  const { app, screen } = makeApp(env);
  app.handleInput("m");
  app.handleInput("\r");
  assert.match(screen(), /262144/);
  assert.match(screen(), /65536/);
  assert.match(screen(), /0\.12345678/);
  app.handleInput("\r");
  await tick();
  assert.match(screen(), /Main · 管理模型/);
  assert.deepEqual(env.service.getProvider(provider.id)!.models[0].params, {});
});

test("delete blocks current provider; cancel modal preserves data; validation and params errors show", async () => {
  const env = await makeServiceEnv();
  const provider = await seedProvider(env, "Main", ["gpt-4o", "custom-model"]);
  env.runtime.current = { providerId: provider.id, modelId: "gpt-4o" };
  const { app, screen } = makeApp(env);
  app.handleInput("d");
  let text = screen();
  assert.match(text, /正在使用中/);
  assert.ok(!text.includes("此操作不可撤销"));
  assert.equal(env.service.getProviders().length, 1);
  env.runtime.current = { providerId: "other-provider", modelId: "x" };
  app.handleInput("d");
  assert.match(screen(), /删除「Main」/);
  app.handleInput("\x1b");
  await tick();
  assert.match(screen(), /已取消删除/);
  assert.equal(env.service.getProviders().length, 1);
  assert.equal(env.service.getProvider(provider.id)?.models.length, 2);
  // Model form rejects output > context and negative price.
  app.handleInput("m");
  assert.match(screen(), /Main · 管理模型/);
  app.handleInput("a");
  assert.match(screen(), /添加模型|模型参数/);
  for (const ch of "gpt-4o") app.handleInput(ch);
  text = screen();
  assert.match(text, /128000/);
  assert.match(text, /16384/);
  // Focus id; Enter submits with auto-filled known defaults and merges manual model.
  app.handleInput("\r");
  await tick();
  text = screen();
  assert.match(text, /已合并同名模型/);
  // Edit existing gpt-4o, make output > context.
  app.handleInput("\r");
  assert.match(screen(), /修改模型|模型参数/);
  app.handleInput("\t"); // output field
  for (const ch of "999999999") app.handleInput(ch);
  app.handleInput("\r");
  assert.match(screen(), /最大输出不能超过上下文窗口/);
  app.handleInput("\x1b");
  assert.equal(env.service.getProvider(provider.id)?.models.length, 2);
});

test("login flow closes with added result and cancel closes without adding", async () => {
  const env = await makeServiceEnv();
  const flow = makeApp(env, { initial: { type: "add" }, loginFlow: true });
  flow.app.handleInput("L");
  flow.app.handleInput("o");
  flow.app.handleInput("\t");
  flow.app.handleInput("\t");
  for (const ch of "http://127.0.0.1:9999/v1") flow.app.handleInput(ch);
  flow.app.handleInput("\t");
  for (const ch of "sk-login-secret-7777") flow.app.handleInput(ch);
  flow.app.handleInput("\t");
  flow.app.handleInput("\t"); // manual mode
  flow.app.handleInput(" ");
  flow.app.handleInput("\t"); // actions
  flow.app.handleInput("\r");
  await tick();
  assert.equal(flow.closed()?.added, true);
  assert.ok(flow.closed()?.providerId);
  assert.equal(env.service.getProviders()[0]?.manual, true);
  assert.equal(env.service.getProviders()[0]?.models.length, 0);

  const env2 = await makeServiceEnv();
  const cancel = makeApp(env2, { initial: { type: "add" }, loginFlow: true });
  cancel.app.handleInput("\x1b");
  assert.equal(cancel.closed()?.added, false);
  assert.equal(env2.service.getProviders().length, 0);
});

test("cross-host or corrupt state shows load warning but stays usable", async () => {
  const dir = await makeTempDir();
  const store = new GateStore(dir, "pi");
  const secrets: SecretBackend = {
    async readApiKey() {
      return undefined;
    },
    async readHeaderValue() {
      return undefined;
    },
    async writeApiKey() {},
    async writeHeaderValue() {},
    async deleteApiKey() {},
    async deleteHeaderValue() {},
  };
  const runtime: HostRuntime = {
    getCurrentModel: () => undefined,
    async applyState() {},
  };
  const service = new GateService({ host: "pi", store, secrets, runtime });
  await mkdir(store.dir, { recursive: true });
  // A state file copied from the other host must be rejected, not imported.
  await writeFile(store.filePath, JSON.stringify({ version: 1, host: "omp", providers: [] }), "utf8");
  const warning = await service.load();
  assert.match(warning ?? "", /读取已保存配置失败/);
  assert.match(warning ?? "", /宿主/);
  assert.deepEqual(service.getState().providers, []);
  const { app, screen } = makeApp({ service } as TestEnv);
  const rendered = screen();
  assert.match(rendered, /读取已保存配置失败/);
  assert.match(rendered, /尚未添加服务商/);
  app.handleInput("a");
  assert.match(screen(), /添加服务商/);

  // Corrupt JSON must also stay usable.
  await writeFile(store.filePath, "{not json", "utf8");
  const service2 = new GateService({ host: "pi", store, secrets, runtime });
  const warning2 = await service2.load();
  assert.match(warning2 ?? "", /读取已保存配置失败/);
  assert.match(warning2 ?? "", /损坏/);
  assert.deepEqual(service2.getState().providers, []);
});
