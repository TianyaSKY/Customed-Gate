import { GateError, errorMessage } from "./util.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SecureFetchOptions {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  maxRedirects?: number;
}

export interface SecureResponse {
  status: number;
  statusText: string;
  headers: Headers;
  text: string;
  finalUrl: string;
}

const DEFAULT_TIMEOUT_MS = 15000;

function sameOrigin(a: URL, b: URL): boolean {
  return a.origin === b.origin;
}

export async function secureFetchText(options: SecureFetchOptions): Promise<SecureResponse> {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? 5;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    let currentUrl = new URL(options.url);
    let method = options.method;
    let body = options.body;
    let redirects = 0;
    const headers = { ...options.headers };

    while (true) {
      let response: Response;
      try {
        response = await fetchImpl(currentUrl.toString(), {
          method,
          headers,
          body: method === "POST" ? body : undefined,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new GateError("timeout", "请求超时");
        if (externalSignal?.aborted) throw new GateError("cancelled", "请求已取消");
        const message = errorMessage(error);
        if (/abort/i.test(message) && timedOut) throw new GateError("timeout", "请求超时");
        throw new GateError("network", `网络请求失败：${safeNetworkMessage(message, options.headers)}`);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        try {
          await response.body?.cancel?.();
        } catch {
          // ignore
        }
        if (!location) {
          throw new GateError("http", `服务端返回了重定向（HTTP ${response.status}）但缺少目标地址`, response.status);
        }
        let target: URL;
        try {
          target = new URL(location, currentUrl);
        } catch {
          throw new GateError("redirect", "服务端重定向地址无效，已拒绝");
        }
        if (!sameOrigin(currentUrl, target)) {
          throw new GateError(
            "redirect",
            `服务端重定向到其他来源（${target.origin}），为保护凭据已拒绝，请求未转发到该来源`,
            response.status,
          );
        }
        if (target.protocol !== "http:" && target.protocol !== "https:") {
          throw new GateError("redirect", "服务端重定向到不支持的协议，已拒绝", response.status);
        }
        if (method === "POST" && response.status !== 307 && response.status !== 308) {
          throw new GateError(
            "redirect",
            `服务端返回了会改变请求方式的重定向（HTTP ${response.status}），已拒绝`,
            response.status,
          );
        }
        if (redirects >= maxRedirects) {
          throw new GateError("redirect", "重定向次数过多，已拒绝", response.status);
        }
        redirects += 1;
        currentUrl = target;
        // Same-origin only: credentials stay on the confirmed origin.
        continue;
      }

      let text = "";
      try {
        text = await response.text();
      } catch (error) {
        if (timedOut) throw new GateError("timeout", "读取响应超时");
        throw new GateError("network", `读取响应失败：${safeNetworkMessage(errorMessage(error), options.headers)}`);
      }
      return {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        text,
        finalUrl: currentUrl.toString(),
      };
    }
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

/** Remove anything that could echo credentials from low-level network messages. */
function safeNetworkMessage(message: string, headers: Record<string, string>): string {
  let out = message.split(/\r?\n/)[0] ?? "";
  for (const value of Object.values(headers)) {
    if (typeof value === "string" && value.length >= 4) {
      out = out.split(value).join("[redacted]");
    }
  }
  out = out
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(authorization|x-api-key|x-goog-api-key)\b\s*[:=]?\s*\S+/gi, "$1: [redacted]");
  return out.slice(0, 180);
}
