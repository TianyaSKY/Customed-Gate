import {
  getAgentDir,
  readStoredCredential,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  anthropicMessagesApi,
  googleGenerativeAIApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import { GateApp, type GateAppResult, type GateInitialAction } from "../../core/app.ts";
import { getModels, getProviders } from "@earendil-works/pi-ai";
import { createModelLookup } from "../../core/catalog.ts";
import { GateService, type HostRuntime, type SecretBackend } from "../../core/service.ts";
import { GateStore } from "../../core/store.ts";
import {
  LOGIN_PROVIDER_ID,
  LOGIN_PROVIDER_NAME,
  isProtocolId,
  type CurrentModelRef,
  type GateState,
  type ProtocolId,
  type ProviderRecord,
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

const HEADER_ENV_PREFIX = "CG_HDR_";

function headerEnvKey(slot: string): string {
  return `${HEADER_ENV_PREFIX}${slot.toUpperCase()}`;
}

function extractKey(credential: any): string | undefined {
  if (!credential || typeof credential !== "object") return undefined;
  if (credential.type !== "api_key") return undefined;
  return typeof credential.key === "string" && credential.key ? credential.key : undefined;
}

function storedCredentialSync(providerId: string): any {
  try {
    return readStoredCredential(providerId);
  } catch {
    return undefined;
  }
}

let cachedStreams: Record<ProtocolId, { stream: Function; streamSimple: Function }> | undefined;
function protocolStreams(protocol: ProtocolId): { stream: Function; streamSimple: Function } {
  if (!cachedStreams) {
    cachedStreams = {
      "openai-completions": openAICompletionsApi() as any,
      "openai-responses": openAIResponsesApi() as any,
      "anthropic-messages": anthropicMessagesApi() as any,
      "google-generative-ai": googleGenerativeAIApi() as any,
    };
  }
  return cachedStreams[protocol];
}

function buildPiProvider(record: ProviderRecord, service: GateService) {
  const headerEnvKeys = record.headers.map((header) => ({
    name: header.name,
    envKey: headerEnvKey(header.slot),
  }));
  const streams = protocolStreams(record.protocol);
  const apiBaseUrl = hostBaseUrl(record.baseUrl, record.protocol);

  const buildModels = () =>
    record.models
      .filter((model) => model.enabled)
      .map((model) => {
        const effective = service.effectiveParams(model);
        return {
          type: "chat",
          id: model.id,
          name: record.name,
          api: record.protocol,
          provider: record.id,
          baseUrl: apiBaseUrl,
          input: effective.images ? ["text", "image"] : ["text"],
          cost: {
            input: effective.inputCost ?? 0,
            output: effective.outputCost ?? 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          contextWindow: effective.contextWindow,
          maxTokens: effective.maxOutput,
          reasoning: effective.reasoning,
        };
      });

  const credentialsUsable = (credential: any): { apiKey: string; headers: Record<string, string> } | undefined => {
    const apiKey = extractKey(credential);
    if (!apiKey) return undefined;
    const env = credential?.env && typeof credential.env === "object" ? credential.env : {};
    const headers: Record<string, string> = {};
    for (const header of headerEnvKeys) {
      const value = env[header.envKey];
      if (typeof value !== "string" || !value) return undefined;
      headers[header.name] = value;
    }
    return { apiKey, headers };
  };

  return {
    id: record.id,
    name: record.name,
    baseUrl: apiBaseUrl,
    auth: {
      apiKey: {
        name: `${record.name} API Key`,
        check: async ({ credential }: any) => {
          if (!credentialsUsable(credential)) return undefined;
          return { type: "api_key", source: "Customed Gate" };
        },
        resolve: async ({ credential }: any) => {
          const usable = credentialsUsable(credential);
          if (!usable) return undefined;
          return {
            auth: {
              apiKey: usable.apiKey,
              ...(Object.keys(usable.headers).length > 0 ? { headers: usable.headers } : {}),
            },
            source: "Customed Gate",
          };
        },
      },
    },
    getModels: () => buildModels(),
    stream: (model: any, context: any, options: any) => streams.stream(model, context, options),
    streamSimple: (model: any, context: any, options: any) => streams.streamSimple(model, context, options),
  };
}

export default async function piExtension(pi: ExtensionAPI): Promise<void> {
  const agentDir = getAgentDir();
  const store = new GateStore(agentDir, "pi");
  let latestCtx: ExtensionContext | undefined;
  let service: GateService;

  const getRuntimeCredentials = (): any => {
    const credentials = (latestCtx as any)?.modelRegistry?.runtime?.credentials;
    if (!credentials) throw new Error("无法访问 Pi 凭据存储（请在交互式会话中使用 /gate）");
    return credentials;
  };

  const secrets: SecretBackend = {
    async readApiKey(providerId: string): Promise<string | undefined> {
      try {
        const credentials = (latestCtx as any)?.modelRegistry?.runtime?.credentials;
        if (credentials) {
          const credential = await credentials.read(providerId);
          return extractKey(credential);
        }
      } catch {
        // fall through to sync read
      }
      return extractKey(storedCredentialSync(providerId));
    },
    async readHeaderValue(providerId: string, slot: string): Promise<string | undefined> {
      let credential: any;
      try {
        const credentials = (latestCtx as any)?.modelRegistry?.runtime?.credentials;
        if (credentials) credential = await credentials.read(providerId);
      } catch {
        credential = undefined;
      }
      if (!credential) credential = storedCredentialSync(providerId);
      if (!credential || credential.type !== "api_key") return undefined;
      const env = credential.env && typeof credential.env === "object" ? credential.env : undefined;
      const value = env?.[headerEnvKey(slot)];
      return typeof value === "string" && value ? value : undefined;
    },
    async writeApiKey(providerId: string, key: string): Promise<void> {
      const credentials = getRuntimeCredentials();
      await credentials.modify(providerId, async (current: any) => {
        const env =
          current?.type === "api_key" && current.env && typeof current.env === "object"
            ? { ...current.env }
            : undefined;
        return {
          type: "api_key",
          key,
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
        };
      });
    },
    async writeHeaderValue(providerId: string, slot: string, value: string): Promise<void> {
      const credentials = getRuntimeCredentials();
      await credentials.modify(providerId, async (current: any) => {
        if (!current || current.type !== "api_key" || typeof current.key !== "string" || !current.key) {
          throw new Error("缺少 API Key，无法保存自定义请求头");
        }
        const env = current.env && typeof current.env === "object" ? { ...current.env } : {};
        env[headerEnvKey(slot)] = value;
        return { type: "api_key", key: current.key, env };
      });
    },
    async deleteApiKey(providerId: string): Promise<void> {
      const credentials = getRuntimeCredentials();
      await credentials.delete(providerId);
    },
    async deleteHeaderValue(providerId: string, slot: string): Promise<void> {
      const credentials = getRuntimeCredentials();
      await credentials.modify(providerId, async (current: any) => {
        if (!current || current.type !== "api_key") return undefined;
        if (!current.env || typeof current.env !== "object") return undefined;
        const env = { ...current.env };
        delete env[headerEnvKey(slot)];
        if (Object.keys(env).length === 0) {
          return { type: "api_key", key: current.key };
        }
        return { type: "api_key", key: current.key, env };
      });
    },
  };

  const runtime: HostRuntime = {
    lookupModel: createModelLookup(function* () {
      for (const provider of getProviders()) yield* getModels(provider);
    }),
    getCurrentModel(): CurrentModelRef | undefined {
      const model = latestCtx?.model;
      if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
      return { providerId: model.provider, modelId: model.id };
    },
    async applyState(next: GateState, previous: GateState | undefined): Promise<void> {
      const nextIds = new Set(next.providers.map((provider) => provider.id));
      if (previous) {
        for (const oldProvider of previous.providers) {
          if (!nextIds.has(oldProvider.id)) {
            pi.unregisterProvider(oldProvider.id);
          }
        }
      }
      for (const provider of next.providers) {
        const config = buildPiProvider(provider, service);
        pi.registerProvider(config as Parameters<ExtensionAPI["registerProvider"]>[0]);
      }
      if (latestCtx?.modelRegistry?.refresh) {
        await latestCtx.modelRegistry.refresh({ allowNetwork: false });
      }
    },
  };

  service = new GateService({
    host: "pi",
    store,
    secrets,
    runtime,
  });
  await service.load();
  await runtime.applyState(service.getState(), undefined);

  // Login entry. Pi's built-in login prompt does not mask secret input, so this
  // entry opens the masked Gate UI when possible and otherwise guides to /gate add
  // without ever asking for a secret in plain text.
  const loginProvider = {
    id: LOGIN_PROVIDER_ID,
    name: LOGIN_PROVIDER_NAME,
    auth: {
      apiKey: {
        name: `${LOGIN_PROVIDER_NAME} 登录`,
        login: async (interaction: any) => {
          const ctx = latestCtx;
          if (ctx && ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
            try {
              const result = await openPiGateUi(ctx, { type: "add" }, true);
              if (result?.added) {
                const added = result.providerId ? service.getProvider(result.providerId) : undefined;
                if (added) {
                  try {
                    ctx.ui.notify(
                      `已添加服务商「${added.name}」 · 获取 ${added.models.length} 个模型（未切换当前会话模型）`,
                      "info",
                    );
                  } catch {
                    // ignore notification failures
                  }
                }
                return { type: "api_key", key: "customed-gate-configured" };
              }
              throw new Error("Login cancelled");
            } catch (error) {
              const message = errorMessage(error);
              if (message === "Login cancelled") throw new Error("Login cancelled");
              // Overlay could not be used; fall through to masked guidance.
            }
          }
          const guidance =
            "Pi 的原生登录输入框无法安全遮蔽密钥。请改用会话中的 /gate add 添加服务商（密钥输入已遮蔽）。";
          try {
            interaction.notify({ type: "info", message: guidance });
          } catch {
            // ignore
          }
          try {
            await interaction.prompt({
              type: "select",
              message: guidance,
              options: [
                {
                  id: "gate-add",
                  label: "知道了，改用 /gate add",
                  description: "关闭本对话框后，在会话中输入 /gate add",
                },
              ],
            });
          } catch {
            // ignore cancellation of the guidance prompt
          }
          throw new Error("请在会话中输入 /gate add 添加服务商（密钥输入已遮蔽）");
        },
        check: async () => undefined,
        resolve: async () => undefined,
      },
    },
    getModels: () => [],
    stream: () => {
      throw new Error("Customed Gate 登录入口不提供模型");
    },
    streamSimple: () => {
      throw new Error("Customed Gate 登录入口不提供模型");
    },
  };
  pi.registerProvider(loginProvider as any);

  pi.registerCommand("gate", {
    description: "管理 Customed Gate 自定义服务商",
    handler: async (args: string, ctx: ExtensionContext) => {
      latestCtx = ctx;
      try {
        const initial = buildInitialAction(String(args ?? ""), service);
        await openPiGateUi(ctx, initial, false);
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

  pi.on("session_start", async (_event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
  });

  async function openPiGateUi(
    ctx: ExtensionContext,
    initial: GateInitialAction,
    loginFlow: boolean,
  ): Promise<GateAppResult | undefined> {
    latestCtx = ctx;
    if (!ctx?.hasUI || ctx.mode !== "tui" || typeof ctx?.ui?.custom !== "function") {
      throw new Error("该界面需要在交互式终端中使用");
    }
    let result: GateAppResult | undefined;
    await ctx.ui.custom<void>(
      (tui: any, _theme: any, _keybindings: any, done: () => void) => {
        const getSize = () => {
          try {
            const terminal = tui?.terminal;
            return {
              columns: terminal?.columns ?? process.stdout.columns ?? 80,
              rows: terminal?.rows ?? process.stdout.rows ?? 24,
            };
          } catch {
            return { columns: process.stdout.columns ?? 80, rows: process.stdout.rows ?? 24 };
          }
        };
        const app = new GateApp(
          {
            hostLabel: "Pi",
            service,
            loginFlow,
            getSize,
            requestRender: () => {
              try {
                tui.requestRender();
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
            const size = getSize();
            return app.renderToLines(Math.max(20, width), Math.max(8, size.rows));
          },
          handleInput: (data: string) => {
            app.handleInput(data);
          },
          invalidate: () => undefined,
        };
      },
      {
        overlay: true,
        overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center", margin: 0 },
      },
    );
    return result;
  }
}

function buildInitialAction(args: string, service: GateService): GateInitialAction {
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
