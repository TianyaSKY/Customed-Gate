import os from "node:os";
import path from "node:path";
import { GateApp, type GateAppResult, type GateInitialAction } from "../../core/app.ts";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-ai";
import { createModelLookup } from "../../core/catalog.ts";
import { GateService, type HostRuntime, type SecretBackend } from "../../core/service.ts";
import { GateStore } from "../../core/store.ts";
import {
  LOGIN_PROVIDER_ID,
  LOGIN_PROVIDER_NAME,
  isProtocolId,
  type CurrentModelRef,
  type GateState,
  type ProviderRecord,
  type ProtocolId,
} from "../../core/types.ts";
import { hostBaseUrl, parseBaseUrl } from "../../core/url.ts";
import {
  errorMessage,
  hasControlChars,
  isValidHeaderName,
  isValidHeaderValue,
  safeText,
} from "../../core/util.ts";

type HeaderDraft = { slot: string; name: string; value: string | null };

const HEADER_CREDENTIAL_PREFIX = "customed-gate-hdr";

function resolveAgentDir(pi: any): string {
  try {
    const dir = pi?.pi?.getAgentDir?.();
    if (typeof dir === "string" && dir.trim()) return dir;
  } catch {
    // fall through
  }
  return (
    process.env.PI_CODING_AGENT_DIR ||
    (process.env.PI_CONFIG_DIR ? path.join(process.env.PI_CONFIG_DIR, "agent") : undefined) ||
    path.join(os.homedir(), ".omp", "agent")
  );
}

function extractCredentialKey(credential: any): string | undefined {
  if (!credential) return undefined;
  if (Array.isArray(credential)) {
    for (const item of credential) {
      const key = extractCredentialKey(item);
      if (key) return key;
    }
    return undefined;
  }
  if (typeof credential === "object" && credential.type === "api_key" && typeof credential.key === "string") {
    return credential.key;
  }
  if (typeof credential === "object" && typeof credential.key === "string") return credential.key;
  return undefined;
}

function headerCredentialId(providerId: string, slot: string): string {
  return `${HEADER_CREDENTIAL_PREFIX}:${providerId}:${slot}`;
}

