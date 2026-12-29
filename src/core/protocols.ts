import { secureFetchText, type FetchLike } from "./http.ts";
import type { EffectiveModelParams, ErrorKind, ProtocolId, RemoteModel } from "./types.ts";
import { chatEndpoint, modelsEndpoint, queryParamKeyForPagination } from "./url.ts";
import {
  GateError,
  errorMessage,
  isPlainObject,
  isValidHeaderName,
  isValidHeaderValue,
  safeText,
} from "./util.ts";

export interface ProtocolCredentials {
  apiKey: string;
  /** Fully resolved custom headers (name -> value). */
  headers: Record<string, string>;
}

export interface ListModelsOptions {
  baseUrl: string;
  protocol: ProtocolId;
  credentials: ProtocolCredentials;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ProtocolResult<T = undefined> =
  | ({ ok: true } & (T extends undefined ? Record<string, never> : { value: T }))
  | { ok: false; kind: ErrorKind; message: string; status?: number };

export interface TestChatOptions {
  baseUrl: string;
  protocol: ProtocolId;
  modelId: string;
  credentials: ProtocolCredentials;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
  headers[name] = value;
}

function buildHeaders(
  protocol: ProtocolId,
  credentials: ProtocolCredentials,
  accept = "application/json",
  contentType?: string,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  switch (protocol) {
    case "openai-completions":
    case "openai-responses":
      headers.Authorization = `Bearer ${credentials.apiKey}`;
      break;
    case "anthropic-messages":
      headers["x-api-key"] = credentials.apiKey;
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "google-generative-ai":
      headers["x-goog-api-key"] = credentials.apiKey;
      break;
  }
  if (contentType) headers["Content-Type"] = contentType;
  for (const [name, value] of Object.entries(credentials.headers)) {
    if (!isValidHeaderName(name) || !isValidHeaderValue(value)) {
      throw new GateError("validation", "自定义请求头格式无效");
    }
    setHeaderCaseInsensitive(headers, name, value);
  }
  return headers;
}

export function classifyHttpStatus(status: number, context: "models" | "chat" = "models"): {
  kind: ErrorKind;
  message: string;
} {
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      message: `认证被拒绝（HTTP ${status}）：请检查 API Key 或服务商权限`,
    };
  }
  if (status === 404 || status === 405) {
    if (context === "models") {
      return {
        kind: "unsupported",
        message: `地址不支持模型列表接口（HTTP ${status}）：请检查 Base URL 或改用其他 API 协议`,
      };
    }
    return {
      kind: "http",
      message: `测试请求失败（HTTP ${status}）：请检查 Base URL、协议或模型 ID`,
    };
  }
  if (status === 429) {
    return { kind: "rate_limit", message: "请求被限流（HTTP 429）：请稍后重试" };
  }
  if (status >= 500) {
    return { kind: "server", message: `服务端异常（HTTP ${status}）：请稍后重试` };
  }
  return { kind: "http", message: `请求失败（HTTP ${status}）` };
}

function mapFetchError(error: unknown, page: number): { kind: ErrorKind; message: string; status?: number } {
  if (error instanceof GateError) {
    if (page > 1 && error.kind !== "validation") {
      return {
        kind: "incomplete",
        message: `模型列表分页不完整：第 ${page} 页请求失败（${error.message}）`,
        status: error.status,
      };
    }
    return { kind: error.kind, message: error.message, status: error.status };
  }
  return {
    kind: page > 1 ? "incomplete" : "network",
    message: page > 1 ? `模型列表分页不完整：第 ${page} 页请求失败` : `网络请求失败：${safeText(errorMessage(error))}`,
  };
}

function normalizeModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const id = raw.trim();
  if (!id) return undefined;
  if (/[\x00-\x1f\x7f-\x9f]/.test(id)) return undefined;
  return id;
}

function tokenLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function cost(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// OpenRouter quotes decimal USD per token; Gate stores USD per million tokens.
function perMillion(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
    value = Number(value);
  }
  const price = cost(value);
  if (price === undefined) return undefined;
  const [digits, exponent = "0"] = String(price).split("e");
  return cost(Number(`${digits}e${Number(exponent) + 6}`));
}

function capability(value: unknown): boolean | undefined {
  if (isPlainObject(value)) value = value.supported;
  return typeof value === "boolean" ? value : undefined;
}

function imageInput(modalities: unknown): boolean | undefined {
  if (!Array.isArray(modalities) || !modalities.length) return undefined;
  if (modalities.includes("image")) return true;
  if (modalities.every((m) => m === "text" || m === "audio" || m === "file" || m === "video")) return false;
  return undefined;
}

// Repeated IDs may supply complementary fields. Keep the first valid value of each.
function discover<K extends keyof EffectiveModelParams>(
  model: RemoteModel,
  key: K,
  value: EffectiveModelParams[K] | undefined,
): void {
  if (value === undefined) return;
  model.discovered ??= {};
  model.discovered[key] ??= value;
}

function collectParams(model: RemoteModel, item: Record<string, unknown>, protocol: ProtocolId): void {
  const google = protocol === "google-generative-ai";
  const anthropic = protocol === "anthropic-messages";
  const capabilities = anthropic && isPlainObject(item.capabilities) ? item.capabilities : undefined;
  const top = isPlainObject(item.top_provider) ? item.top_provider : undefined;
  const architecture = isPlainObject(item.architecture) ? item.architecture : undefined;
  const pricing = isPlainObject(item.pricing) &&
    (item.pricing.currency === undefined || item.pricing.currency === "USD") &&
    (item.pricing.unit === undefined || item.pricing.unit === "token") ? item.pricing : undefined;
  const parameters = item.supported_parameters;

  const contextWindow =
    tokenLimit(google ? item.inputTokenLimit : item.max_input_tokens) ??
    tokenLimit(item.contextWindow) ?? tokenLimit(item.context_window) ??
    tokenLimit(item.context_length) ?? tokenLimit(top?.context_length);
  const maxOutput =
    tokenLimit(google ? item.outputTokenLimit : anthropic ? item.max_tokens : undefined) ??
    tokenLimit(item.maxOutput) ?? tokenLimit(item.max_output_tokens) ??
    tokenLimit(item.max_completion_tokens) ?? tokenLimit(top?.max_completion_tokens);
  const images =
    capability(capabilities?.image_input) ??
    (typeof item.images === "boolean" ? item.images : undefined) ??
    imageInput(architecture?.input_modalities) ?? imageInput(item.input_modalities);
  const reasoning =
    capability(capabilities?.thinking) ??
    (google && typeof item.thinking === "boolean" ? item.thinking : undefined) ??
    (typeof item.reasoning === "boolean" ? item.reasoning : undefined) ??
    (Array.isArray(parameters) && (parameters.includes("reasoning") || parameters.includes("reasoning_effort"))
      ? true : undefined);
  const inputCost = cost(item.inputCost) ?? perMillion(pricing?.prompt);
  const outputCost = cost(item.outputCost) ?? perMillion(pricing?.completion);

  discover(model, "contextWindow", contextWindow);
  discover(model, "maxOutput", maxOutput);
  discover(model, "images", images);
  discover(model, "reasoning", reasoning);
  discover(model, "inputCost", inputCost);
  discover(model, "outputCost", outputCost);
}

interface PageParseResult {
  nextToken?: string;
  nextUrl?: string;
  hasMore?: boolean;
  hasMoreButNoCursor?: boolean;
  rawCount: number;
}

function extractItems(payload: unknown, protocol: ProtocolId): { ok: true; items: unknown[] } | { ok: false } {
  if (Array.isArray(payload)) return { ok: true, items: payload };
  if (!isPlainObject(payload)) return { ok: false };
  const candidates: unknown[] = [];
  if (protocol === "google-generative-ai") {
    candidates.push(payload.models, payload.data, payload.items);
  } else {
    candidates.push(payload.data, payload.models, payload.items);
  }
  if (isPlainObject(payload.result)) {
    candidates.push(payload.result.data, payload.result.models, payload.result.items);
  }
  if (isPlainObject(payload.response)) {
    candidates.push(payload.response.data, payload.response.models);
  }
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return { ok: true, items: candidate };
  }
  return { ok: false };
}

