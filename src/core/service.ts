import type { ModelLookup } from "./catalog.ts";
import type { FetchLike } from "./http.ts";
import {
  buildModelOverrideForSave,
  resolveModelParams,
  validateModelParamInput,
  type ModelParamInput,
} from "./knownModels.ts";
import { listModels, testModelChat, type ProtocolResult, type ProtocolCredentials } from "./protocols.ts";
import { GateStore } from "./store.ts";
import { syncModels } from "./sync.ts";
import {
  PROVIDER_ID_PREFIX,
  isProtocolId,
  type CurrentModelRef,
  type EffectiveModelParams,
  type ErrorKind,
  type GateState,
  type HeaderEntry,
  type HostId,
  type ModelParamsOverride,
  type ModelRecord,
  type ProviderRecord,
  type RemoteModel,
  type UpdateResult,
} from "./types.ts";
import {
  GateError,
  errorMessage,
  hasControlChars,
  isValidHeaderName,
  isValidHeaderValue,
  isPlainObject,
  maskSecret,
  shortId,
} from "./util.ts";
import { parseBaseUrl as parseUrl, requiresHttpRiskConfirmation } from "./url.ts";

export interface SecretBackend {
  readApiKey(providerId: string): Promise<string | undefined>;
  readHeaderValue(providerId: string, slot: string): Promise<string | undefined>;
  writeApiKey(providerId: string, key: string): Promise<void>;
  writeHeaderValue(providerId: string, slot: string, value: string): Promise<void>;
  deleteApiKey(providerId: string): Promise<void>;
  deleteHeaderValue(providerId: string, slot: string): Promise<void>;
}

export interface HostRuntime {
  lookupModel?: ModelLookup;
  getCurrentModel(): CurrentModelRef | undefined;
  applyState(next: GateState, previous: GateState | undefined): Promise<void>;
}

export interface HeaderDraft {
  slot: string;
  name: string;
  /** null means "keep the previously stored secret for this slot" (edit only). */
  value: string | null;
}

export interface ProviderDraft {
  id?: string;
  name: string;
  protocol: ProtocolId;
  baseUrl: string;
  apiKey: string;
  headers: HeaderDraft[];
  manual: boolean;
}

export type DraftField = "name" | "protocol" | "baseUrl" | "apiKey" | "headers" | "manual";

export interface NormalizedDraft {
  name: string;
  protocol: ProtocolId;
  baseUrl: string;
  apiKeyNew?: string;
  headers: HeaderDraft[];
  manual: boolean;
}

export interface PreparedDraft {
  mode: "add" | "edit";
  existing?: ProviderRecord;
  normalized: NormalizedDraft;
  resolved: ProtocolCredentials;
  resolvedHeaderValues: Record<string, string>;
  renameOnly: boolean;
  needsNetwork: boolean;
  manualSwitch: boolean;
  urlChanged: boolean;
  needsUrlCredentialConfirm: boolean;
  reuseKeyOnUrlChange: boolean;
  reusedHeaderCountOnUrlChange: number;
  requiresHttpRiskConfirmation: boolean;
}

export type PrepareResult =
  | { ok: true; prepared: PreparedDraft }
  | { ok: false; error: string; field?: DraftField };

export interface CommitOk {
  ok: true;
  provider: ProviderRecord;
  added?: string[];
  removed?: string[];
  metadataChanged?: boolean;
  currentModelRemoved?: boolean;
}

export interface CommitFail {
  ok: false;
  error: string;
}

export type CommitResult = CommitOk | CommitFail;

export interface ModelMutationResult {
  ok: boolean;
  error?: string;
  warning?: string;
  merged?: boolean;
  model?: ModelRecord;
  provider?: ProviderRecord;
}

export interface TestResult {
  ok: boolean;
  error?: string;
}

export interface GateServiceOptions {
  host: HostId;
  store: GateStore;
  secrets: SecretBackend;
  runtime: HostRuntime;
  fetchImpl?: FetchLike;
  listTimeoutMs?: number;
  testTimeoutMs?: number;
}

function serializeErrorForUser(error: unknown): string {
  const message = errorMessage(error);
  return message.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").slice(0, 300);
}

function redactSecrets(message: string, secretValues: Array<string | undefined>): string {
  let out = message;
  for (const secret of secretValues) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[已隐藏]");
    }
  }
  return out;
}

