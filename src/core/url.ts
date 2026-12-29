import type { ProtocolId } from "./types.ts";

export interface ParsedBaseUrl {
  /** Normalized base URL without trailing slash. */
  baseUrl: string;
  protocol: "http:" | "https:";
  hostname: string;
  host: string;
  origin: string;
  pathname: string;
}

const VERSION_SEGMENT_RE = /^v\d+(?:\.\d+)?(?:beta\d*|alpha\d*)?$/i;

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function parseBaseUrl(input: string): { ok: true; value: ParsedBaseUrl } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, error: "请输入 Base URL" };
  if (/\s/.test(raw) || /[\x00-\x1f\x7f-\x9f]/.test(raw)) {
    return { ok: false, error: "Base URL 不能包含空白或控制字符" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "请输入有效的 HTTP 或 HTTPS 地址" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Base URL 仅支持 HTTP 或 HTTPS" };
  }
  if (!url.hostname) return { ok: false, error: "Base URL 缺少主机地址" };
  if (url.username || url.password) {
    return { ok: false, error: "Base URL 不能包含账号、密码或密钥" };
  }
  if (url.search || url.hash) {
    return { ok: false, error: "Base URL 不能包含查询参数或片段" };
  }
  let pathname = url.pathname || "/";
  // Keep the path prefix, only trim trailing slashes.
  pathname = pathname.replace(/\/+$/, "");
  const origin = url.origin.replace(/\/$/, "");
  const baseUrl = `${origin}${pathname}`;
  return {
    ok: true,
    value: {
      baseUrl,
      protocol: url.protocol,
      hostname: url.hostname,
      host: url.host,
      origin,
      pathname: pathname || "/",
    },
  };
}

export function normalizeBaseUrl(input: string): string {
  const parsed = parseBaseUrl(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value.baseUrl;
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed.ok) return false;
  return parsed.value.protocol === "http:" && isLoopbackHost(parsed.value.hostname);
}

/** True when credentials would travel unencrypted to a non-loopback host. */
export function requiresHttpRiskConfirmation(baseUrl: string): boolean {
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed.ok) return false;
  return parsed.value.protocol === "http:" && !isLoopbackHost(parsed.value.hostname);
}

export function httpRiskText(baseUrl: string): string {
  const parsed = parseBaseUrl(baseUrl);
  const target = parsed.ok ? parsed.value.host : baseUrl;
  return `将使用明文 HTTP 连接 ${target}：API Key 和敏感请求头可能被窃听或篡改。仅在确认该地址可信时继续。`;
}

function hasVersionSuffix(pathname: string): boolean {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1];
  return VERSION_SEGMENT_RE.test(last);
}

function defaultVersion(protocol: ProtocolId): string {
  return protocol === "google-generative-ai" ? "v1beta" : "v1";
}

/**
 * Append an API path to the base URL's path prefix. If the base already ends
 * with a version segment (v1, v1beta, v2, ...), do not append another one.
 */
export function appendApiPath(baseUrl: string, protocol: ProtocolId, apiPath: string): string {
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed.ok) throw new Error(parsed.error);
  const cleanPath = apiPath.replace(/^\/+/, "");
  const version = defaultVersion(protocol);
  const root = parsed.value.baseUrl;
  if (protocol === "google-generative-ai") {
    return hasVersionSuffix(parsed.value.pathname)
      ? `${root}/${cleanPath}`
      : `${root}/${version}/${cleanPath}`;
  }
  return hasVersionSuffix(parsed.value.pathname)
    ? `${root}/${cleanPath}`
    : `${root}/${version}/${cleanPath}`;
}

export function modelsEndpoint(baseUrl: string, protocol: ProtocolId): string {
  if (protocol === "google-generative-ai") {
    return appendApiPath(baseUrl, protocol, "models");
  }
  return appendApiPath(baseUrl, protocol, "models");
}

/**
 * Base URL handed to host SDKs so their own URL building matches the plugin's
 * canonical endpoints: OpenAI/Google SDKs append only the resource path and
 * expect the version segment in the base URL; Anthropic SDKs append
 * `/v1/messages`, so a trailing `/v1` must be removed.
 */
export function hostBaseUrl(baseUrl: string, protocol: ProtocolId): string {
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed.ok) return baseUrl;
  if (protocol === "anthropic-messages") {
    const segments = parsed.value.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1]?.toLowerCase();
    if (last === "v1") return parsed.value.baseUrl.slice(0, -3);
    return parsed.value.baseUrl;
  }
  if (!hasVersionSuffix(parsed.value.pathname)) {
    return `${parsed.value.baseUrl}/${defaultVersion(protocol)}`;
  }
  return parsed.value.baseUrl;
}

export function chatEndpoint(baseUrl: string, protocol: ProtocolId, modelId: string): string {
  switch (protocol) {
    case "openai-completions":
      return appendApiPath(baseUrl, protocol, "chat/completions");
    case "openai-responses":
      return appendApiPath(baseUrl, protocol, "responses");
    case "anthropic-messages":
      return appendApiPath(baseUrl, protocol, "messages");
    case "google-generative-ai": {
      const cleanId = modelId.startsWith("models/") ? modelId.slice("models/".length) : modelId;
      const encoded = cleanId
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      return appendApiPath(baseUrl, protocol, `models/${encoded}:generateContent`);
    }
  }
}

export function queryParamKeyForPagination(protocol: ProtocolId): string {
  if (protocol === "anthropic-messages") return "after_id";
  if (protocol === "google-generative-ai") return "pageToken";
  return "after";
}