function parsePagePayload(
  payload: unknown,
  protocol: ProtocolId,
  models: Map<string, RemoteModel>,
): PageParseResult | undefined {
  const extracted = extractItems(payload, protocol);
  if (!extracted.ok) return undefined;
  for (const item of extracted.items) {
    let rawId: unknown;
    if (typeof item === "string") {
      rawId = item;
    } else if (isPlainObject(item)) {
      if (protocol === "google-generative-ai") {
        rawId = typeof item.name === "string" ? item.name : typeof item.id === "string" ? item.id : undefined;
        if (typeof rawId === "string" && rawId.startsWith("models/")) {
          rawId = rawId.slice("models/".length);
        }
      } else {
        rawId =
          typeof item.id === "string"
            ? item.id
            : typeof item.model === "string"
              ? item.model
              : typeof item.name === "string"
                ? item.name
                : undefined;
      }
    }
    const id = normalizeModelId(rawId);
    if (!id) return undefined;
    let model = models.get(id);
    if (!model) {
      model = { id };
      models.set(id, model);
    }
    if (isPlainObject(item)) collectParams(model, item, protocol);
  }

  const obj = isPlainObject(payload) ? payload : {};
  const result: PageParseResult = { rawCount: extracted.items.length };

  const nextUrlCandidate =
    pickString(obj.next) ?? pickString(obj.next_url) ?? pickString(obj.nextUrl) ?? pickString(obj.links?.next);
  if (nextUrlCandidate) result.nextUrl = nextUrlCandidate;

  const tokenCandidates: unknown[] = [
    obj.next_cursor,
    obj.nextCursor,
    obj.next_page_token,
    obj.nextPageToken,
    obj.next_page,
    protocol === "anthropic-messages" ? obj.last_id : undefined,
    protocol === "anthropic-messages" ? obj.lastId : undefined,
    obj.last_id,
    obj.lastId,
    obj.after,
  ];
  for (const candidate of tokenCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      result.nextToken = candidate.trim();
      break;
    }
  }

  if (typeof obj.has_more === "boolean") {
    result.hasMore = obj.has_more;
    if (obj.has_more && !result.nextToken && !result.nextUrl) {
      result.hasMoreButNoCursor = true;
    }
  } else if (typeof obj.hasMore === "boolean") {
    result.hasMore = obj.hasMore;
    if (obj.hasMore && !result.nextToken && !result.nextUrl) {
      result.hasMoreButNoCursor = true;
    }
  }
  return result;
}

function pickString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseNextLinkHeader(header: string | null): string | undefined {
  if (!header) return undefined;
  const parts = header.split(",");
  for (const part of parts) {
    const match = /<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i.exec(part.trim());
    if (match) return match[1];
  }
  return undefined;
}

function appendQuery(url: string, key: string, value: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set(key, value);
  return parsed.toString();
}