export function nextHeaderSlot(provider: ProviderRecord | undefined): string {
  let max = 0;
  for (const header of provider?.headers ?? []) {
    const match = /^h(\d+)$/.exec(header.slot);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `h${max + 1}`;
}

function failureNextStep(kind: ErrorKind): string {
  switch (kind) {
    case "auth":
      return "请检查 API Key 或服务商权限，修改后重试";
    case "unsupported":
      return "该地址不支持模型列表接口，可修改服务商并切换为手动模式";
    case "rate_limit":
      return "请稍后重试";
    case "timeout":
    case "network":
      return "请检查网络连接或 Base URL 后重试";
    case "server":
      return "服务端暂时异常，请稍后重试";
    case "redirect":
      return "请检查服务端重定向配置；为保护凭据未跟随跨来源重定向";
    case "http_risk":
      return "未确认明文 HTTP 风险，未发送请求";
    case "cancelled":
      return "请求已取消；可重试";
    case "parse":
    case "incomplete":
    case "empty":
      return "请检查服务响应后重试";
    default:
      return "请检查配置后重试";
  }
}

export class GateService {
  readonly host: HostId;
  readonly store: GateStore;
  readonly secrets: SecretBackend;
  readonly runtime: HostRuntime;
  readonly fetchImpl?: FetchLike;
  readonly listTimeoutMs?: number;
  readonly testTimeoutMs?: number;
  private state: GateState;
  private loadWarning?: string;

  constructor(options: GateServiceOptions) {
    this.host = options.host;
    this.store = options.store;
    this.secrets = options.secrets;
    this.runtime = options.runtime;
    this.fetchImpl = options.fetchImpl;
    this.listTimeoutMs = options.listTimeoutMs;
    this.testTimeoutMs = options.testTimeoutMs;
    this.state = { version: 1, host: options.host, providers: [] };
  }

  async load(): Promise<string | undefined> {
    try {
      this.state = await this.store.load();
      this.loadWarning = undefined;
    } catch (error) {
      this.state = { version: 1, host: this.host, providers: [] };
      this.loadWarning = `读取已保存配置失败：${serializeErrorForUser(error)}。当前以空配置启动；修复或备份状态文件前，请勿覆盖 ${this.store.filePath}`;
    }
    return this.loadWarning;
  }

  getLoadWarning(): string | undefined {
    return this.loadWarning;
  }

  getState(): GateState {
    return this.state;
  }

  getProviders(): readonly ProviderRecord[] {
    return this.state.providers;
  }

  getProvider(providerId: string): ProviderRecord | undefined {
    return this.state.providers.find((provider) => provider.id === providerId);
  }

  private async persistAndApply(
    nextState: GateState,
    previousState: GateState,
    actionLabel: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    this.state = nextState;
    try {
      await this.store.save(nextState);
      await this.runtime.applyState(nextState, previousState);
      return { ok: true };
    } catch (error) {
      this.state = previousState;
      try {
        await this.store.save(previousState);
      } catch {
        // best-effort rollback
      }
      try {
        await this.runtime.applyState(previousState, nextState);
      } catch {
        // best-effort rollback
      }
      const message = redactSecrets(serializeErrorForUser(error), []);
      return { ok: false, error: `${actionLabel}失败：${message}。已恢复原配置与原模型列表。` };
    }
  }

  async getMaskedKey(providerId: string): Promise<string> {
    const provider = this.getProvider(providerId);
    if (!provider) return "未设置";
    try {
      const key = await this.secrets.readApiKey(providerId);
      return maskSecret(key);
    } catch {
      return "未设置";
    }
  }

  private async resolveStoredCredentials(
    provider: ProviderRecord,
  ): Promise<{ ok: true; credentials: ProtocolCredentials } | { ok: false; kind: ErrorKind; message: string }> {
    let apiKey: string | undefined;
    try {
      apiKey = await this.secrets.readApiKey(provider.id);
    } catch {
      return { ok: false, kind: "missing_credentials", message: "无法读取宿主保存的 API Key" };
    }
    if (!apiKey) {
      return {
        ok: false,
        kind: "missing_credentials",
        message: "未找到该服务商保存的 API Key（凭据缺失，不会借用其他配置或另一宿主）",
      };
    }
    const headers: Record<string, string> = {};
    for (const header of provider.headers) {
      let value: string | undefined;
      try {
        value = await this.secrets.readHeaderValue(provider.id, header.slot);
      } catch {
        return { ok: false, kind: "missing_credentials", message: `无法读取自定义请求头「${header.name}」的值` };
      }
      if (!value) {
        return {
          ok: false,
          kind: "missing_credentials",
          message: `缺少自定义请求头「${header.name}」的敏感值（凭据缺失），请重新输入`,
        };
      }
      headers[header.name] = value;
    }
    return { ok: true, credentials: { apiKey, headers } };
  }

  async prepareDraft(draft: ProviderDraft): Promise<PrepareResult> {
    let existing: ProviderRecord | undefined;
    if (draft.id !== undefined) {
      existing = this.getProvider(draft.id);
      if (!existing) return { ok: false, error: "要修改的服务商不存在或已被删除", field: "name" };
    }

    const name = draft.name.trim();
    if (!name) return { ok: false, error: "请输入服务商名称", field: "name" };
    if (hasControlChars(name)) return { ok: false, error: "服务商名称包含无效控制字符", field: "name" };
    if (this.state.providers.some((provider) => provider.id !== existing?.id && provider.name === name)) {
      return { ok: false, error: `服务商名称「${name}」已存在，请使用不重复的名称`, field: "name" };
    }

    if (!isProtocolId(draft.protocol)) {
      return { ok: false, error: "请选择有效的 API 协议", field: "protocol" };
    }

    const parsedUrl = parseUrl(draft.baseUrl);
    if (!parsedUrl.ok) return { ok: false, error: parsedUrl.error, field: "baseUrl" };
    const baseUrl = parsedUrl.value.baseUrl;

    const apiKeyInput = draft.apiKey.trim();
    if (apiKeyInput && (hasControlChars(apiKeyInput) || /\s/.test(apiKeyInput))) {
      return { ok: false, error: "API Key 不能包含空白或控制字符", field: "apiKey" };
    }
    if (!existing && !apiKeyInput) {
      return { ok: false, error: "请输入 API Key", field: "apiKey" };
    }

    if (!Array.isArray(draft.headers) || draft.headers.length > 50) {
      return { ok: false, error: "自定义请求头数量超出限制（最多 50 个）", field: "headers" };
    }
    const existingSlots = new Set(existing?.headers.map((header) => header.slot) ?? []);
    const seenNames = new Set<string>();
    const seenSlots = new Set<string>();
    const normalizedHeaders: HeaderDraft[] = [];
    let headersChanged = false;

    for (const rawHeader of draft.headers) {
      if (!isPlainObject(rawHeader) || typeof rawHeader.slot !== "string" || typeof rawHeader.name !== "string") {
        return { ok: false, error: "自定义请求头数据无效", field: "headers" };
      }
      const headerName = rawHeader.name.trim();
      if (!headerName || !isValidHeaderName(headerName)) {
        return { ok: false, error: "自定义请求头名称无效（仅支持 HTTP 头字段字符）", field: "headers" };
      }
      const nameKey = headerName.toLowerCase();
      if (seenNames.has(nameKey)) {
        return { ok: false, error: `自定义请求头名称重复：${headerName}`, field: "headers" };
      }
      seenNames.add(nameKey);
      const slot = rawHeader.slot.trim();
      if (!slot || !/^h\d+$/.test(slot) || seenSlots.has(slot)) {
        return { ok: false, error: "自定义请求头条目无效", field: "headers" };
      }
      seenSlots.add(slot);

      let value: string | null;
      if (rawHeader.value === null) {
        if (!existing || !existingSlots.has(slot)) {
          return { ok: false, error: `请填写自定义请求头「${headerName}」的值`, field: "headers" };
        }
        const existingEntry = existing.headers.find((h) => h.slot === slot);
        if (!existingEntry || existingEntry.name !== headerName) {
          headersChanged = true;
        }
        value = null;
      } else if (typeof rawHeader.value === "string") {
        const trimmed = rawHeader.value.trim();
        if (!trimmed) return { ok: false, error: `请填写自定义请求头「${headerName}」的值`, field: "headers" };
        if (!isValidHeaderValue(trimmed)) {
          return { ok: false, error: `自定义请求头「${headerName}」的值包含无效字符`, field: "headers" };
        }
        value = trimmed;
        headersChanged = true;
      } else {
        return { ok: false, error: "自定义请求头数据无效", field: "headers" };
      }
      normalizedHeaders.push({ slot, name: headerName, value });
    }

    if (existing) {
      if (normalizedHeaders.length !== existing.headers.length) headersChanged = true;
      const existingBySlot = new Map(existing.headers.map((header) => [header.slot, header]));
      for (const header of normalizedHeaders) {
        const old = existingBySlot.get(header.slot);
        if (!old || old.name !== header.name || header.value !== null) headersChanged = true;
      }
    }

    const manual = draft.manual === true;
    const renameOnly =
      !!existing &&
      !apiKeyInput &&
      !headersChanged &&
      existing.baseUrl === baseUrl &&
      existing.protocol === draft.protocol &&
      existing.manual === manual;

    // Resolve stored secrets only where needed; always fail closed otherwise.
    let existingKey: string | undefined;
    let existingKeyRead = false;
    const readExistingKey = async (): Promise<string | undefined> => {
      if (!existingKeyRead) {
        existingKeyRead = true;
        existingKey = existing ? await this.secrets.readApiKey(existing.id) : undefined;
      }
      return existingKey;
    };

    let resolvedKey: string;
    if (apiKeyInput) {
      resolvedKey = apiKeyInput;
    } else if (existing) {
      const oldKey = await readExistingKey();
      if (!oldKey && !renameOnly) {
        return {
          ok: false,
          error: "未找到已保存的 API Key，请重新输入（不会回退读取其他配置或另一宿主）",
          field: "apiKey",
        };
      }
      resolvedKey = oldKey ?? "";
    } else {
      return { ok: false, error: "请输入 API Key", field: "apiKey" };
    }

    const resolvedHeaders: Record<string, string> = {};
    const resolvedHeaderValues: Record<string, string> = {};
    for (const header of normalizedHeaders) {
      let value: string;
      if (header.value !== null) {
        value = header.value;
      } else {
        if (!existing) return { ok: false, error: "自定义请求头缺少值", field: "headers" };
        let stored: string | undefined;
        try {
          stored = await this.secrets.readHeaderValue(existing.id, header.slot);
        } catch {
          stored = undefined;
        }
        if (!stored) {
          return {
            ok: false,
            error: `缺少已保存的自定义请求头「${header.name}」的敏感值，请重新输入`,
            field: "headers",
          };
        }
        value = stored;
      }
      resolvedHeaders[header.name] = value;
      resolvedHeaderValues[header.slot] = value;
    }

    const urlChanged = !!existing && existing.baseUrl !== baseUrl;
    const reusedHeaderCountOnUrlChange = normalizedHeaders.filter((header) => header.value === null).length;
    const reuseKeyOnUrlChange = !!existing && !apiKeyInput;
    const needsUrlCredentialConfirm =
      urlChanged &&
      !!existing &&
      (reuseKeyOnUrlChange || reusedHeaderCountOnUrlChange > 0) &&
      (resolvedKey !== "" || reusedHeaderCountOnUrlChange > 0);

    const manualSwitch = !!existing && !existing.manual && manual;
    const needsNetwork = !manual && !renameOnly;
    const normalized: NormalizedDraft = {
      name,
      protocol: draft.protocol,
      baseUrl,
      apiKeyNew: apiKeyInput ? apiKeyInput : undefined,
      headers: normalizedHeaders,
      manual,
    };

    return {
      ok: true,
      prepared: {
        mode: existing ? "edit" : "add",
        existing,
        normalized,
        resolved: { apiKey: resolvedKey, headers: resolvedHeaders },
        resolvedHeaderValues,
        renameOnly,
        needsNetwork,
        manualSwitch,
        urlChanged,
        needsUrlCredentialConfirm,
        reuseKeyOnUrlChange,
        reusedHeaderCountOnUrlChange,
        requiresHttpRiskConfirmation: requiresHttpRiskConfirmation(baseUrl),
      },
    };
  }

  async fetchModels(prepared: PreparedDraft): Promise<ProtocolResult<RemoteModel[]>> {
    return listModels({
      baseUrl: prepared.normalized.baseUrl,
      protocol: prepared.normalized.protocol,
      credentials: prepared.resolved,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.listTimeoutMs,
    });
  }

  private buildHeadersMetadata(headers: HeaderDraft[]): HeaderEntry[] {
    return headers.map((header) => ({ name: header.name, slot: header.slot }));
  }

  private generateProviderId(): string {
    for (let attempt = 0; attempt < 20; attempt++) {
      const id = `${PROVIDER_ID_PREFIX}${shortId(6)}`;
      if (!this.getProvider(id)) return id;
    }
    return `${PROVIDER_ID_PREFIX}${Date.now().toString(36)}${shortId(4)}`;
  }

  async commitAdd(
    prepared: PreparedDraft,
    options?: { remoteModels?: RemoteModel[]; manualOverride?: boolean },
  ): Promise<CommitResult> {
    if (prepared.mode !== "add") return { ok: false, error: "内部错误：提交的不是新增配置" };
    const previousState = this.state;
    const manual = options?.manualOverride === true ? true : prepared.normalized.manual;
    let models: ModelRecord[] = [];
    if (!manual) {
      if (!options?.remoteModels) {
        return { ok: false, error: "尚未获取到有效的模型列表，未保存配置" };
      }
      models = syncModels([], options.remoteModels).models;
      if (!models.length) return { ok: false, error: "服务端返回了空模型列表，未保存配置" };
    }
    const now = Date.now();
    const provider: ProviderRecord = {
      id: this.generateProviderId(),
      name: prepared.normalized.name,
      baseUrl: prepared.normalized.baseUrl,
      protocol: prepared.normalized.protocol,
      manual,
      headers: this.buildHeadersMetadata(prepared.normalized.headers),
      models,
      createdAt: now,
      updatedAt: now,
    };
    const nextState: GateState = {
      ...previousState,
      providers: [...previousState.providers, provider],
    };

    const allSecretValues = [prepared.resolved.apiKey, ...Object.values(prepared.resolvedHeaderValues)];
    let wroteAnything = false;
    try {
      wroteAnything = true;
      await this.secrets.writeApiKey(provider.id, prepared.resolved.apiKey);
      for (const header of provider.headers) {
        const value = prepared.resolvedHeaderValues[header.slot];
        await this.secrets.writeHeaderValue(provider.id, header.slot, value);
      }
      const persisted = await this.persistAndApply(nextState, previousState, "保存服务商");
      if (!persisted.ok) {
        // persistAndApply already restored state/runtime; clean up new provider secrets.
        try {
          await this.deleteSecretsBestEffort(provider.id, provider.headers.map((h) => h.slot));
        } catch {
          // ignore
        }
        return { ok: false, error: persisted.error };
      }
      return { ok: true, provider };
    } catch (error) {
      this.state = previousState;
      if (wroteAnything) {
        try {
          await this.deleteSecretsBestEffort(provider.id, provider.headers.map((h) => h.slot));
        } catch {
          // ignore
        }
      }
      try {
        await this.store.save(previousState);
      } catch {
        // ignore
      }
      try {
        await this.runtime.applyState(previousState, nextState);
      } catch {
        // ignore
      }
      const message = redactSecrets(serializeErrorForUser(error), allSecretValues);
      return { ok: false, error: `保存服务商失败：${message}。未保留残余配置或凭据。` };
    }
  }

  private async deleteSecretsBestEffort(providerId: string, slots: string[]): Promise<void> {
    await this.secrets.deleteApiKey(providerId);
    for (const slot of slots) {
      await this.secrets.deleteHeaderValue(providerId, slot);
    }
  }

  async commitEdit(
    prepared: PreparedDraft,
    options?: { remoteModels?: RemoteModel[]; manualOverride?: boolean },
  ): Promise<CommitResult> {
    if (prepared.mode !== "edit" || !prepared.existing) {
      return { ok: false, error: "内部错误：提交的不是修改配置" };
    }
    const previousState = this.state;
    const existing = this.getProvider(prepared.existing.id) ?? prepared.existing;
    const manual = options?.manualOverride === true ? true : prepared.normalized.manual;
    const now = Date.now();

    let models = existing.models;
    let added: string[] | undefined;
    let removed: string[] | undefined;
    let metadataChanged = false;
    let currentModelRemoved = false;

    if (!manual && !prepared.renameOnly) {
      if (!options?.remoteModels) {
        return { ok: false, error: "尚未获取到有效的模型列表，未保存修改" };
      }
      const synced = syncModels(existing.models, options.remoteModels);
      models = synced.models;
      added = synced.added;
      removed = synced.removed;
      metadataChanged = synced.metadataChanged;
      const current = this.runtime.getCurrentModel();
      if (current && current.providerId === existing.id && synced.removed.includes(current.modelId)) {
        currentModelRemoved = true;
      }
    } else if (!manual && prepared.renameOnly) {
      // rename-only keeps models untouched
    } else {
      // manual mode: preserve existing models untouched
    }

    const updated: ProviderRecord = {
      id: existing.id,
      name: prepared.normalized.name,
      baseUrl: prepared.normalized.baseUrl,
      protocol: prepared.normalized.protocol,
      manual,
      headers: this.buildHeadersMetadata(prepared.normalized.headers),
      models,
      createdAt: existing.createdAt,
      updatedAt: now,
    };
    const nextState: GateState = {
      ...previousState,
      providers: previousState.providers.map((provider) => (provider.id === existing.id ? updated : provider)),
    };

    if (prepared.renameOnly) {
      const persisted = await this.persistAndApply(nextState, previousState, "保存修改");
      if (!persisted.ok) return { ok: false, error: persisted.error };
      return { ok: true, provider: updated };
    }

    // Snapshot old secrets for rollback and apply secret changes.
    const oldKey = await this.secrets.readApiKey(existing.id);
    const touchedSlots = new Set<string>();
    const oldHeaderValues = new Map<string, string | undefined>();
    const removedSlots = existing.headers
      .map((header) => header.slot)
      .filter((slot) => !updated.headers.some((header) => header.slot === slot));
    for (const header of updated.headers) {
      if (!oldHeaderValues.has(header.slot)) {
        oldHeaderValues.set(header.slot, await this.secrets.readHeaderValue(existing.id, header.slot));
      }
    }
    for (const slot of removedSlots) {
      if (!oldHeaderValues.has(slot)) {
        oldHeaderValues.set(slot, await this.secrets.readHeaderValue(existing.id, slot));
      }
    }

    const allSecretValues = [
      prepared.normalized.apiKeyNew,
      ...Object.values(prepared.resolvedHeaderValues),
    ];
    let keyWritten = false;
    try {
      if (prepared.normalized.apiKeyNew !== undefined) {
        await this.secrets.writeApiKey(existing.id, prepared.normalized.apiKeyNew);
        keyWritten = true;
      }
      for (const header of updated.headers) {
        const newValue = prepared.resolvedHeaderValues[header.slot];
        const oldValue = oldHeaderValues.get(header.slot);
        if (oldValue !== newValue) {
          touchedSlots.add(header.slot);
          await this.secrets.writeHeaderValue(existing.id, header.slot, newValue);
        }
      }
      for (const slot of removedSlots) {
        touchedSlots.add(slot);
        await this.secrets.deleteHeaderValue(existing.id, slot);
      }

      const persisted = await this.persistAndApply(nextState, previousState, "保存修改");
      if (!persisted.ok) {
        await this.restoreSecrets(existing.id, keyWritten ? oldKey : undefined, keyWritten, touchedSlots, oldHeaderValues);
        return { ok: false, error: persisted.error };
      }
      return { ok: true, provider: updated, added, removed, metadataChanged, currentModelRemoved };
    } catch (error) {
      this.state = previousState;
      await this.restoreSecrets(existing.id, oldKey, keyWritten, touchedSlots, oldHeaderValues);
      try {
        await this.store.save(previousState);
      } catch {
        // ignore
      }
      try {
        await this.runtime.applyState(previousState, nextState);
      } catch {
        // ignore
      }
      const message = redactSecrets(serializeErrorForUser(error), allSecretValues);
      return { ok: false, error: `保存修改失败：${message}。已恢复原配置、原凭据和原模型列表。` };
    }
  }

  private async restoreSecrets(
    providerId: string,
    oldKey: string | undefined,
    keyWritten: boolean,
    touchedSlots: Set<string>,
    oldHeaderValues: Map<string, string | undefined>,
  ): Promise<void> {
    try {
      if (keyWritten) {
        if (oldKey !== undefined) await this.secrets.writeApiKey(providerId, oldKey);
        else await this.secrets.deleteApiKey(providerId);
      }
    } catch {
      // best effort
    }
    for (const slot of touchedSlots) {
      try {
        const oldValue = oldHeaderValues.get(slot);
        if (oldValue !== undefined) await this.secrets.writeHeaderValue(providerId, slot, oldValue);
        else await this.secrets.deleteHeaderValue(providerId, slot);
      } catch {
        // best effort
      }
    }
  }

  async commitDelete(providerId: string): Promise<CommitResult> {
    const provider = this.getProvider(providerId);
    if (!provider) return { ok: false, error: "服务商不存在或已被删除" };
    const current = this.runtime.getCurrentModel();
    if (current && current.providerId === providerId) {
      return {
        ok: false,
        error: `「${provider.name}」正在使用中，无法删除。请先通过 /model 切换模型，未更改任何数据。`,
      };
    }
    const previousState = this.state;
    const nextState: GateState = {
      ...previousState,
      providers: previousState.providers.filter((item) => item.id !== providerId),
    };

    const oldKey = await this.secrets.readApiKey(providerId).catch(() => undefined);
    const oldHeaders = new Map<string, string | undefined>();
    for (const header of provider.headers) {
      oldHeaders.set(header.slot, await this.secrets.readHeaderValue(providerId, header.slot).catch(() => undefined));
    }

    const persisted = await this.persistAndApply(nextState, previousState, "删除服务商");
    if (!persisted.ok) return { ok: false, error: persisted.error };

    try {
      await this.secrets.deleteApiKey(providerId);
      for (const header of provider.headers) {
        await this.secrets.deleteHeaderValue(providerId, header.slot);
      }
    } catch (error) {
      // Restore state and secrets; never report deletion success on failure.
      this.state = previousState;
      try {
        await this.store.save(previousState);
      } catch {
        // ignore
      }
      try {
        await this.runtime.applyState(previousState, nextState);
      } catch {
        // ignore
      }
      try {
        if (oldKey !== undefined) await this.secrets.writeApiKey(providerId, oldKey);
        for (const header of provider.headers) {
          const val = oldHeaders.get(header.slot);
          if (val !== undefined) await this.secrets.writeHeaderValue(providerId, header.slot, val);
        }
      } catch {
        // ignore
      }
      const message = redactSecrets(serializeErrorForUser(error), [oldKey, ...oldHeaders.values()]);
      return { ok: false, error: `删除服务商失败：${message}。已保留原配置与原模型列表。` };
    }
    return { ok: true, provider };
  }

  async updateProviderModels(
    providerId: string,
    onPhase?: (message: string) => void,
  ): Promise<UpdateResult> {
    const provider = this.getProvider(providerId);
    if (!provider) {
      return {
        providerId,
        name: providerId,
        status: "failed",
        added: [],
        removed: [],
        reason: "服务商不存在或已被删除",
        preserved: "未更改任何数据",
      };
    }
    if (provider.manual) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: "skipped",
        added: [],
        removed: [],
        reason: "手动模式：该服务商不提供模型列表，保留手动模型",
        preserved: `已保留现有 ${provider.models.length} 个模型`,
        nextStep: "如需更新，请在修改服务商中关闭手动模式",
      };
    }
    onPhase?.(`正在获取模型列表 · ${provider.name}`);
    const creds = await this.resolveStoredCredentials(provider);
    if (!creds.ok) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: "failed",
        added: [],
        removed: [],
        reason: creds.message,
        preserved: `已保留原模型列表（共 ${provider.models.length} 个）`,
        nextStep: "请在 /gate 中修改服务商并重新输入凭据后重试",
      };
    }
    const result = await listModels({
      baseUrl: provider.baseUrl,
      protocol: provider.protocol,
      credentials: creds.credentials,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.listTimeoutMs,
    });
    if (!result.ok) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: "failed",
        added: [],
        removed: [],
        reason: result.message,
        preserved: `已保留原模型列表（共 ${provider.models.length} 个）`,
        nextStep: failureNextStep(result.kind),
      };
    }

    const previousState = this.state;
    const synced = syncModels(provider.models, result.value);
    const now = Date.now();
    const updated: ProviderRecord = { ...provider, models: synced.models, updatedAt: now };
    const nextState: GateState = {
      ...previousState,
      providers: previousState.providers.map((item) => (item.id === provider.id ? updated : item)),
    };
    const current = this.runtime.getCurrentModel();
    const currentModelRemoved =
      !!current && current.providerId === provider.id && synced.removed.includes(current.modelId);

    onPhase?.(`正在应用模型列表 · ${provider.name}`);
    const persisted = await this.persistAndApply(nextState, previousState, "应用模型更新");
    if (!persisted.ok) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: "failed",
        added: [],
        removed: [],
        reason: persisted.error,
        preserved: `已保留原模型列表（共 ${provider.models.length} 个）`,
        nextStep: "请稍后重试",
      };
    }

    const changed = synced.metadataChanged || synced.added.length > 0 || synced.removed.length > 0;
    return {
      providerId: provider.id,
      name: provider.name,
      status: changed ? "updated" : "unchanged",
      added: synced.added,
      removed: synced.removed,
      currentModelRemoved,
      reason: changed ? undefined : "模型列表无变化",
    };
  }

  async updateAllProviders(
    onProgress?: (progress: { index: number; total: number; name: string; phase: string }) => void,
  ): Promise<UpdateResult[]> {
    const providers = [...this.state.providers];
    const results: UpdateResult[] = [];
    for (let index = 0; index < providers.length; index++) {
      const provider = providers[index];
      onProgress?.({
        index: index + 1,
        total: providers.length,
        name: provider.name,
        phase: "开始",
      });
      const result = await this.updateProviderModels(provider.id, (phase) => {
        onProgress?.({ index: index + 1, total: providers.length, name: provider.name, phase });
      });
      results.push(result);
    }
    return results;
  }

  async testProviderModel(providerId: string, modelId: string): Promise<TestResult> {
    const provider = this.getProvider(providerId);
    if (!provider) return { ok: false, error: "服务商不存在或已被删除" };
    const model = provider.models.find((item) => item.id === modelId);
    if (!model) return { ok: false, error: `模型「${modelId}」不存在，请检查模型列表` };
    if (!model.enabled) return { ok: false, error: `模型「${modelId}」已禁用，请先启用后再测试` };
    const creds = await this.resolveStoredCredentials(provider);
    if (!creds.ok) return { ok: false, error: creds.message };
    const result = await testModelChat({
      baseUrl: provider.baseUrl,
      protocol: provider.protocol,
      modelId,
      credentials: creds.credentials,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.testTimeoutMs,
    });
    if (!result.ok) {
      return { ok: false, error: `${result.message}。仅本次测试失败，未更改当前会话模型或配置。` };
    }
    return { ok: true };
  }

  private async applyModelMutation(
    providerId: string,
    mutate: (provider: ProviderRecord, current: CurrentModelRef | undefined) => {
      provider: ProviderRecord;
      warning?: string;
    },
    actionLabel: string,
  ): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const previousState = this.state;
    const provider = this.getProvider(providerId);
    if (!provider) return { ok: false, error: "服务商不存在或已被删除" };
    const current = this.runtime.getCurrentModel();
    let mutated;
    try {
      mutated = mutate(provider, current);
    } catch (error) {
      return { ok: false, error: serializeErrorForUser(error) };
    }
    const nextState: GateState = {
      ...previousState,
      providers: previousState.providers.map((item) =>
        item.id === providerId ? mutated.provider : item,
      ),
    };
    const persisted = await this.persistAndApply(nextState, previousState, actionLabel);
    if (!persisted.ok) return { ok: false, error: persisted.error };
    return { ok: true, warning: mutated.warning };
  }

  async setModelEnabled(providerId: string, modelId: string, enabled: boolean): Promise<ModelMutationResult> {
    let targetModel: ModelRecord | undefined;
    const result = await this.applyModelMutation(
      providerId,
      (provider, current) => {
        const index = provider.models.findIndex((model) => model.id === modelId);
        if (index < 0) throw new Error(`模型「${modelId}」不存在`);
        const existing = provider.models[index];
        targetModel = { ...existing, enabled };
        const models = provider.models.slice();
        models[index] = targetModel;
        let warning: string | undefined;
        if (!enabled && current && current.providerId === providerId && current.modelId === modelId) {
          warning = `已禁用当前会话模型「${modelId}」，请通过 /model 重新选择；不会自动切换模型或重发对话。`;
        }
        return { provider: { ...provider, models, updatedAt: Date.now() }, warning };
      },
      "应用模型启用状态",
    );
    if (!result.ok) return result;
    return { ok: true, warning: result.warning, model: targetModel, provider: this.getProvider(providerId) };
  }

  async setAllModelsEnabled(providerId: string, enabled: boolean): Promise<ModelMutationResult> {
    const result = await this.applyModelMutation(
      providerId,
      (provider, current) => {
        const models = provider.models.map((model) => ({ ...model, enabled }));
        let warning: string | undefined;
        if (!enabled && current && current.providerId === providerId) {
          warning = `已禁用当前会话模型「${current.modelId}」，请通过 /model 重新选择；不会自动切换模型或重发对话。`;
        }
        return { provider: { ...provider, models, updatedAt: Date.now() }, warning };
      },
      "批量更新模型启用状态",
    );
    if (!result.ok) return result;
    return { ok: true, warning: result.warning, provider: this.getProvider(providerId) };
  }

  async saveManualModel(
    providerId: string,
    input: ModelParamInput & { id: string; editing?: boolean },
  ): Promise<ModelMutationResult> {
    const id = input.id.trim();
    if (!id) return { ok: false, error: "请输入模型 ID" };
    if (hasControlChars(id)) return { ok: false, error: "模型 ID 不能包含控制字符" };
    if (/\s/.test(id)) return { ok: false, error: "模型 ID 不能包含空白字符" };
    const validation = validateModelParamInput(input);
    if (validation) return { ok: false, error: validation };

    let savedModel: ModelRecord | undefined;
    let merged = false;
    let warning: string | undefined;
    const result = await this.applyModelMutation(
      providerId,
      (provider) => {
        const existingIndex = provider.models.findIndex((model) => model.id === id);
        const existing = existingIndex >= 0 ? provider.models[existingIndex] : undefined;
        if (input.editing && !existing) throw new Error(`模型「${id}」不存在，无法修改参数`);
        const params = buildModelOverrideForSave(id, existing, input, this.runtime.lookupModel?.(id));
        merged = !!existing && !input.editing;
        savedModel = existing
          ? { ...existing, manual: existing.manual || merged, params }
          : { id, enabled: true, manual: true, params };
        const models = provider.models.slice();
        if (existingIndex >= 0) models[existingIndex] = savedModel;
        else models.push(savedModel);
        return {
          provider: { ...provider, models, updatedAt: Date.now() },
          warning,
        };
      },
      "保存模型",
    );
    if (!result.ok) return result;
    return {
      ok: true,
      warning,
      merged,
      model: savedModel,
      provider: this.getProvider(providerId),
    };
  }

  getCurrentModel(): CurrentModelRef | undefined {
    return this.runtime.getCurrentModel();
  }

  effectiveParams(model: RemoteModel & { params?: ModelParamsOverride }): EffectiveModelParams {
    return resolveModelParams(model.id, model.params, model.discovered, this.runtime.lookupModel?.(model.id));
  }
}
