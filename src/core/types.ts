export const HOSTS = ["omp", "pi"] as const;
export type HostId = (typeof HOSTS)[number];

export const PROTOCOL_IDS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;
export type ProtocolId = (typeof PROTOCOL_IDS)[number];

export interface ProtocolInfo {
  id: ProtocolId;
  label: string;
}

export const PROTOCOLS: readonly ProtocolInfo[] = [
  { id: "openai-completions", label: "OpenAI Chat Completions" },
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic Messages" },
  { id: "google-generative-ai", label: "Google Gemini" },
];

export function isProtocolId(value: unknown): value is ProtocolId {
  return typeof value === "string" && (PROTOCOL_IDS as readonly string[]).includes(value);
}

export function protocolLabel(protocol: ProtocolId): string {
  return PROTOCOLS.find((item) => item.id === protocol)?.label ?? protocol;
}

export const LOGIN_PROVIDER_ID = "customed-gate";
export const LOGIN_PROVIDER_NAME = "Customed Gate · 自定义服务商";
export const PROVIDER_ID_PREFIX = "customed-gate-";
export const STATE_VERSION = 1;

/** Non-sensitive persisted header metadata. The value itself only lives in host credentials. */
export interface HeaderEntry {
  name: string;
  slot: string;
}

export interface ModelParamsOverride {
  contextWindow?: number;
  maxOutput?: number;
  images?: boolean;
  reasoning?: boolean;
  /** undefined = not overridden; null = explicitly unknown; number = explicit USD / 1M tokens. */
  inputCost?: number | null;
  outputCost?: number | null;
}

export interface RemoteModel {
  id: string;
  /** Validated fields from this provider's last complete model list, never user overrides. */
  discovered?: Partial<EffectiveModelParams>;
}

export interface ModelRecord extends RemoteModel {
  enabled: boolean;
  manual: boolean;
  params: ModelParamsOverride;
}

export interface ProviderRecord {
  id: string;
  name: string;
  baseUrl: string;
  protocol: ProtocolId;
  manual: boolean;
  headers: HeaderEntry[];
  models: ModelRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface GateState {
  version: number;
  host: HostId;
  providers: ProviderRecord[];
}

export interface EffectiveModelParams {
  contextWindow: number;
  maxOutput: number;
  images: boolean;
  reasoning: boolean;
  inputCost?: number;
  outputCost?: number;
}

export function emptyState(host: HostId): GateState {
  return { version: STATE_VERSION, host, providers: [] };
}

export type ErrorKind =
  | "validation"
  | "auth"
  | "unsupported"
  | "rate_limit"
  | "timeout"
  | "network"
  | "server"
  | "http"
  | "parse"
  | "empty"
  | "incomplete"
  | "redirect"
  | "http_risk"
  | "storage"
  | "apply"
  | "missing_credentials"
  | "cancelled"
  | "conflict";

export interface UpdateResult {
  providerId: string;
  name: string;
  status: "updated" | "unchanged" | "skipped" | "failed";
  added: string[];
  removed: string[];
  reason?: string;
  preserved?: string;
  nextStep?: string;
  currentModelRemoved?: boolean;
  removedIdsIncludingCurrent?: string[];
}

export interface CurrentModelRef {
  providerId: string;
  modelId: string;
}