export async function listModels(options: ListModelsOptions): Promise<ProtocolResult<RemoteModel[]>> {
  const { baseUrl, protocol, credentials } = options;
  const endpoint = modelsEndpoint(baseUrl, protocol);
  let currentUrl: string;
  if (protocol === "anthropic-messages") {
    currentUrl = appendQuery(endpoint, "limit", "1000");
  } else if (protocol === "google-generative-ai") {
    currentUrl = appendQuery(endpoint, "pageSize", "1000");
  } else {
    currentUrl = endpoint;
  }

  let headers: Record<string, string>;
  try {
    headers = buildHeaders(protocol, credentials);
  } catch (error) {
    const mapped = mapFetchError(error, 1);
    return { ok: false, ...mapped };
  }

  const models = new Map<string, RemoteModel>();
  const seenTokens = new Set<string>();
  let previousToken: string | undefined;
  const maxPages = 200;
  let page = 0;

  while (true) {
    page += 1;
    if (page > maxPages) {
      return {
        ok: false,
        kind: "incomplete",
        message: "模型列表分页不完整：页数超过安全上限，已保留原模型列表",
      };
    }
    let response;
    try {
      response = await secureFetchText({
        method: "GET",
        url: currentUrl,
        headers,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
    } catch (error) {
      return { ok: false, ...mapFetchError(error, page) };
    }

    if (response.status < 200 || response.status >= 300) {
      const classified = classifyHttpStatus(response.status, "models");
      if (page > 1) {
        return {
          ok: false,
          kind: "incomplete",
          status: response.status,
          message: `模型列表分页不完整：第 ${page} 页请求失败（${classified.message}），已保留原模型列表`,
        };
      }
      return { ok: false, ...classified, status: response.status };
    }

    let payload: unknown;
    if (response.text.trim() === "") {
      if (page === 1) {
        return { ok: false, kind: "empty", message: "服务端返回了空模型列表" };
      }
      return {
        ok: false,
        kind: "incomplete",
        message: `模型列表分页不完整：第 ${page} 页响应为空，已保留原模型列表`,
      };
    }
    try {
      payload = JSON.parse(response.text);
    } catch {
      if (page === 1) {
        return { ok: false, kind: "parse", message: "模型列表响应不是有效 JSON" };
      }
      return {
        ok: false,
        kind: "incomplete",
        message: `模型列表分页不完整：第 ${page} 页响应不是有效 JSON，已保留原模型列表`,
      };
    }

    if (isPlainObject(payload) && isPlainObject(payload.error)) {
      return { ok: false, kind: "http", message: "服务端在模型列表响应中返回了错误对象" };
    }

    const parsed = parsePagePayload(payload, protocol, models);
    if (!parsed) {
      if (page === 1) {
        return { ok: false, kind: "parse", message: "模型列表响应格式无法识别或条目无效" };
      }
      return {
        ok: false,
        kind: "incomplete",
        message: `模型列表分页不完整：第 ${page} 页响应格式无法识别，已保留原模型列表`,
      };
    }

    if (parsed.rawCount === 0 && parsed.hasMore) {
      return {
        ok: false,
        kind: "incomplete",
        message: `模型列表分页不完整：第 ${page} 页为空但声明还有下一页，已保留原模型列表`,
      };
    }

    const linkNext = parseNextLinkHeader(response.headers.get("link"));
    const nextUrlCandidate = linkNext ?? parsed.nextUrl;
    if (nextUrlCandidate) {
      let resolved: string;
      try {
        resolved = new URL(nextUrlCandidate, currentUrl).toString();
      } catch {
        return {
          ok: false,
          kind: "incomplete",
          message: "模型列表分页不完整：下一页地址无效，已保留原模型列表",
        };
      }
      if (resolved === currentUrl) {
        return {
          ok: false,
          kind: "incomplete",
          message: "模型列表分页不完整：分页地址重复，已保留原模型列表",
        };
      }
      currentUrl = resolved;
      continue;
    }

    if (parsed.hasMore === true) {
      if (!parsed.nextToken) {
        return {
          ok: false,
          kind: "incomplete",
          message: "模型列表分页不完整：服务端声明还有下一页但缺少游标，已保留原模型列表",
        };
      }
      if (parsed.nextToken === previousToken || seenTokens.has(parsed.nextToken)) {
        return {
          ok: false,
          kind: "incomplete",
          message: "模型列表分页不完整：分页游标重复，已保留原模型列表",
        };
      }
      previousToken = parsed.nextToken;
      seenTokens.add(parsed.nextToken);
      let next = appendQuery(endpoint, queryParamKeyForPagination(protocol), parsed.nextToken);
      if (protocol === "anthropic-messages") next = appendQuery(next, "limit", "1000");
      if (protocol === "google-generative-ai") next = appendQuery(next, "pageSize", "1000");
      currentUrl = next;
      continue;
    }

    if (parsed.nextToken && parsed.hasMore !== false && protocol === "google-generative-ai") {
      if (seenTokens.has(parsed.nextToken)) {
        return {
          ok: false,
          kind: "incomplete",
          message: "模型列表分页不完整：分页标记重复，已保留原模型列表",
        };
      }
      seenTokens.add(parsed.nextToken);
      currentUrl = appendQuery(endpoint, queryParamKeyForPagination(protocol), parsed.nextToken);
      continue;
    }
    break;
  }

  if (models.size === 0) {
    return { ok: false, kind: "empty", message: "服务端返回了空模型列表" };
  }
  if (models.size > 20000) {
    return { ok: false, kind: "parse", message: "模型列表条目数量异常，已拒绝导入" };
  }
  return { ok: true, value: Array.from(models.values()) };
}

export async function testModelChat(options: TestChatOptions): Promise<ProtocolResult> {
  const { baseUrl, protocol, modelId, credentials } = options;
  let headers: Record<string, string>;
  let body: unknown;
  let url: string;
  try {
    url = chatEndpoint(baseUrl, protocol, modelId);
    switch (protocol) {
      case "openai-completions":
        headers = buildHeaders(protocol, credentials, "application/json", "application/json");
        body = {
          model: modelId,
          messages: [{ role: "user", content: "Reply with OK." }],
          stream: false,
        };
        break;
      case "openai-responses":
        headers = buildHeaders(protocol, credentials, "application/json", "application/json");
        body = {
          model: modelId,
          input: "Reply with OK.",
          stream: false,
        };
        break;
      case "anthropic-messages":
        headers = buildHeaders(protocol, credentials, "application/json", "application/json");
        body = {
          model: modelId,
          max_tokens: 16,
          messages: [{ role: "user", content: "Reply with OK." }],
        };
        break;
      case "google-generative-ai":
        headers = buildHeaders(protocol, credentials, "application/json", "application/json");
        body = {
          contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
          generationConfig: { maxOutputTokens: 16 },
        };
        break;
    }
  } catch (error) {
    const mapped = mapFetchError(error, 1);
    return { ok: false, ...mapped };
  }

  let response;
  try {
    response = await secureFetchText({
      method: "POST",
      url,
      headers,
      body: JSON.stringify(body),
      timeoutMs: options.timeoutMs ?? 30000,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    });
  } catch (error) {
    return { ok: false, ...mapFetchError(error, 1) };
  }

  if (response.status < 200 || response.status >= 300) {
    const classified = classifyHttpStatus(response.status, "chat");
    return { ok: false, ...classified, status: response.status };
  }

  let payload: unknown;
  try {
    payload = response.text.trim() === "" ? {} : JSON.parse(response.text);
  } catch {
    return { ok: false, kind: "parse", message: "测试响应不是有效 JSON" };
  }

  if (!isPlainObject(payload)) {
    return { ok: false, kind: "parse", message: "测试响应格式异常" };
  }
  if (isPlainObject(payload.error)) {
    return { ok: false, kind: "http", message: "模型返回了错误响应，测试未通过" };
  }

  let valid = false;
  switch (protocol) {
    case "openai-completions":
      valid = Array.isArray(payload.choices) && payload.choices.length > 0;
      break;
    case "openai-responses":
      valid =
        Array.isArray(payload.output) ||
        typeof payload.output_text === "string" ||
        (Array.isArray(payload.choices) && payload.choices.length > 0);
      break;
    case "anthropic-messages":
      valid =
        Array.isArray(payload.content) ||
        payload.type === "message" ||
        typeof payload.completion === "string";
      break;
    case "google-generative-ai":
      valid = Array.isArray(payload.candidates) && payload.candidates.length > 0;
      break;
  }
  if (!valid) {
    return { ok: false, kind: "parse", message: "测试响应格式异常：未包含有效的模型回复" };
  }
  return { ok: true };
}