export default async function ompExtension(pi: any): Promise<void> {
  const agentDir = resolveAgentDir(pi);
  const store = new GateStore(agentDir, "omp");
  let latestCtx: any;
  let fallbackAuth: any;
  let fallbackAuthPromise: Promise<any> | undefined;
  let service: GateService;

  const getAuthStorage = async (): Promise<any> => {
    if (latestCtx?.modelRegistry?.authStorage) return latestCtx.modelRegistry.authStorage;
    if (fallbackAuth) return fallbackAuth;
    if (!fallbackAuthPromise) {
      fallbackAuthPromise = (async () => {
        const discover = pi?.pi?.discoverAuthStorage;
        if (typeof discover !== "function") {
          throw new Error("无法访问 omp 凭据存储");
        }
        try {
          return await discover(agentDir);
        } catch {
          return await discover();
        }
      })();
    }
    fallbackAuth = await fallbackAuthPromise;
    return fallbackAuth;
  };

  const secrets: SecretBackend = {
    async readApiKey(providerId: string): Promise<string | undefined> {
      const auth = await getAuthStorage();
      return extractCredentialKey(auth?.credentials?.get?.(providerId));
    },
    async readHeaderValue(providerId: string, slot: string): Promise<string | undefined> {
      const auth = await getAuthStorage();
      return extractCredentialKey(auth?.credentials?.get?.(headerCredentialId(providerId, slot)));
    },
    async writeApiKey(providerId: string, key: string): Promise<void> {
      const auth = await getAuthStorage();
      if (typeof auth?.credentials?.set !== "function") throw new Error("宿主凭据存储不可写");
      await auth.credentials.set(providerId, { type: "api_key", key });
    },
    async writeHeaderValue(providerId: string, slot: string, value: string): Promise<void> {
      const auth = await getAuthStorage();
      if (typeof auth?.credentials?.set !== "function") throw new Error("宿主凭据存储不可写");
      await auth.credentials.set(headerCredentialId(providerId, slot), { type: "api_key", key: value });
    },
    async deleteApiKey(providerId: string): Promise<void> {
      const auth = await getAuthStorage();
      if (typeof auth?.credentials?.remove === "function") await auth.credentials.remove(providerId);
    },
    async deleteHeaderValue(providerId: string, slot: string): Promise<void> {
      const auth = await getAuthStorage();
      if (typeof auth?.credentials?.remove === "function") {
        await auth.credentials.remove(headerCredentialId(providerId, slot));
      }
    },
  };

  const buildDynamicModels = (providerId: string): any[] => {
    const state = service?.getState();
    if (!state) return [];
    const provider = state.providers.find((item: ProviderRecord) => item.id === providerId);
    if (!provider) return [];
    return provider.models
      .filter((model) => model.enabled)
      .map((model) => {
        const effective = service.effectiveParams(model);
        return {
          id: model.id,
          name: `${provider.name} · ${model.id}`,
          api: provider.protocol,
          reasoning: effective.reasoning,
          input: effective.images ? ["text", "image"] : ["text"],
          cost: {
            input: effective.inputCost ?? 0,
            output: effective.outputCost ?? 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          contextWindow: effective.contextWindow,
          maxTokens: effective.maxOutput,
        };
      });
  };

  const runtime: HostRuntime = {
    lookupModel: createModelLookup(function* () {
      for (const provider of getBundledProviders()) yield* getBundledModels(provider);
    }),
    getCurrentModel(): CurrentModelRef | undefined {
      if (!latestCtx) return undefined;
      const model = latestCtx.model;
      if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
      return { providerId: model.provider, modelId: model.id };
    },
    async applyState(next: GateState, previous: GateState | undefined): Promise<void> {
      const nextIds = new Set(next.providers.map((provider) => provider.id));
      if (previous) {
        for (const oldProvider of previous.providers) {
          if (!nextIds.has(oldProvider.id)) {
            try {
              pi.unregisterProvider(oldProvider.id);
            } catch (error) {
              if (latestCtx) throw error;
            }
          }
        }
      }
      for (const provider of next.providers) {
        let apiKey: string | undefined;
        let headersOk = true;
        const headers: Record<string, string> = {};
        try {
          apiKey = await secrets.readApiKey(provider.id);
        } catch {
          apiKey = undefined;
        }
        for (const header of provider.headers) {
          try {
            const value = await secrets.readHeaderValue(provider.id, header.slot);
            if (value) headers[header.name] = value;
            else headersOk = false;
          } catch {
            headersOk = false;
          }
        }
        const ready = Boolean(apiKey) && headersOk;
        if (ready && provider.headers.length === 0) {
          // no custom header values needed
        } else if (!headersOk) {
          for (const key of Object.keys(headers)) delete headers[key];
        }
        if (ready && apiKey && provider.protocol === "anthropic-messages") {
          // omp sends custom Anthropic endpoints `Authorization: Bearer`; keep the
          // protocol's x-api-key form and suppress the bearer unless the user
          // supplied those headers explicitly.
          const has = (name: string) =>
            provider.headers.some((header) => header.name.toLowerCase() === name);
          if (!has("x-api-key")) headers["x-api-key"] = apiKey;
          if (!has("authorization")) headers.Authorization = "";
        }
        const config: Record<string, unknown> = {
          baseUrl: hostBaseUrl(provider.baseUrl, provider.protocol),
          api: provider.protocol,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          fetchDynamicModels: async (resolvedApiKey?: string) => {
            if (!ready || !resolvedApiKey) return [];
            return buildDynamicModels(provider.id);
          },
        };
        try {
          pi.registerProvider(provider.id, config);
        } catch (error) {
          if (latestCtx) throw error;
          const message = errorMessage(error);
          if (!/not initialized|runtime/i.test(message)) throw error;
        }
      }
      if (latestCtx?.modelRegistry?.refreshRuntimeProviders) {
        await latestCtx.modelRegistry.refreshRuntimeProviders("online");
      }
    },
  };

  service = new GateService({
    host: "omp",
    store,
    secrets,
    runtime,
  });
  await service.load();
  // Initial registration queues providers at factory time; the host drains them on startup.
  await runtime.applyState(service.getState(), undefined);

  // Register the login entry (oauth-only, no models) so /login lists Customed Gate.
  pi.registerProvider(LOGIN_PROVIDER_ID, {
    oauth: {
      name: LOGIN_PROVIDER_NAME,
      login: async (callbacks: any): Promise<string> => {
        return await runOmpLoginFlow(callbacks, service);
      },
    },
  });

  pi.registerCommand("gate", {
    description: "管理 Customed Gate 自定义服务商",
    handler: async (args: string, ctx: any) => {
      latestCtx = ctx;
      try {
        const initial = await buildInitialAction(String(args ?? ""), service);
        await openGateUi(ctx, initial);
      } catch (error) {
        const message = `Customed Gate：${safeText(errorMessage(error))}`;
        try {
          ctx?.ui?.notify?.(message, "error");
        } catch {
          // ignore
        }
      }
    },
  });

  pi.on("session_start", async (_event: any, ctx: any) => {
    latestCtx = ctx;
  });
  pi.on("session_switch", async (_event: any, ctx: any) => {
    if (ctx) latestCtx = ctx;
  });
  pi.on("session_shutdown", async () => {
    try {
      fallbackAuth?.close?.();
    } catch {
      // ignore
    }
  });

  async function openGateUi(ctx: any, initial: GateInitialAction): Promise<GateAppResult | undefined> {
    latestCtx = ctx;
    if (!ctx?.hasUI || typeof ctx?.ui?.custom !== "function") {
      throw new Error("该界面需要在交互式终端中使用");
    }
    let result: GateAppResult | undefined;
    await ctx.ui.custom<void>(
      (ui: any, _theme: any, _keybindings: any, done: () => void) => {
        const app = new GateApp(
          {
            hostLabel: "omp",
            service,
            loginFlow: false,
            getSize: () => {
              try {
                const size = ui.size();
                return { columns: size.columns, rows: size.rows };
              } catch {
                return { columns: process.stdout.columns ?? 80, rows: process.stdout.rows ?? 24 };
              }
            },
            requestRender: () => {
              try {
                ui.requestRender();
              } catch {
                // ignore
              }
            },
            close: (res?: GateAppResult) => {
              result = res;
              done();
            },
          },
          initial,
        );
        return {
          render: (width: number) => {
            let rows = 24;
            try {
              rows = ui.size().rows;
            } catch {
              rows = process.stdout.rows ?? 24;
            }
            return app.renderToLines(Math.max(20, width), Math.max(8, rows));
          },
          handleInput: (data: string) => {
            app.handleInput(data);
          },
          dispose: () => undefined,
        };
      },
      { overlay: true, fullscreen: true },
    );
    return result;
  }
}

async function buildInitialAction(args: string, service: GateService): Promise<GateInitialAction> {
  const normalized = args.trim().replace(/\s+/g, " ").toLowerCase();
  const providers = service.getProviders();
  const guidance: GateInitialAction = {
    type: "home",
    notice: "尚未添加服务商。请按 A 或 Enter 添加服务商。",
    noticeTone: "info",
  };
  if (!normalized) return { type: "home" };
  if (normalized === "add") return { type: "add" };
  if (normalized === "edit" || normalized === "delete" || normalized === "models" || normalized === "update") {
    if (providers.length === 0) return guidance;
    return { type: "pick", purpose: normalized };
  }
  if (normalized === "update all") {
    if (providers.length === 0) return guidance;
    return { type: "updateAll" };
  }
  return {
    type: "home",
    notice: `未知子命令：/gate ${args.trim()}。可用：/gate、/gate add、/gate edit、/gate delete、/gate models、/gate update、/gate update all`,
    noticeTone: "warning",
  };
}

function parseProtocolAnswer(answer: string): ProtocolId | undefined {
  const value = answer.trim().toLowerCase();
  const byNumber: Record<string, ProtocolId> = {
    "1": "openai-completions",
    "2": "openai-responses",
    "3": "anthropic-messages",
    "4": "google-generative-ai",
  };
  if (byNumber[value]) return byNumber[value];
  const aliases: Array<[ProtocolId, string[]]> = [
    ["openai-completions", ["openai chat completions", "chat completions", "openai-chat-completions", "openai completions", "chat"]],
    ["openai-responses", ["openai responses", "responses", "openai-responses"]],
    ["anthropic-messages", ["anthropic messages", "anthropic", "anthropic-messages", "claude"]],
    ["google-generative-ai", ["google gemini", "gemini", "google", "google-generative-ai", "google gemini api"]],
  ];
  for (const [id, names] of aliases) {
    if (names.includes(value)) return id;
  }
  return undefined;
}

async function runOmpLoginFlow(callbacks: any, service: GateService): Promise<string> {
  const onProgress = (message: string) => {
    try {
      callbacks.onProgress?.(message);
    } catch {
      // ignore progress callback errors
    }
  };
  const prompt = async (spec: any): Promise<string> => {
    if (callbacks.signal?.aborted) throw new Error("已取消添加服务商");
    const answer = await callbacks.onPrompt(spec);
    if (typeof answer !== "string") throw new Error("已取消添加服务商");
    return answer;
  };
  const promptWithRetry = async (
    spec: { message: string; placeholder?: string; allowEmpty?: boolean; secret?: boolean },
    validate: (value: string) => string | undefined,
  ): Promise<string> => {
    let prefix = "";
    for (;;) {
      const raw = await prompt({ ...spec, message: prefix + spec.message });
      const value = raw.trim();
      if (!value && spec.allowEmpty) return "";
      const error = validate(value);
      if (!error) return value;
      prefix = `✗ ${error}\n`;
    }
  };

  const name = await promptWithRetry(
    { message: "服务商名称（必填，当前宿主内不可重名）", placeholder: "例如 主站" },
    (value) => {
      if (!value) return "请输入服务商名称";
      if (hasControlChars(value)) return "名称包含无效控制字符";
      if (service.getProviders().some((provider) => provider.name === value)) return "该名称已存在，请使用不重复的名称";
      return undefined;
    },
  );

  const protocol = await promptWithRetry(
    {
      message:
        "API 协议（输入编号或名称）\n1. OpenAI Chat Completions\n2. OpenAI Responses\n3. Anthropic Messages\n4. Google Gemini",
      placeholder: "1",
    },
    (value) => (parseProtocolAnswer(value) ? undefined : "请选择 1–4 或协议名称"),
  );
  const protocolId = parseProtocolAnswer(protocol);
  if (!protocolId || !isProtocolId(protocolId)) throw new Error("已取消添加服务商：协议无效");

  const baseUrlRaw = await promptWithRetry(
    {
      message: "Base URL（必填，可含端口和路径前缀；禁止在地址中携带账号、密码、查询参数或片段）",
      placeholder: "https://relay.example.com/v1",
    },
    (value) => {
      const parsed = parseBaseUrl(value);
      return parsed.ok ? undefined : parsed.error;
    },
  );
  const parsedBase = parseBaseUrl(baseUrlRaw);
  if (!parsedBase.ok) throw new Error(`已取消添加服务商：${parsedBase.error}`);
  const baseUrl = parsedBase.value.baseUrl;

  const apiKey = await promptWithRetry(
    { message: "API Key（已遮蔽输入）", placeholder: "请输入 API Key", secret: true },
    (value) => {
      if (!value) return "请输入 API Key";
      if (hasControlChars(value) || /\s/.test(value)) return "API Key 不能包含空白或控制字符";
      return undefined;
    },
  );

  const headers: HeaderDraft[] = [];
  let headerSlot = 1;
  while (headers.length < 50) {
    const headerPromptPrefix = headers.length === 0 ? "自定义请求头（可选，高级设置）" : "继续添加自定义请求头";
    const headerName = await promptWithRetry(
      {
        message: `${headerPromptPrefix}：输入名称；留空跳过`,
        placeholder: "例如 X-Client（留空跳过）",
        allowEmpty: true,
      },
      (value) => {
        if (!value) return undefined;
        if (!isValidHeaderName(value)) return "请求头名称无效（仅支持 HTTP 头字段字符）";
        if (headers.some((h) => h.name.toLowerCase() === value.toLowerCase())) return "请求头名称重复";
        return undefined;
      },
    );
    if (!headerName) break;
    const headerValue = await promptWithRetry(
      { message: `请求头「${headerName}」的值（已遮蔽输入）`, placeholder: "请输入请求头值", secret: true },
      (value) => {
        if (!value) return "请填写请求头值";
        if (!isValidHeaderValue(value)) return "请求头值包含无效字符";
        return undefined;
      },
    );
    headers.push({ slot: `h${headerSlot++}`, name: headerName, value: headerValue });
  }

  const manualAnswer = await prompt({
    message:
      "是否使用手动模式？\n输入 yes：不获取远端模型列表，保存后未验证聊天能力，稍后在 /gate 中手动添加模型；\n留空或输入其他内容：继续自动获取模型列表",
    placeholder: "留空继续",
    allowEmpty: true,
  });
  const manual = /^(y|yes|是)$/i.test(manualAnswer.trim());

  const draft = {
    name,
    protocol: protocolId,
    baseUrl,
    apiKey,
    headers,
    manual,
  };

  let prepResult = await service.prepareDraft(draft);
  if (!prepResult.ok) throw new Error(`已取消添加：${prepResult.error}`);
  let prepared = prepResult.prepared;

  if (prepared.requiresHttpRiskConfirmation) {
    const riskAnswer = await prompt({
      message:
        `⚠ 将使用明文 HTTP 连接 ${parsedBase.value.host}：API Key 和敏感请求头可能被窃听或篡改。\n` +
        "输入 yes 确认继续；输入其他内容取消（不会发送任何请求，也不会保存配置）",
      placeholder: "yes",
    });
    if (riskAnswer.trim().toLowerCase() !== "yes") {
      throw new Error("已取消添加服务商：未确认明文 HTTP 风险，未发送请求");
    }
  }

  if (manual) {
    onProgress("正在保存手动模式服务商…");
    const res = await service.commitAdd(prepared);
    if (!res.ok) throw new Error(res.error);
    onProgress(`已保存手动模式服务商「${name}」：对话未验证，尚未添加模型。可运行 /gate 添加模型。`);
    return "configured";
  }

  onProgress("正在获取模型列表…");
  let fetched = await service.fetchModels(prepared);
  for (;;) {
    if (fetched.ok) break;
    if (fetched.kind === "unsupported") {
      const answer = await prompt({
        message:
          `${fetched.message}\n` +
          "未保存配置。输入 yes 以手动模式保存（对话未验证，稍后手动添加模型）；输入其他内容取消",
        placeholder: "yes / 取消",
        allowEmpty: true,
      });
      if (!/^(y|yes|是)$/i.test(answer.trim())) {
        throw new Error("已取消添加服务商：列表接口不可用，未保存配置或凭据");
      }
      const res = await service.commitAdd(prepared, { manualOverride: true });
      if (!res.ok) throw new Error(res.error);
      onProgress(
        `已以手动模式保存「${name}」（HTTP ${fetched.status ?? 404}）：对话未验证，尚未添加模型。可运行 /gate 添加模型。`,
      );
      return "configured";
    }
    if (fetched.kind === "auth") {
      const newKey = await promptWithRetry(
        {
          message: `${fetched.message}\n登录未完成，未保存配置或凭据。请输入新的 API Key 重试（已遮蔽）；留空取消`,
          placeholder: "留空取消",
          secret: true,
          allowEmpty: true,
        },
        (value) => {
          if (!value) return undefined;
          if (hasControlChars(value) || /\s/.test(value)) return "API Key 不能包含空白或控制字符";
          return undefined;
        },
      );
      if (!newKey) throw new Error("已取消添加服务商：认证失败，未保存配置或凭据");
      draft.apiKey = newKey;
      prepResult = await service.prepareDraft(draft);
      if (!prepResult.ok) throw new Error(`认证重试失败：${prepResult.error}`);
      prepared = prepResult.prepared;
      onProgress("正在重试获取模型列表…");
      fetched = await service.fetchModels(prepared);
      continue;
    }
    if (fetched.kind === "cancelled") throw new Error("已取消添加服务商：未保存配置或凭据");
    const answer = await prompt({
      message:
        `获取模型列表失败：${fetched.message}\n` +
        "未保存配置或凭据。输入 yes 重试；输入其他内容取消",
      placeholder: "yes / 取消",
      allowEmpty: true,
    });
    if (!/^(y|yes|是)$/i.test(answer.trim())) {
      throw new Error("已取消添加服务商：未保存配置或凭据");
    }
    onProgress("正在重试获取模型列表…");
    fetched = await service.fetchModels(prepared);
  }

  onProgress("正在保存配置…");
  const result = await service.commitAdd(prepared, { remoteModels: fetched.value });
  if (!result.ok) throw new Error(result.error);
  onProgress(`已添加服务商「${name}」 · 获取 ${result.provider.models.length} 个模型（未切换当前会话模型）`);
  return "configured";
}
