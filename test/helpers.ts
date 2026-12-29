import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostRuntime, SecretBackend } from "../src/core/service.ts";
import { GateService } from "../src/core/service.ts";
import { GateStore } from "../src/core/store.ts";
import type { CurrentModelRef, GateState, HostId, RemoteModel } from "../src/core/types.ts";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface MockServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export type MockHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
) => void | Promise<void>;

export async function startMockServer(handler: MockHandler): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      });
      Promise.resolve(handler(req, res, body)).catch((error) => {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: String(error) } }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server address unavailable");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export function json(res: http.ServerResponse, status: number, payload: unknown, headers?: Record<string, string>): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  for (const [key, value] of Object.entries(headers ?? {})) res.setHeader(key, value);
  res.end(JSON.stringify(payload));
}

export class MemorySecrets implements SecretBackend {
  apiKeys = new Map<string, string>();
  headerValues = new Map<string, string>();

  private headerKey(providerId: string, slot: string): string {
    return `${providerId}\u0000${slot}`;
  }

  async readApiKey(providerId: string): Promise<string | undefined> {
    return this.apiKeys.get(providerId);
  }

  async readHeaderValue(providerId: string, slot: string): Promise<string | undefined> {
    return this.headerValues.get(this.headerKey(providerId, slot));
  }

  async writeApiKey(providerId: string, key: string): Promise<void> {
    this.apiKeys.set(providerId, key);
  }

  async writeHeaderValue(providerId: string, slot: string, value: string): Promise<void> {
    this.headerValues.set(this.headerKey(providerId, slot), value);
  }

  async deleteApiKey(providerId: string): Promise<void> {
    this.apiKeys.delete(providerId);
    for (const key of [...this.headerValues.keys()]) {
      if (key.startsWith(`${providerId}\u0000`)) this.headerValues.delete(key);
    }
  }

  async deleteHeaderValue(providerId: string, slot: string): Promise<void> {
    this.headerValues.delete(this.headerKey(providerId, slot));
  }

  snapshot(): { keys: Record<string, string>; headers: Record<string, string> } {
    return {
      keys: Object.fromEntries(this.apiKeys),
      headers: Object.fromEntries(this.headerValues),
    };
  }
}

export class FakeRuntime implements HostRuntime {
  lookupModel?: HostRuntime["lookupModel"];
  current: CurrentModelRef | undefined;
  applied: Array<{ next: GateState; previous: GateState | undefined }> = [];
  failNext = false;
  failMessage = "runtime apply failed";

  getCurrentModel(): CurrentModelRef | undefined {
    return this.current;
  }

  async applyState(next: GateState, previous: GateState | undefined): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error(this.failMessage);
    }
    this.applied.push({ next, previous });
  }
}

export async function makeTempDir(prefix = "customed-gate-test-"): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), prefix));
}

export interface TestEnv {
  agentDir: string;
  store: GateStore;
  secrets: MemorySecrets;
  runtime: FakeRuntime;
  service: GateService;
}

export async function makeServiceEnv(
  options: {
    host?: HostId;
    agentDir?: string;
    serverBaseUrl?: string;
    listTimeoutMs?: number;
    testTimeoutMs?: number;
    fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  } = {},
): Promise<TestEnv> {
  const host = options.host ?? "omp";
  const agentDir = options.agentDir ?? (await makeTempDir());
  const store = new GateStore(agentDir, host);
  const secrets = new MemorySecrets();
  const runtime = new FakeRuntime();
  const service = new GateService({
    host,
    store,
    secrets,
    runtime,
    listTimeoutMs: options.listTimeoutMs ?? 1500,
    testTimeoutMs: options.testTimeoutMs ?? 1500,
    fetchImpl: options.fetchImpl,
  });
  await service.load();
  return { agentDir, store, secrets, runtime, service };
}

export async function createProviderViaService(
  env: TestEnv,
  serverBaseUrl: string,
  options: {
    name?: string;
    protocol?: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
    apiKey?: string;
    baseUrl?: string;
    headers?: Array<{ slot: string; name: string; value: string | null }>;
    manual?: boolean;
  } = {},
): Promise<{ providerId: string; apiKey: string }> {
  const draft = {
    name: options.name ?? "主站",
    protocol: options.protocol ?? "openai-completions",
    baseUrl: options.baseUrl ?? `${serverBaseUrl}/v1`,
    apiKey: options.apiKey ?? "sk-test-1234567890",
    headers: options.headers ?? [],
    manual: options.manual === true,
  };
  const prepared = await env.service.prepareDraft(draft);
  if (!prepared.ok) throw new Error(`prepare failed: ${prepared.error}`);
  let remoteModels: RemoteModel[] | undefined;
  if (!draft.manual) {
    const fetched = await env.service.fetchModels(prepared.prepared);
    if (!fetched.ok) throw new Error(`fetch failed: ${fetched.message}`);
    remoteModels = fetched.value;
  }
  const committed = await env.service.commitAdd(prepared.prepared, { remoteModels });
  if (!committed.ok) throw new Error(`commit failed: ${committed.error}`);
  return { providerId: committed.provider.id, apiKey: draft.apiKey };
}
