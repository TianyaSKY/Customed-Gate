import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  HOSTS,
  STATE_VERSION,
  emptyState,
  isProtocolId,
  type GateState,
  type HeaderEntry,
  type HostId,
  type ModelParamsOverride,
  type ModelRecord,
  type ProviderRecord,
  type RemoteModel,
} from "./types.ts";
import { GateError, shortId } from "./util.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeParams(raw: unknown): ModelParamsOverride {
  if (!isRecord(raw)) return {};
  const params: ModelParamsOverride = {};
  if (typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow)) {
    params.contextWindow = raw.contextWindow;
  }
  if (typeof raw.maxOutput === "number" && Number.isFinite(raw.maxOutput)) {
    params.maxOutput = raw.maxOutput;
  }
  if (typeof raw.images === "boolean") params.images = raw.images;
  if (typeof raw.reasoning === "boolean") params.reasoning = raw.reasoning;
  if (raw.inputCost === null) params.inputCost = null;
  else if (typeof raw.inputCost === "number" && Number.isFinite(raw.inputCost)) params.inputCost = raw.inputCost;
  if (raw.outputCost === null) params.outputCost = null;
  else if (typeof raw.outputCost === "number" && Number.isFinite(raw.outputCost)) params.outputCost = raw.outputCost;
  return params;
}

function sanitizeDiscovered(raw: unknown): RemoteModel["discovered"] {
  if (!isRecord(raw)) return undefined;
  const params: NonNullable<RemoteModel["discovered"]> = {};
  for (const key of ["contextWindow", "maxOutput"] as const) {
    const value = raw[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) params[key] = value;
  }
  if (typeof raw.images === "boolean") params.images = raw.images;
  if (typeof raw.reasoning === "boolean") params.reasoning = raw.reasoning;
  for (const key of ["inputCost", "outputCost"] as const) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) params[key] = value;
  }
  return Object.keys(params).length ? params : undefined;
}

function sanitizeModel(raw: unknown): ModelRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== "string" || !raw.id.trim()) return undefined;
  const model: ModelRecord = {
    id: raw.id,
    enabled: raw.enabled !== false,
    manual: raw.manual === true,
    params: sanitizeParams(raw.params),
  };
  const discovered = sanitizeDiscovered(raw.discovered);
  if (discovered) model.discovered = discovered;
  return model;
}

function sanitizeHeaders(raw: unknown): HeaderEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const headers: HeaderEntry[] = [];
  const slots = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return undefined;
    if (typeof item.name !== "string" || typeof item.slot !== "string") return undefined;
    if (!item.name || !item.slot || slots.has(item.slot)) return undefined;
    slots.add(item.slot);
    headers.push({ name: item.name, slot: item.slot });
  }
  return headers;
}

function sanitizeProvider(raw: unknown, host: HostId): ProviderRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== "string" || !raw.id.trim()) return undefined;
  if (typeof raw.name !== "string" || !raw.name.trim()) return undefined;
  if (typeof raw.baseUrl !== "string") return undefined;
  if (!isProtocolId(raw.protocol)) return undefined;
  if (raw.host !== undefined && raw.host !== host) return undefined;
  const headers = sanitizeHeaders(raw.headers);
  if (!headers) return undefined;
  if (!Array.isArray(raw.models)) return undefined;
  const models: ModelRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw.models) {
    const model = sanitizeModel(item);
    if (!model) return undefined;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return {
    id: raw.id,
    name: raw.name,
    baseUrl: raw.baseUrl,
    protocol: raw.protocol,
    manual: raw.manual === true,
    headers,
    models,
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
}

export function parseState(raw: unknown, host: HostId): GateState {
  if (!isRecord(raw)) throw new GateError("storage", "状态文件格式无效");
  if (raw.version !== STATE_VERSION) throw new GateError("storage", "状态文件版本不受支持");
  if (!HOSTS.includes(raw.host as HostId)) throw new GateError("storage", "状态文件缺少宿主标识");
  if (raw.host !== host) {
    throw new GateError("storage", "状态文件属于其他宿主，已拒绝读取以实现宿主隔离");
  }
  if (!Array.isArray(raw.providers)) throw new GateError("storage", "状态文件服务商列表无效");
  const providers: ProviderRecord[] = [];
  const ids = new Set<string>();
  for (const item of raw.providers) {
    const provider = sanitizeProvider(item, host);
    if (!provider) throw new GateError("storage", "状态文件包含无效的服务商配置");
    if (ids.has(provider.id)) throw new GateError("storage", "状态文件包含重复的服务商身份");
    ids.add(provider.id);
    providers.push(provider);
  }
  return { version: STATE_VERSION, host, providers };
}

export class GateStore {
  readonly host: HostId;
  readonly baseDir: string;
  readonly dir: string;
  readonly filePath: string;

  constructor(agentDir: string, host: HostId) {
    this.host = host;
    this.baseDir = agentDir;
    this.dir = path.join(agentDir, "customed-gate", host);
    this.filePath = path.join(this.dir, "state.json");
  }

  async load(): Promise<GateState> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState(this.host);
      throw new GateError("storage", "无法读取 Customed Gate 状态文件");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new GateError("storage", "Customed Gate 状态文件损坏（不是有效 JSON）");
    }
    return parseState(parsed, this.host);
  }

  async save(state: GateState): Promise<void> {
    const payload: GateState = { ...state, version: STATE_VERSION, host: this.host };
    const json = JSON.stringify(payload, (key, value) => key === "discovered" ? sanitizeDiscovered(value) : value, 2) + "\n";
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      await chmod(this.dir, 0o700);
    } catch {
      // best effort on filesystems without chmod
    }
    const tmpPath = path.join(this.dir, `.state.${process.pid}.${shortId(4)}.tmp`);
    let handle;
    try {
      handle = await open(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
      await handle.writeFile(json, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tmpPath, this.filePath);
      try {
        await chmod(this.filePath, 0o600);
      } catch {
        // best effort
      }
    } catch (error) {
      try {
        if (handle) await handle.close();
      } catch {
        // ignore
      }
      try {
        await unlink(tmpPath);
      } catch {
        // ignore
      }
      throw new GateError("storage", "无法写入 Customed Gate 状态文件");
    }
  }
}
