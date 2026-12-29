import { appendText, backspaceText, parseKey, type KeyEvent } from "./input.ts";
import {
  defaultParamsFor,
  formatNumber,
  resolveModelParams,
  validateModelParamInput,
} from "./knownModels.ts";
import {
  COLORS,
  bg,
  blankLine,
  bold,
  fg,
  styledLine,
  type RGB,
} from "./render.ts";
import { GateService, nextHeaderSlot, type PreparedDraft, type ProviderDraft } from "./service.ts";
import {
  PROTOCOLS,
  protocolLabel,
  type EffectiveModelParams,
  type ErrorKind,
  type HeaderEntry,
  type ModelRecord,
  type ProtocolId,
  type ProviderRecord,
  type UpdateResult,
} from "./types.ts";
import { httpRiskText, requiresHttpRiskConfirmation } from "./url.ts";
import {
  GateError,
  errorMessage,
  formatCountList,
  hasControlChars,
  isValidHeaderName,
  isValidHeaderValue,
  maskSecret,
  padEndVisible,
  parsePositiveInt,
  parsePrice,
  safeText,
  shortMask,
  truncateVisible,
  visibleWidth,
  wrapText,
} from "./util.ts";

export interface GateAppResult {
  added?: boolean;
  providerId?: string;
}

export interface GateAppDeps {
  hostLabel: string;
  service: GateService;
  requestRender(): void;
  close(result?: GateAppResult): void;
  getSize(): { columns: number; rows: number };
  loginFlow?: boolean;
}

export type GateInitialAction =
  | { type: "home"; notice?: string; noticeTone?: FlashTone }
  | { type: "add" }
  | { type: "pick"; purpose: PickPurpose }
  | { type: "updateAll" };

type FlashTone = "info" | "success" | "error" | "warning";

interface Flash {
  tone: FlashTone;
  text: string;
}

type PickPurpose = "edit" | "delete" | "models" | "update";

interface HeaderDraft {
  slot: string;
  name: string;
  /** null = keep previously stored value (existing provider header). */
  value: string | null;
}

interface ProviderFormFields {
  name: string;
  protocol: ProtocolId;
  baseUrl: string;
  apiKey: string;
  headers: HeaderDraft[];
  manual: boolean;
}

interface FormBase {
  kind: "providerForm";
  mode: "add" | "edit";
  editingId?: string;
  source: "home" | "pick" | "login";
  returnTo: "home" | "pick" | null;
  fields: ProviderFormFields;
  focus: number;
  actionIndex: number;
  error?: string;
  notice?: string;
}

interface HomeView {
  kind: "home";
  selectedId?: string;
  focus: "providers" | "menu" | "tools";
  menuIndex: number;
  toolsIndex: number;
  narrowDetail: boolean;
  notice?: string;
  noticeTone?: FlashTone;
}

interface PickView {
  kind: "pick";
  purpose: PickPurpose;
  selectedIndex: number;
  notice?: string;
}

interface HeaderManagerView {
  kind: "headerManager";
  form: FormBase;
  selectedIndex: number;
  notice?: string;
}

interface HeaderFormView {
  kind: "headerForm";
  manager: HeaderManagerView;
  editingSlot?: string;
  name: string;
  value: string;
  focus: number;
  actionIndex: number;
  error?: string;
}

interface ModelsView {
  kind: "models";
  providerId: string;
  query: string;
  focus: "search" | "list" | "actions";
  actionIndex: number;
  selectedIndex: number;
  notice?: string;
  error?: string;
}

interface ModelFormFields {
  id: string;
  context: string;
  output: string;
  inputCost: string;
  outputCost: string;
  images: boolean;
  reasoning: boolean;
}

interface ModelFormView {
  kind: "modelForm";
  providerId: string;
  editing: boolean;
  editingId?: string;
  returnView: ModelsView;
  fields: ModelFormFields;
  touched: {
    context: boolean;
    output: boolean;
    inputCost: boolean;
    outputCost: boolean;
    images: boolean;
    reasoning: boolean;
  };
  focus: number;
  actionIndex: number;
  error?: string;
}

interface TestPickView {
  kind: "testPick";
  providerId: string;
  selectedIndex: number;
  notice?: string;
  error?: string;
}

interface ResultsView {
  kind: "results";
  title: string;
  results: UpdateResult[];
  selectedIndex: number;
  expanded: Set<string>;
  returnProviderId?: string;
}

type View =
  | HomeView
  | PickView
  | FormBase
  | HeaderManagerView
  | HeaderFormView
  | ModelsView
  | ModelFormView
  | TestPickView
  | ResultsView;

interface ModalState {
  title: string;
  lines: string[];
  buttons: Array<{ label: string; value: string; danger?: boolean; primary?: boolean }>;
  focusIndex: number;
  cancelValue: string;
  resolve: (value: string) => void;
}

import type { GateState } from "./types.ts";

function isHome(view: View): view is HomeView {
  return view.kind === "home";
}

function isNarrowWidth(width: number): boolean {
  return width < 78;
}

function toneBg(tone: FlashTone): RGB {
  switch (tone) {
    case "success":
      return COLORS.successBg;
    case "error":
      return COLORS.errorBg;
    case "warning":
      return COLORS.warningBg;
    default:
      return COLORS.panel;
  }
}

function tonePrefix(tone: FlashTone): string {
  switch (tone) {
    case "success":
      return "✓ ";
    case "error":
      return "✗ ";
    case "warning":
      return "! ";
    default:
      return "i ";
  }
}

function toneColor(tone: FlashTone): RGB {
  switch (tone) {
    case "success":
      return COLORS.accent;
    case "error":
      return COLORS.red;
    case "warning":
      return COLORS.warn;
    default:
      return COLORS.fg;
  }
}

function statusLabel(status: UpdateResult["status"]): string {
  switch (status) {
    case "updated":
      return "已更新";
    case "unchanged":
      return "无变化";
    case "skipped":
      return "跳过";
    case "failed":
      return "失败";
  }
}

function failureHint(kind: ErrorKind): string {
  switch (kind) {
    case "auth":
      return "请检查 API Key 或服务商权限，修改后重试。";
    case "unsupported":
      return "该地址不支持模型列表接口，可修改服务商并切换为手动模式。";
    case "rate_limit":
      return "请稍后重试。";
    case "timeout":
    case "network":
      return "请检查网络连接或 Base URL 后重试。";
    case "server":
      return "服务端暂时异常，请稍后重试。";
    case "redirect":
      return "请检查服务端重定向；为保护凭据未跟随跨来源重定向。";
    case "parse":
    case "incomplete":
    case "empty":
      return "请检查服务响应后重试。";
    default:
      return "请检查配置后重试。";
  }
}

export class GateApp {
  deps: GateAppDeps;
  service: GateService;
  view: View;
  modal?: ModalState;
  busy?: string;
  flash?: Flash;
  closed = false;
  maskedKeys = new Map<string, string>();
  maskedLoading = new Set<string>();
  lastNarrow = false;

  constructor(deps: GateAppDeps, initial: GateInitialAction) {
    this.deps = deps;
    this.service = deps.service;
    if (initial.type === "home") {
      const home = this.makeHome();
      if (initial.notice) {
        home.notice = initial.notice;
        home.noticeTone = initial.noticeTone ?? "info";
      }
      this.view = home;
    } else if (initial.type === "add") {
      this.view = this.makeProviderForm("add", undefined, deps.loginFlow ? "login" : "home", null);
    } else if (initial.type === "pick") {
      this.view = { kind: "pick", purpose: initial.purpose, selectedIndex: 0 };
    } else {
      this.view = this.makeHome();
      queueMicrotask(() => {
        void this.startUpdateAll();
      });
    }
    this.startNoticeFromLoad();
  }

  startNoticeFromLoad(): void {
    const warning = this.service.getLoadWarning();
    if (!warning) return;
    if (this.view.kind === "home") {
      const home = this.view as HomeView;
      home.notice = warning;
      home.noticeTone = "error";
    } else {
      this.setFlash("error", warning);
    }
  }

  setFlash(tone: FlashTone, text: string): void {
    this.flash = { tone, text };
  }

  render(): void {
    if (this.closed) return;
    this.deps.requestRender();
  }

  closeWith(result?: GateAppResult): void {
    if (this.closed) return;
    this.closed = true;
    this.deps.close(result);
  }

  invalidateMasked(providerId: string): void {
    this.maskedKeys.delete(providerId);
    this.maskedLoading.delete(providerId);
  }

  ensureMaskedKey(providerId: string): void {
    if (this.maskedKeys.has(providerId) || this.maskedLoading.has(providerId)) return;
    this.maskedLoading.add(providerId);
    void this.service
      .getMaskedKey(providerId)
      .then((masked) => {
        this.maskedLoading.delete(providerId);
        if (!this.closed) {
          this.maskedKeys.set(providerId, masked);
          this.render();
        }
      })
      .catch(() => {
        this.maskedLoading.delete(providerId);
        if (!this.closed) {
          this.maskedKeys.set(providerId, "未设置");
          this.render();
        }
      });
  }

  makeHome(selectedId?: string): HomeView {
    const providers = this.service.getProviders();
    let id = selectedId;
    if (!id || !providers.some((p) => p.id === id)) {
      const current = this.service.getCurrentModel();
      id =
        (current && providers.some((p) => p.id === current.providerId) ? current.providerId : undefined) ??
        providers[0]?.id;
    }
    return {
      kind: "home",
      selectedId: id,
      focus: "providers",
      menuIndex: 0,
      toolsIndex: 0,
      narrowDetail: false,
    };
  }

  makeProviderForm(
    mode: "add" | "edit",
    provider: ProviderRecord | undefined,
    source: "home" | "pick" | "login",
    returnTo: "home" | "pick" | null,
  ): FormBase {
    const fields: ProviderFormFields = provider
      ? {
          name: provider.name,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          apiKey: "",
          headers: provider.headers.map((h) => ({ slot: h.slot, name: h.name, value: null })),
          manual: provider.manual,
        }
      : {
          name: "",
          protocol: "openai-completions",
          baseUrl: "",
          apiKey: "",
          headers: [],
          manual: false,
        };
    return {
      kind: "providerForm",
      mode,
      editingId: provider?.id,
      source,
      returnTo,
      fields,
      focus: mode === "add" ? 0 : 0,
      actionIndex: 1,
    };
  }

  openHome(selectedId?: string, flash?: Flash): void {
    if (this.closed) return;
    this.modal = undefined;
    this.flash = undefined;
    const home = this.makeHome(selectedId);
    if (flash) {
      home.notice = flash.text;
      home.noticeTone = flash.tone;
    }
    this.view = home;
    this.render();
  }

  openAddForm(source: "home" | "pick" | "login" = "home", returnTo: "home" | "pick" | null = "home"): void {
    this.flash = undefined;
    this.view = this.makeProviderForm("add", undefined, source, returnTo);
    this.render();
  }

  openEditForm(providerId: string, returnTo: "home" | "pick" = "home"): void {
    const provider = this.service.getProvider(providerId);
    if (!provider) {
      this.openHome(undefined, { tone: "error", text: "要修改的服务商不存在或已被删除" });
      return;
    }
    this.flash = undefined;
    this.view = this.makeProviderForm("edit", provider, returnTo === "pick" ? "pick" : "home", returnTo);
    this.render();
  }

  openModels(providerId: string, notice?: string): void {
    const provider = this.service.getProvider(providerId);
    if (!provider) {
      this.openHome(undefined, { tone: "error", text: "服务商不存在或已被删除" });
      return;
    }
    this.flash = undefined;
    this.view = {
      kind: "models",
      providerId,
      query: "",
      focus: "list",
      actionIndex: 0,
      selectedIndex: 0,
      notice,
      error: undefined,
    };
    this.render();
  }

  openPick(purpose: PickPurpose): void {
    const providers = this.service.getProviders();
    if (providers.length === 0) {
      this.openHome(undefined, {
        tone: "info",
        text: "尚未添加服务商。请按 A 或 Enter 添加服务商。",
      });
      return;
    }
    this.flash = undefined;
    const home = this.view.kind === "home" ? (this.view as HomeView) : undefined;
    const selected = home?.selectedId ? providers.findIndex((p) => p.id === home.selectedId) : 0;
    this.view = {
      kind: "pick",
      purpose,
      selectedIndex: selected >= 0 ? selected : 0,
    };
    this.render();
  }

  private currentProviderForm(): FormBase | undefined {
    if (this.view.kind === "providerForm") return this.view;
    return undefined;
  }

  async askModal(
    title: string,
    lines: string[],
    buttons: Array<{ label: string; value: string; danger?: boolean; primary?: boolean }>,
    cancelValue: string,
  ): Promise<string> {
    this.render();
    return new Promise((resolve) => {
      this.modal = {
        title,
        lines,
        buttons,
        focusIndex: 0,
        cancelValue,
        resolve,
      };
      this.render();
    });
  }

  async withBusy<T>(label: string, fn: () => Promise<T>): Promise<T> {
    this.busy = label;
    this.render();
    try {
      return await fn();
    } finally {
      this.busy = undefined;
      if (!this.closed) this.render();
    }
  }

  handleInput(data: string): void {
    if (this.closed || this.busy) return;
    const key = parseKey(data);
    if (key.type === "unknown") return;
    if (this.modal) {
      this.handleModalKey(key);
      return;
    }
    switch (this.view.kind) {
      case "home":
        this.handleHomeKey(key);
        break;
      case "pick":
        this.handlePickKey(key);
        break;
      case "providerForm":
        this.handleProviderFormKey(key);
        break;
      case "headerManager":
        this.handleHeaderManagerKey(key);
        break;
      case "headerForm":
        this.handleHeaderFormKey(key);
        break;
      case "models":
        this.handleModelsKey(key);
        break;
      case "modelForm":
        this.handleModelFormKey(key);
        break;
      case "testPick":
        this.handleTestPickKey(key);
        break;
      case "results":
        this.handleResultsKey(key);
        break;
    }
  }

  handleModalKey(key: KeyEvent): void {
    const modal = this.modal;
    if (!modal) return;
    if (key.type === "esc") {
      const cancelValue = modal.cancelValue;
      this.modal = undefined;
      modal.resolve(cancelValue);
      this.render();
      return;
    }
    if (key.type === "left" || key.type === "shift-tab") {
      modal.focusIndex = (modal.focusIndex - 1 + modal.buttons.length) % modal.buttons.length;
      this.render();
      return;
    }
    if (key.type === "right" || key.type === "tab") {
      modal.focusIndex = (modal.focusIndex + 1) % modal.buttons.length;
      this.render();
      return;
    }
    if (key.type === "up") {
      modal.focusIndex = (modal.focusIndex - 1 + modal.buttons.length) % modal.buttons.length;
      this.render();
      return;
    }
    if (key.type === "down") {
      modal.focusIndex = (modal.focusIndex + 1) % modal.buttons.length;
      this.render();
      return;
    }
    if (key.type === "enter") {
      const value = modal.buttons[modal.focusIndex]?.value ?? modal.cancelValue;
      this.modal = undefined;
      modal.resolve(value);
      this.render();
      return;
    }
  }

  // ---------------------------------------------------------------------------
  // Home
  // ---------------------------------------------------------------------------

  ensureHomeSelection(home: HomeView): void {
    const providers = this.service.getProviders();
    if (providers.length === 0) {
      home.selectedId = undefined;
      return;
    }
    if (!home.selectedId || !providers.some((p) => p.id === home.selectedId)) {
      const current = this.service.getCurrentModel();
      home.selectedId =
        (current && providers.some((p) => p.id === current.providerId) ? current.providerId : undefined) ??
        providers[0].id;
    }
  }

  handleHomeKey(key: KeyEvent): void {
    const home = this.view as HomeView;
    const providers = this.service.getProviders();
    this.ensureHomeSelection(home);
    const narrow = isNarrowWidth(this.deps.getSize().columns);

    if (key.type === "esc") {
      if (providers.length === 0) {
        this.closeWith();
        return;
      }
      if (narrow) {
        if (home.narrowDetail) {
          home.narrowDetail = false;
          home.focus = "providers";
          this.render();
          return;
        }
        this.closeWith();
        return;
      }
      if (home.focus !== "providers") {
        home.focus = "providers";
        this.render();
        return;
      }
      this.closeWith();
      return;
    }

    if (providers.length === 0) {
      if (key.type === "enter" || (key.type === "text" && /^[aA]$/.test(key.text))) {
        this.openAddForm("home", "home");
        return;
      }
      if (key.type === "tab" || key.type === "shift-tab") {
        home.focus = home.focus === "tools" ? "providers" : "tools";
        this.render();
        return;
      }
      if (home.focus === "tools") {
        if (key.type === "up" || key.type === "down") {
          home.toolsIndex = home.toolsIndex === 0 ? 1 : 0;
          this.render();
          return;
        }
        if (key.type === "enter") {
          if (home.toolsIndex === 0) this.openAddForm("home", "home");
          else {
            home.notice = "尚未添加服务商，请先按 A 或 Enter 添加服务商。";
            home.noticeTone = "info";
            this.render();
          }
          return;
        }
      }
      if (key.type === "text" && /^[mMeEuUtTdD]$/.test(key.text)) {
        home.notice = "尚未添加服务商，请先按 A 或 Enter 添加服务商。";
        home.noticeTone = "info";
        this.render();
        return;
      }
      return;
    }

    if (key.type === "tab" || key.type === "shift-tab") {
      if (narrow) {
        if (home.narrowDetail) {
          home.focus = "menu";
        } else {
          home.focus = home.focus === "tools" ? "providers" : "tools";
        }
      } else {
        const order: Array<HomeView["focus"]> = ["providers", "menu", "tools"];
        const idx = order.indexOf(home.focus);
        const step = key.type === "tab" ? 1 : -1;
        home.focus = order[(idx + step + order.length) % order.length];
      }
      this.render();
      return;
    }

    if (key.type === "up" || key.type === "down") {
      const step = key.type === "down" ? 1 : -1;
      if (home.focus === "providers") {
        const idx = providers.findIndex((p) => p.id === home.selectedId);
        const next = (idx + step + providers.length) % providers.length;
        home.selectedId = providers[next].id;
        this.render();
        return;
      }
      if (home.focus === "menu") {
        home.menuIndex = (home.menuIndex + step + 5) % 5;
        this.render();
        return;
      }
      home.toolsIndex = (home.toolsIndex + step + 2) % 2;
      this.render();
      return;
    }

    if (key.type === "left" || key.type === "right") {
      const right = key.type === "right";
      if (home.focus === "providers" && right) {
        if (narrow) {
          home.narrowDetail = true;
          home.focus = "menu";
        } else {
          home.focus = "menu";
        }
        this.render();
        return;
      }
      if (home.focus === "menu" && !right) {
        if (narrow) {
          home.narrowDetail = false;
          home.focus = "providers";
        } else {
          home.focus = "providers";
        }
        this.render();
        return;
      }
      if (home.focus === "tools") {
        if (compactTools(providers).length > 1) {
          home.toolsIndex = home.toolsIndex === 0 ? 1 : 0;
        }
        this.render();
        return;
      }
      return;
    }

    if (key.type === "enter") {
      if (home.focus === "providers") {
        if (narrow) {
          home.narrowDetail = true;
          home.focus = "menu";
        } else {
          home.focus = "menu";
        }
        this.render();
        return;
      }
      if (home.focus === "tools") {
        if (home.toolsIndex === 0) this.openAddForm("home", "home");
        else void this.startUpdateAll();
        return;
      }
      const providerId = home.selectedId;
      if (!providerId) return;
      if (home.menuIndex === 0) this.openModels(providerId);
      else if (home.menuIndex === 1) void this.startUpdate(providerId);
      else if (home.menuIndex === 2) this.openEditForm(providerId, "home");
      else if (home.menuIndex === 3) this.openTest(providerId);
      else void this.startDelete(providerId, "home");
      return;
    }

    if (key.type === "text") {
      const text = key.text;
      if (text === "U") {
        void this.startUpdateAll();
        return;
      }
      if (text.length === 1) {
        const action = text.toLowerCase();
        const providerId = home.selectedId;
        if (action === "a") {
          this.openAddForm("home", "home");
          return;
        }
        if (!providerId) return;
        if (action === "m") this.openModels(providerId);
        else if (action === "u") void this.startUpdate(providerId);
        else if (action === "e") this.openEditForm(providerId, "home");
        else if (action === "t") this.openTest(providerId);
        else if (action === "d") void this.startDelete(providerId, "home");
      }
    }
  }

  openTest(providerId: string): void {
    const provider = this.service.getProvider(providerId);
    if (!provider) {
      this.setFlash("error", "服务商不存在或已被删除");
      this.render();
      return;
    }
    const enabled = provider.models.filter((m) => m.enabled);
    if (enabled.length === 0) {
      this.flash = {
        tone: "warning",
        text: "该服务商没有已启用的模型，请先添加或启用模型后再测试连接。",
      };
      if (this.view.kind === "home") {
        (this.view as HomeView).notice = this.flash.text;
        (this.view as HomeView).noticeTone = "warning";
      }
      this.render();
      return;
    }
    this.flash = undefined;
    this.view = {
      kind: "testPick",
      providerId,
      selectedIndex: 0,
    };
    this.render();
  }

  async startUpdate(providerId: string): Promise<void> {
    const provider = this.service.getProvider(providerId);
    if (!provider) {
      this.setFlash("error", "服务商不存在或已被删除");
      this.render();
      return;
    }
    if (!provider.manual && requiresHttpRiskConfirmation(provider.baseUrl)) {
      const choice = await this.askModal(
        "使用明文 HTTP 更新模型？",
        [
          httpRiskText(provider.baseUrl),
          `目标：${provider.baseUrl}`,
          "取消则不会发送任何请求，原模型列表保持不变。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "仍然继续", value: "confirm", danger: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        this.flash = {
          tone: "warning",
          text: "已取消更新：未确认明文 HTTP 风险，未发送任何请求，原模型列表保持不变。",
        };
        if (this.view.kind === "home") {
          (this.view as HomeView).notice = this.flash.text;
          (this.view as HomeView).noticeTone = "warning";
        }
        this.render();
        return;
      }
    }
    const result = await this.withBusy(`正在更新模型列表 · ${provider.name}`, () =>
      this.service.updateProviderModels(provider.id),
    );
    this.openResults("更新模型列表", [result], provider.id);
  }

  async startUpdateAll(): Promise<void> {
    if (this.busy || this.closed) return;
    const providers = [...this.service.getProviders()];
    if (providers.length === 0) {
      this.openHome(undefined, { tone: "info", text: "尚未添加服务商，请先按 A 或 Enter 添加服务商。" });
      return;
    }
    const risky = providers.filter((p) => !p.manual && requiresHttpRiskConfirmation(p.baseUrl));
    if (risky.length > 0) {
      const lines = [
        "以下服务使用明文 HTTP，更新时会发送 API Key 和敏感请求头，可能被窃听：",
        ...risky.map((p) => `· ${safeText(p.name)}（${safeText(p.baseUrl)}）`),
        "取消则不会发送任何请求，所有模型列表保持不变。",
      ];
      const choice = await this.askModal(
        "使用明文 HTTP 更新全部模型？",
        lines,
        [
          { label: "取消", value: "cancel" },
          { label: "仍然继续", value: "confirm", danger: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        this.openHome(undefined, {
          tone: "warning",
          text: "已取消更新全部模型：未确认明文 HTTP 风险，未发送任何请求，模型列表保持不变。",
        });
        return;
      }
    }
    const results = await this.withBusy("正在更新全部模型", () =>
      this.service.updateAllProviders((progress) => {
        if (this.closed) return;
        this.busy = `正在更新全部模型 · ${progress.index}/${progress.total} · ${safeText(progress.name)} · ${progress.phase}`;
        this.render();
      }),
    );
    this.openResults("更新全部模型", results, undefined);
  }

  openResults(title: string, results: UpdateResult[], returnProviderId?: string): void {
    this.modal = undefined;
    this.flash = undefined;
    this.view = {
      kind: "results",
      title,
      results,
      selectedIndex: 0,
      expanded: new Set<string>(),
      returnProviderId,
    };
    this.render();
  }

  async startDelete(providerId: string, source: "home" | "pick"): Promise<void> {
    const provider = this.service.getProvider(providerId);
    if (!provider) {
      if (source === "home") {
        this.openHome(undefined, { tone: "error", text: "服务商不存在或已被删除" });
      } else if (this.view.kind === "pick") {
        (this.view as PickView).notice = "服务商不存在或已被删除";
        this.render();
      }
      return;
    }
    const current = this.service.getCurrentModel();
    if (current && current.providerId === providerId) {
      const message = `「${provider.name}」正在使用中，请先通过 /model 切换模型后再删除；未更改任何数据。`;
      if (this.view.kind === "home") {
        const home = this.view as HomeView;
        home.notice = message;
        home.noticeTone = "error";
        this.render();
      } else if (this.view.kind === "pick") {
        (this.view as PickView).notice = message;
        this.render();
      }
      return;
    }
    const ids = provider.models.length;
    const choice = await this.askModal(
      `删除「${safeText(provider.name)}」？`,
      [
        `将删除服务商配置、宿主中保存的 API Key、敏感请求头、模型列表和参数设置（共 ${ids} 个模型）。`,
        "历史对话将保留，同域名下的其他服务商配置不受影响。",
        "此操作不可撤销。",
      ],
      [
        { label: "取消", value: "cancel" },
        { label: "确认删除", value: "confirm", danger: true },
      ],
      "cancel",
    );
    if (choice !== "confirm") {
      if (this.view.kind === "pick") {
        (this.view as PickView).notice = "已取消删除，未更改任何数据。";
      } else if (this.view.kind === "home") {
        (this.view as HomeView).notice = "已取消删除，未更改任何数据。";
        (this.view as HomeView).noticeTone = "info";
      }
      this.render();
      return;
    }
    const result = await this.withBusy(`正在删除服务商 · ${provider.name}`, () =>
      this.service.commitDelete(providerId),
    );
    if (!result.ok) {
      if (this.view.kind === "pick") {
        (this.view as PickView).notice = result.error;
      } else {
        this.setFlash("error", result.error);
        if (this.view.kind === "home") {
          (this.view as HomeView).notice = result.error;
          (this.view as HomeView).noticeTone = "error";
        }
      }
      this.render();
      return;
    }
    this.invalidateMasked(providerId);
    const remaining = this.service.getProviders();
    if (remaining.length === 0) {
      this.openHome(undefined, {
        tone: "success",
        text: `已删除「${provider.name}」。尚未添加服务商，可按 A 或 Enter 添加。`,
      });
    } else {
      this.openHome(remaining[0].id, { tone: "success", text: `已删除「${provider.name}」` });
    }
  }

  // ---------------------------------------------------------------------------
  // Pick view
  // ---------------------------------------------------------------------------

  handlePickKey(key: KeyEvent): void {
    const view = this.view as PickView;
    const providers = this.service.getProviders();
    if (providers.length === 0) {
      this.openHome(undefined, { tone: "info", text: "尚未添加服务商，请先按 A 或 Enter 添加服务商。" });
      return;
    }
    view.selectedIndex = Math.max(0, Math.min(view.selectedIndex, providers.length - 1));
    if (key.type === "esc") {
      this.openHome(providers[view.selectedIndex].id);
      return;
    }
    if (key.type === "up" || key.type === "down") {
      const step = key.type === "down" ? 1 : -1;
      view.selectedIndex = (view.selectedIndex + step + providers.length) % providers.length;
      (this.view as PickView).notice = undefined;
      this.render();
      return;
    }
    if (key.type === "enter") {
      const provider = providers[view.selectedIndex];
      if (view.purpose === "edit") this.openEditForm(provider.id, "pick");
      else if (view.purpose === "models") this.openModels(provider.id);
      else if (view.purpose === "update") {
        // Start update from pick; if HTTP risk cancel, stay on pick.
        void this.startUpdateFromPick(provider.id);
      } else void this.startDelete(provider.id, "pick");
    }
  }

  async startUpdateFromPick(providerId: string): Promise<void> {
    const provider = this.service.getProvider(providerId);
    if (!provider) return;
    if (!provider.manual && requiresHttpRiskConfirmation(provider.baseUrl)) {
      const choice = await this.askModal(
        "使用明文 HTTP 更新模型？",
        [
          httpRiskText(provider.baseUrl),
          `目标：${provider.baseUrl}`,
          "取消则不会发送任何请求，原模型列表保持不变。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "仍然继续", value: "confirm", danger: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        if (this.view.kind === "pick") {
          (this.view as PickView).notice = "已取消更新：未确认明文 HTTP 风险，未发送任何请求，原模型列表保持不变。";
          this.render();
        }
        return;
      }
    }
    const result = await this.withBusy(`正在更新模型列表 · ${provider.name}`, () =>
      this.service.updateProviderModels(provider.id),
    );
    this.openResults("更新模型列表", [result], provider.id);
  }

  // ---------------------------------------------------------------------------
  // Provider form
  // ---------------------------------------------------------------------------

  handleProviderFormKey(key: KeyEvent): void {
    const form = this.view as FormBase;
    const fields = form.fields;
    const focus = form.focus;
    const textFocus = focus === 0 || focus === 2 || focus === 3;

    if (key.type === "esc") {
      this.cancelProviderForm(form);
      return;
    }
    if (key.type === "tab" || key.type === "shift-tab") {
      const step = key.type === "tab" ? 1 : -1;
      form.focus = (form.focus + step + 7) % 7;
      form.error = undefined;
      this.render();
      return;
    }
    if (key.type === "up" || key.type === "down") {
      const step = key.type === "down" ? 1 : -1;
      form.focus = (form.focus + step + 7) % 7;
      form.error = undefined;
      this.render();
      return;
    }
    if (key.type === "left" || key.type === "right") {
      const step = key.type === "right" ? 1 : -1;
      if (form.focus === 1) {
        const idx = PROTOCOLS.findIndex((p) => p.id === fields.protocol);
        fields.protocol = PROTOCOLS[(idx + step + PROTOCOLS.length) % PROTOCOLS.length].id;
        form.error = undefined;
        this.render();
      } else if (form.focus === 6) {
        form.actionIndex = (form.actionIndex + step + 2) % 2;
        this.render();
      }
      return;
    }
    if (key.type === "backspace") {
      if (focus === 0) {
        fields.name = backspaceText(fields.name);
        form.error = undefined;
        this.render();
      } else if (focus === 2) {
        fields.baseUrl = backspaceText(fields.baseUrl);
        form.error = undefined;
        this.render();
      } else if (focus === 3) {
        fields.apiKey = backspaceText(fields.apiKey);
        form.error = undefined;
        this.render();
      }
      return;
    }
    if (key.type === "space") {
      if (focus === 5) {
        fields.manual = !fields.manual;
        form.error = undefined;
        this.render();
      } else if (focus === 1) {
        const idx = PROTOCOLS.findIndex((p) => p.id === fields.protocol);
        fields.protocol = PROTOCOLS[(idx + 1) % PROTOCOLS.length].id;
        this.render();
      } else if (focus === 6) {
        form.actionIndex = (form.actionIndex + 1) % 2;
        this.render();
      } else if (focus === 0) {
        fields.name = appendText(fields.name, " ");
        this.render();
      } else if (focus === 2) {
        fields.baseUrl = appendText(fields.baseUrl, " ");
        this.render();
      }
      return;
    }
    if (key.type === "text") {
      if (focus === 0) {
        fields.name = appendText(fields.name, key.text);
        form.error = undefined;
        this.render();
      } else if (focus === 2) {
        fields.baseUrl = appendText(fields.baseUrl, key.text);
        form.error = undefined;
        this.render();
      } else if (focus === 3) {
        const cleaned = Array.from(key.text).filter((ch) => !/\s/.test(ch)).join("");
        fields.apiKey = appendText(fields.apiKey, cleaned);
        form.error = undefined;
        this.render();
      }
      return;
    }
    if (key.type === "enter") {
      if (focus === 4) {
        this.openHeaderManager(form);
        return;
      }
      if (focus === 6) {
        if (form.actionIndex === 0) this.cancelProviderForm(form);
        else this.submitProviderForm(form);
        return;
      }
      // Enter on text/select/checkbox saves and validates.
      this.submitProviderForm(form);
    }
  }

  cancelProviderForm(form: FormBase): void {
    if (this.deps.loginFlow && form.source === "login") {
      this.closeWith({ added: false });
      return;
    }
    if (form.returnTo === "pick") {
      const providers = this.service.getProviders();
      if (providers.length > 0 && this.view.kind === "providerForm") {
        const pick: PickView = { kind: "pick", purpose: "edit", selectedIndex: 0 };
        this.flash = undefined;
        this.view = pick;
        this.render();
        return;
      }
    }
    this.openHome(form.editingId);
  }

  openHeaderManager(form: FormBase): void {
    this.view = {
      kind: "headerManager",
      form,
      selectedIndex: 0,
    };
    this.render();
  }

  draftFromForm(form: FormBase): ProviderDraft {
    return {
      id: form.editingId,
      name: form.fields.name,
      protocol: form.fields.protocol,
      baseUrl: form.fields.baseUrl,
      apiKey: form.fields.apiKey,
      headers: form.fields.headers.map((h) => ({ slot: h.slot, name: h.name, value: h.value })),
      manual: form.fields.manual,
    };
  }

  fieldFocus(field: string | undefined): number | undefined {
    switch (field) {
      case "name":
        return 0;
      case "protocol":
        return 1;
      case "baseUrl":
        return 2;
      case "apiKey":
        return 3;
      case "headers":
        return 4;
      case "manual":
        return 5;
      default:
        return undefined;
    }
  }

  submitProviderForm(form: FormBase): void {
    if (this.busy) return;
    void this.runSubmitProviderForm(form).catch((error) => {
      if (this.closed) return;
      form.error = `操作失败：${errorMessage(error)}`;
      this.render();
    });
  }

  async runSubmitProviderForm(form: FormBase): Promise<void> {
    const prepResult = await this.withBusy("正在校验配置", () => this.service.prepareDraft(this.draftFromForm(form)));
    if (this.closed) return;
    if (!prepResult.ok) {
      form.error = prepResult.error;
      const focus = this.fieldFocus(prepResult.field);
      if (focus !== undefined) form.focus = focus;
      this.render();
      return;
    }
    if (prepResult.prepared.mode === "add") await this.flowAdd(form, prepResult.prepared);
    else await this.flowEdit(form, prepResult.prepared);
  }

  async flowAdd(form: FormBase, prep: PreparedDraft): Promise<void> {
    const name = prep.normalized.name;
    if (prep.requiresHttpRiskConfirmation) {
      const choice = await this.askModal(
        "使用明文 HTTP？",
        [
          httpRiskText(prep.normalized.baseUrl),
          `目标：${prep.normalized.baseUrl}`,
          "取消则不会发送任何请求，也不会保存配置。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "仍然继续", value: "confirm", danger: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        form.notice = "已取消：未确认明文 HTTP 风险，未发送请求，也未保存配置。";
        form.error = undefined;
        this.render();
        return;
      }
    }
    if (prep.normalized.manual) {
      const res = await this.withBusy(`正在保存服务商「${name}」`, () => this.service.commitAdd(prep));
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        form.notice = undefined;
        this.render();
        return;
      }
      this.invalidateMasked(res.provider.id);
      this.afterAddSuccess(
        res.provider,
        `已保存服务商「${name}」 · 手动模式，对话未验证，尚未添加模型`,
        true,
      );
      return;
    }
    const fetched = await this.withBusy(`正在获取模型列表 · ${name}`, () => this.service.fetchModels(prep));
    if (this.closed) return;
    if (fetched.ok) {
      const res = await this.withBusy(`正在保存服务商「${name}」`, () =>
        this.service.commitAdd(prep, { remoteIds: fetched.value }),
      );
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        form.notice = undefined;
        this.render();
        return;
      }
      this.invalidateMasked(res.provider.id);
      this.afterAddSuccess(
        res.provider,
        `已添加服务商「${name}」 · 获取 ${res.provider.models.length} 个模型（未切换当前会话模型）`,
        false,
      );
      return;
    }
    if (fetched.kind === "unsupported") {
      const choice = await this.askModal(
        "无法获取模型列表",
        [
          fetched.message,
          "配置尚未保存，未创建任何凭据。",
          "可以改为手动模式保存该服务商，然后手动添加模型；手动模式不验证聊天能力。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "以手动模式保存…", value: "manual", primary: true },
        ],
        "cancel",
      );
      if (choice !== "manual") {
        form.notice = "未保存配置：模型列表接口不可用，可改用其他地址或协议。";
        form.error = undefined;
        this.render();
        return;
      }
      const impact = await this.askModal(
        "确认手动模式",
        [
          "将以手动模式保存该服务商：",
          "· 不获取远端模型列表，对话能力未验证",
          "· 初始没有模型，需要稍后手动添加模型",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "确认手动保存", value: "confirm", primary: true },
        ],
        "cancel",
      );
      if (impact !== "confirm") {
        form.notice = "未保存配置。";
        form.error = undefined;
        this.render();
        return;
      }
      const res = await this.withBusy(`正在保存服务商「${name}」`, () =>
        this.service.commitAdd(prep, { manualOverride: true }),
      );
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        form.notice = undefined;
        this.render();
        return;
      }
      this.invalidateMasked(res.provider.id);
      this.afterAddSuccess(
        res.provider,
        `地址不支持模型列表（HTTP ${fetched.status ?? 404}）。已以手动模式保存「${name}」 · 对话未验证，请手动添加模型`,
        true,
      );
      return;
    }
    form.error = `获取模型列表失败：${fetched.message}。未保存任何配置或凭据。${failureHint(fetched.kind)}`;
    form.notice = undefined;
    this.render();
  }

  afterAddSuccess(provider: ProviderRecord, message: string, openModelsForEmpty: boolean): void {
    if (this.deps.loginFlow) {
      this.closeWith({ added: true, providerId: provider.id });
      return;
    }
    if (openModelsForEmpty && provider.models.length === 0) {
      this.openModels(provider.id, `${message} · 请在操作区选择「添加模型」或按 A 添加。`);
      return;
    }
    this.openHome(provider.id, { tone: provider.manual ? "warning" : "success", text: message });
  }

  async flowEdit(form: FormBase, prep: PreparedDraft): Promise<void> {
    const existing = prep.existing;
    if (!existing) return;
    const name = prep.normalized.name;

    if (prep.renameOnly) {
      const res = await this.withBusy("正在保存修改", () => this.service.commitEdit(prep));
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        this.render();
        return;
      }
      this.invalidateMasked(existing.id);
      this.openHome(existing.id, {
        tone: "success",
        text: `已修改服务商名称并保留凭据与模型设置：${name}`,
      });
      return;
    }

    if (prep.needsUrlCredentialConfirm) {
      const reused: string[] = [];
      if (prep.reuseKeyOnUrlChange) reused.push("已保存的 API Key");
      if (prep.reusedHeaderCountOnUrlChange > 0) {
        reused.push(`${prep.reusedHeaderCountOnUrlChange} 个已保存的敏感请求头`);
      }
      const choice = await this.askModal(
        "确认在新地址使用原有凭据？",
        [
          `原地址：${existing.baseUrl}`,
          `新地址：${prep.normalized.baseUrl}`,
          `即将向新地址发送：${reused.join("、")}。`,
          "确认前不会向新地址发送任何请求或凭据；取消则保留原配置。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "确认继续", value: "confirm", danger: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        form.notice = "已取消：未确认向新地址使用原有凭据，新地址未收到任何请求或凭据，原配置保持不变。";
        form.error = undefined;
        this.render();
        return;
      }
    }

    if (prep.requiresHttpRiskConfirmation) {
      const choice = await this.askModal(
        "使用明文 HTTP？",
        [
          httpRiskText(prep.normalized.baseUrl),
          `目标：${prep.normalized.baseUrl}`,
          "取消则不会发送任何请求，原配置保持不变。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "仍然继续", value: "confirm", danger: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        form.notice = "已取消：未确认明文 HTTP 风险，未发送请求，原配置保持不变。";
        form.error = undefined;
        this.render();
        return;
      }
    }

    if (prep.manualSwitch) {
      const count = existing.models.length;
      const choice = await this.askModal(
        "切换为手动模式？",
        [
          `「${existing.name}」将从自动同步切换为手动模式：`,
          "· 不获取远端模型列表，不会自动新增或删除模型",
          `· 保留现有 ${count} 个模型及其参数与启用状态`,
          "· 后续「更新模型列表」将跳过该服务商",
          "· 对话能力未验证，需要手动维护模型",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "确认切换", value: "confirm", primary: true },
        ],
        "cancel",
      );
      if (choice !== "confirm") {
        form.notice = "已取消修改，原配置保持不变。";
        form.error = undefined;
        this.render();
        return;
      }
    }

    if (prep.normalized.manual) {
      const res = await this.withBusy(`正在保存服务商修改 · ${name}`, () => this.service.commitEdit(prep));
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        form.notice = undefined;
        this.render();
        return;
      }
      this.invalidateMasked(existing.id);
      const suffix =
        res.provider.models.length === 0 ? "，尚未添加模型" : `，保留 ${res.provider.models.length} 个模型`;
      this.openHome(existing.id, {
        tone: "warning",
        text: `已保存修改「${name}」 · 手动模式，对话未验证${suffix}`,
      });
      return;
    }

    const fetched = await this.withBusy(`正在验证并获取模型列表 · ${name}`, () => this.service.fetchModels(prep));
    if (this.closed) return;
    if (fetched.ok) {
      const res = await this.withBusy(`正在保存服务商修改 · ${name}`, () =>
        this.service.commitEdit(prep, { remoteIds: fetched.value }),
      );
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        form.notice = undefined;
        this.render();
        return;
      }
      this.invalidateMasked(existing.id);
      const added = res.added ?? [];
      const removed = res.removed ?? [];
      const summary =
        added.length > 0 || removed.length > 0
          ? `新增 ${added.length} 个、移除 ${removed.length} 个模型`
          : "模型列表无变化";
      let message = `已保存修改「${name}」 · ${summary}`;
      let tone: FlashTone = "success";
      if (res.currentModelRemoved) {
        message += "。注意：当前会话模型被移除，请使用 /model 重新选择（未自动切换模型）";
        tone = "warning";
      }
      this.openHome(existing.id, { tone, text: message });
      return;
    }

    if (fetched.kind === "unsupported") {
      const choice = await this.askModal(
        "列表接口不可用，保留原配置？",
        [
          fetched.message,
          "已保留原配置、原凭据和原模型列表，尚未写入任何修改。",
          "可选择将服务商切换为手动模式并保存，不验证远端列表。",
        ],
        [
          { label: "保留原配置", value: "cancel" },
          { label: "切换为手动模式…", value: "manual", primary: true },
        ],
        "cancel",
      );
      if (choice !== "manual") {
        form.notice = "未修改：已保留原配置、原凭据和原模型列表。";
        form.error = undefined;
        this.render();
        return;
      }
      const impact = await this.askModal(
        "确认切换为手动模式",
        [
          `将保留现有 ${existing.models.length} 个模型及其参数与启用状态。`,
          "今后「更新模型列表」将跳过该服务商；对话能力未验证，需要手动维护模型。",
        ],
        [
          { label: "取消", value: "cancel" },
          { label: "确认切换并保存", value: "confirm", primary: true },
        ],
        "cancel",
      );
      if (impact !== "confirm") {
        form.notice = "未修改：已保留原配置。";
        form.error = undefined;
        this.render();
        return;
      }
      const res = await this.withBusy(`正在保存服务商修改 · ${name}`, () =>
        this.service.commitEdit(prep, { manualOverride: true }),
      );
      if (this.closed) return;
      if (!res.ok) {
        form.error = res.error;
        form.notice = undefined;
        this.render();
        return;
      }
      this.invalidateMasked(existing.id);
      this.openHome(existing.id, {
        tone: "warning",
        text: `已切换为手动模式并保存「${name}」 · 对话未验证，保留 ${existing.models.length} 个模型`,
      });
      return;
    }

    form.error = `验证失败：${fetched.message}。已保留原配置、原凭据和原模型列表（未写入任何修改）。${failureHint(fetched.kind)}`;
    form.notice = undefined;
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Header manager / form
  // ---------------------------------------------------------------------------

  handleHeaderManagerKey(key: KeyEvent): void {
    const view = this.view as HeaderManagerView;
    const headers = view.form.fields.headers;
    view.selectedIndex = Math.max(0, Math.min(view.selectedIndex, Math.max(0, headers.length - 1)));
    if (key.type === "esc") {
      view.form.focus = 4;
      this.view = view.form;
      this.render();
      return;
    }
    if (key.type === "up" || key.type === "down") {
      if (headers.length > 0) {
        const step = key.type === "down" ? 1 : -1;
        view.selectedIndex = (view.selectedIndex + step + headers.length) % headers.length;
        this.render();
      }
      return;
    }
    if (key.type === "text" && (key.text === "a" || key.text === "A")) {
      this.openHeaderForm(view, undefined);
      return;
    }
    if (key.type === "text" && (key.text === "d" || key.text === "D")) {
      if (headers.length > 0) {
        const removed = headers[view.selectedIndex];
        headers.splice(view.selectedIndex, 1);
        view.selectedIndex = Math.max(0, Math.min(view.selectedIndex, headers.length - 1));
        view.notice = `已移除请求头「${removed.name}」（保存服务商表单后生效）`;
        this.render();
      }
      return;
    }
    if (key.type === "enter") {
      if (headers.length === 0) {
        this.openHeaderForm(view, undefined);
        return;
      }
      const target = headers[view.selectedIndex];
      this.openHeaderForm(view, target.slot);
    }
  }

  openHeaderForm(manager: HeaderManagerView, editingSlot: string | undefined): void {
    const existing = editingSlot ? manager.form.fields.headers.find((h) => h.slot === editingSlot) : undefined;
    this.view = {
      kind: "headerForm",
      manager,
      editingSlot,
      name: existing?.name ?? "",
      value: "",
      focus: 0,
      actionIndex: 1,
    };
    this.render();
  }

  handleHeaderFormKey(key: KeyEvent): void {
    const view = this.view as HeaderFormView;
    if (key.type === "esc") {
      this.view = view.manager;
      this.render();
      return;
    }
    if (key.type === "tab" || key.type === "shift-tab") {
      const step = key.type === "tab" ? 1 : -1;
      view.focus = (view.focus + step + 3) % 3;
      view.error = undefined;
      this.render();
      return;
    }
    if (key.type === "up" || key.type === "down") {
      const step = key.type === "down" ? 1 : -1;
      view.focus = (view.focus + step + 3) % 3;
      view.error = undefined;
      this.render();
      return;
    }
    if (key.type === "left" || key.type === "right") {
      if (view.focus === 2) {
        view.actionIndex = view.actionIndex === 0 ? 1 : 0;
        this.render();
      }
      return;
    }
    if (key.type === "backspace") {
      if (view.focus === 0) view.name = backspaceText(view.name);
      else if (view.focus === 1) view.value = backspaceText(view.value);
      view.error = undefined;
      this.render();
      return;
    }
    if (key.type === "space") {
      if (view.focus === 0) view.name = appendText(view.name, " ");
      else if (view.focus === 1) view.value = appendText(view.value, " ");
      else if (view.focus === 2) view.actionIndex = view.actionIndex === 0 ? 1 : 0;
      view.error = undefined;
      this.render();
      return;
    }
    if (key.type === "text") {
      if (view.focus === 0) {
        view.name = appendText(view.name, key.text);
        view.error = undefined;
        this.render();
      } else if (view.focus === 1) {
        view.value = appendText(view.value, key.text);
        view.error = undefined;
        this.render();
      }
      return;
    }
    if (key.type === "enter") {
      if (view.focus === 2) {
        if (view.actionIndex === 0) {
          this.view = view.manager;
          this.render();
        } else {
          this.saveHeaderForm(view);
        }
        return;
      }
      this.saveHeaderForm(view);
    }
  }

  saveHeaderForm(view: HeaderFormView): void {
    const manager = view.manager;
    const headers = manager.form.fields.headers;
    const name = view.name.trim();
    if (!name || !isValidHeaderName(name)) {
      view.error = "请输入有效的请求头名称（仅支持 HTTP 头字段字符）";
      this.render();
      return;
    }
    if (headers.some((h) => h.slot !== view.editingSlot && h.name.toLowerCase() === name.toLowerCase())) {
      view.error = `请求头名称重复：${name}`;
      this.render();
      return;
    }
    const value = view.value.trim();
    if (value && !isValidHeaderValue(value)) {
      view.error = "请求头值包含无效字符";
      this.render();
      return;
    }
    if (!view.editingSlot && !value) {
      view.error = "请填写请求头值";
      this.render();
      return;
    }
    if (view.editingSlot) {
      const target = headers.find((h) => h.slot === view.editingSlot);
      if (!target) {
        manager.notice = "请求头不存在，可能已被移除";
        this.view = manager;
        this.render();
        return;
      }
      target.name = name;
      if (value) target.value = value;
      manager.notice = `已更新请求头「${name}」（保存服务商表单后生效）`;
      this.view = manager;
      this.render();
      return;
    }
    const provider = manager.form.editingId ? this.service.getProvider(manager.form.editingId) : undefined;
    let slot = nextHeaderSlot(provider);
    const used = new Set(headers.map((h) => h.slot));
    while (used.has(slot)) {
      const match = /^h(\d+)$/.exec(slot);
      slot = `h${(match ? Number(match[1]) : 0) + 1}`;
    }
    headers.push({ slot, name, value });
    manager.selectedIndex = headers.length - 1;
    manager.notice = `已添加请求头「${name}」（保存服务商表单后生效）`;
    this.view = manager;
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Models manager
  // ---------------------------------------------------------------------------

  filteredModels(provider: ProviderRecord, query: string): ModelRecord[] {
    const q = query.trim().toLowerCase();
    if (!q) return provider.models;
    return provider.models.filter((model) => model.id.toLowerCase().includes(q));
  }

  handleModelsKey(key: KeyEvent): void {
    const view = this.view as ModelsView;
    const provider = this.service.getProvider(view.providerId);
    if (!provider) {
      this.openHome(undefined, { tone: "error", text: "服务商不存在或已被删除" });
      return;
    }
    const filtered = this.filteredModels(provider, view.query);
    view.selectedIndex = Math.max(0, Math.min(view.selectedIndex, Math.max(0, filtered.length - 1)));

    if (key.type === "esc") {
      if (view.focus === "search") {
        if (view.query) {
          view.query = "";
          view.selectedIndex = 0;
          view.error = undefined;
        } else {
          view.focus = "list";
        }
        this.render();
        return;
      }
      if (view.focus === "actions") {
        view.focus = "list";
        this.render();
        return;
      }
      this.openHome(provider.id);
      return;
    }
    if (key.type === "tab" || key.type === "shift-tab") {
      const order: ModelsView["focus"][] = ["search", "list", "actions"];
      const idx = order.indexOf(view.focus);
      const step = key.type === "tab" ? 1 : -1;
      view.focus = order[(idx + step + order.length) % order.length];
      view.error = undefined;
      this.render();
      return;
    }
    if (key.type === "up" || key.type === "down") {
      if (view.focus === "list" && filtered.length > 0) {
        const step = key.type === "down" ? 1 : -1;
        view.selectedIndex = (view.selectedIndex + step + filtered.length) % filtered.length;
        this.render();
      }
      return;
    }
    if (key.type === "left" || key.type === "right") {
      if (view.focus === "actions") {
        const step = key.type === "right" ? 1 : -1;
        view.actionIndex = (view.actionIndex + step + 3) % 3;
        this.render();
      }
      return;
    }
    if (key.type === "backspace") {
      if (view.focus === "search") {
        view.query = backspaceText(view.query);
        view.selectedIndex = 0;
        view.error = undefined;
        this.render();
      }
      return;
    }
    if (key.type === "space") {
      if (view.focus === "search") {
        view.query = appendText(view.query, " ");
        view.selectedIndex = 0;
        this.render();
      } else if (view.focus === "list") {
        const model = filtered[view.selectedIndex];
        if (model) void this.toggleModel(provider.id, model.id, !model.enabled);
      }
      return;
    }
    if (key.type === "text") {
      if (view.focus === "search") {
        view.query = appendText(view.query, key.text);
        view.selectedIndex = 0;
        view.error = undefined;
        this.render();
        return;
      }
      if (key.text === "/") {
        view.focus = "search";
        this.render();
        return;
      }
      if (key.text === "a" || key.text === "A") {
        this.openModelForm(provider, undefined, view);
        return;
      }
      return;
    }
    if (key.type === "enter") {
      if (view.focus === "search") {
        view.focus = "list";
        this.render();
        return;
      }
      if (view.focus === "list") {
        const model = filtered[view.selectedIndex];
        if (model) this.openModelForm(provider, model, view);
        else if (provider.models.length === 0) this.openModelForm(provider, undefined, view);
        return;
      }
      const action = view.actionIndex;
      if (action === 2) {
        this.openModelForm(provider, undefined, view);
      } else if (action === 0) {
        void this.batchSetModels(provider.id, true);
      } else {
        void this.batchSetModels(provider.id, false);
      }
    }
  }

  async toggleModel(providerId: string, modelId: string, enabled: boolean): Promise<void> {
    const view = this.view as ModelsView;
    const result = await this.withBusy(
      `正在${enabled ? "启用" : "禁用"}模型「${modelId}」`,
      () => this.service.setModelEnabled(providerId, modelId, enabled),
    );
    if (this.closed || this.view !== view) return;
    if (!result.ok) {
      view.error = result.error;
      view.notice = undefined;
    } else {
      view.error = undefined;
      view.notice = result.warning ?? `已${enabled ? "启用" : "禁用"}模型「${modelId}」，已立即生效`;
    }
    this.render();
  }

  async batchSetModels(providerId: string, enabled: boolean): Promise<void> {
    const view = this.view as ModelsView;
    const result = await this.withBusy(
      enabled ? "正在启用全部模型" : "正在禁用全部模型",
      () => this.service.setAllModelsEnabled(providerId, enabled),
    );
    if (this.closed || this.view !== view) return;
    if (!result.ok) {
      view.error = result.error;
      view.notice = undefined;
    } else {
      const provider = this.service.getProvider(providerId);
      const total = provider?.models.length ?? 0;
      view.error = undefined;
      view.notice =
        result.warning ??
        `已${enabled ? "启用" : "禁用"}该服务商全部模型（共 ${total} 个，仅作用于当前服务商）`;
    }
    this.render();
  }

  openModelForm(provider: ProviderRecord, model: ModelRecord | undefined, returnView: ModelsView): void {
    let fields: ModelFormFields;
    if (model) {
      const effective = resolveModelParams(model.id, model.params);
      fields = {
        id: model.id,
        context: String(effective.contextWindow),
        output: String(effective.maxOutput),
        inputCost: effective.inputCost === undefined ? "" : formatNumber(effective.inputCost),
        outputCost: effective.outputCost === undefined ? "" : formatNumber(effective.outputCost),
        images: effective.images,
        reasoning: effective.reasoning,
      };
    } else {
      const base = defaultParamsFor("");
      fields = {
        id: "",
        context: String(base.contextWindow),
        output: String(base.maxOutput),
        inputCost: "",
        outputCost: "",
        images: base.images,
        reasoning: base.reasoning,
      };
    }
    this.view = {
      kind: "modelForm",
      providerId: provider.id,
      editing: !!model,
      editingId: model?.id,
      returnView,
      fields,
      touched: {
        context: false,
        output: false,
        inputCost: false,
        outputCost: false,
        images: false,
        reasoning: false,
      },
      focus: model ? 1 : 0,
      actionIndex: 1,
    };
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Model form
  // ---------------------------------------------------------------------------

  focusableModelFields(view: ModelFormView): number[] {
    return view.editing ? [1, 2, 3, 4, 5, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7];
  }

  moveModelFocus(view: ModelFormView, step: number): void {
    const fields = this.focusableModelFields(view);
    const idx = fields.indexOf(view.focus);
    const next = idx >= 0 ? (idx + step + fields.length) % fields.length : 0;
    view.focus = fields[next];
    view.error = undefined;
  }

  updateModelAutoFill(view: ModelFormView): void {
    if (view.editing) return;
    const base = defaultParamsFor(view.fields.id.trim());
    if (!view.touched.context) view.fields.context = String(base.contextWindow);
    if (!view.touched.output) view.fields.output = String(base.maxOutput);
    if (!view.touched.inputCost) {
      view.fields.inputCost = base.inputCost === undefined ? "" : formatNumber(base.inputCost);
    }
    if (!view.touched.outputCost) {
      view.fields.outputCost = base.outputCost === undefined ? "" : formatNumber(base.outputCost);
    }
    if (!view.touched.images) view.fields.images = base.images;
    if (!view.touched.reasoning) view.fields.reasoning = base.reasoning;
  }

  handleModelFormKey(key: KeyEvent): void {
    const view = this.view as ModelFormView;
    if (key.type === "esc") {
      this.view = view.returnView;
      this.render();
      return;
    }
    if (key.type === "tab" || key.type === "shift-tab") {
      this.moveModelFocus(view, key.type === "tab" ? 1 : -1);
      this.render();
      return;
    }
    if (key.type === "up" || key.type === "down") {
      this.moveModelFocus(view, key.type === "down" ? 1 : -1);
      this.render();
      return;
    }
    if (key.type === "left" || key.type === "right") {
      if (view.focus === 7) {
        view.actionIndex = view.actionIndex === 0 ? 1 : 0;
        this.render();
      }
      return;
    }
    if (key.type === "backspace") {
      if (view.focus === 0 && !view.editing) {
        view.fields.id = backspaceText(view.fields.id);
        this.updateModelAutoFill(view);
        view.error = undefined;
        this.render();
      } else if (view.focus === 1) {
        view.fields.context = backspaceText(view.fields.context);
        view.touched.context = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 2) {
        view.fields.output = backspaceText(view.fields.output);
        view.touched.output = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 3) {
        view.fields.inputCost = backspaceText(view.fields.inputCost);
        view.touched.inputCost = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 4) {
        view.fields.outputCost = backspaceText(view.fields.outputCost);
        view.touched.outputCost = true;
        view.error = undefined;
        this.render();
      }
      return;
    }
    if (key.type === "space") {
      if (view.focus === 5) {
        view.fields.images = !view.fields.images;
        view.touched.images = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 6) {
        view.fields.reasoning = !view.fields.reasoning;
        view.touched.reasoning = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 7) {
        view.actionIndex = view.actionIndex === 0 ? 1 : 0;
        this.render();
      }
      return;
    }
    if (key.type === "text") {
      if (view.focus === 0 && !view.editing) {
        view.fields.id = appendText(view.fields.id, key.text);
        this.updateModelAutoFill(view);
        view.error = undefined;
        this.render();
      } else if (view.focus === 1) {
        view.fields.context = appendText(view.fields.context, key.text);
        view.touched.context = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 2) {
        view.fields.output = appendText(view.fields.output, key.text);
        view.touched.output = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 3) {
        view.fields.inputCost = appendText(view.fields.inputCost, key.text);
        view.touched.inputCost = true;
        view.error = undefined;
        this.render();
      } else if (view.focus === 4) {
        view.fields.outputCost = appendText(view.fields.outputCost, key.text);
        view.touched.outputCost = true;
        view.error = undefined;
        this.render();
      }
      return;
    }
    if (key.type === "enter") {
      if (view.focus === 7) {
        if (view.actionIndex === 0) {
          this.view = view.returnView;
          this.render();
        } else {
          this.submitModelForm(view);
        }
        return;
      }
      this.submitModelForm(view);
    }
  }

  submitModelForm(view: ModelFormView): void {
    if (this.busy) return;
    const fields = view.fields;
    const id = fields.id.trim();
    if (!id) {
      view.error = "请输入模型 ID";
      view.focus = view.editing ? view.focus : 0;
      this.render();
      return;
    }
    if (hasControlChars(id) || /\s/.test(id)) {
      view.error = "模型 ID 不能包含空白或控制字符";
      view.focus = view.editing ? view.focus : 0;
      this.render();
      return;
    }
    const context = parsePositiveInt(fields.context);
    if (context === undefined) {
      view.error = "上下文窗口必须为正整数";
      view.focus = 1;
      this.render();
      return;
    }
    const output = parsePositiveInt(fields.output);
    if (output === undefined) {
      view.error = "最大输出 Token 必须为正整数";
      view.focus = 2;
      this.render();
      return;
    }
    if (output > context) {
      view.error = "最大输出不能超过上下文窗口";
      view.focus = 2;
      this.render();
      return;
    }
    const inputCostRaw = parsePrice(fields.inputCost);
    if (inputCostRaw === "negative") {
      view.error = "输入价格不得为负";
      view.focus = 3;
      this.render();
      return;
    }
    if (inputCostRaw === "invalid") {
      view.error = "请输入有效的输入价格（留空表示未知）";
      view.focus = 3;
      this.render();
      return;
    }
    const outputCostRaw = parsePrice(fields.outputCost);
    if (outputCostRaw === "negative") {
      view.error = "输出价格不得为负";
      view.focus = 4;
      this.render();
      return;
    }
    if (outputCostRaw === "invalid") {
      view.error = "请输入有效的输出价格（留空表示未知）";
      view.focus = 4;
      this.render();
      return;
    }
    const inputCost = inputCostRaw === undefined || typeof inputCostRaw === "number" ? inputCostRaw : undefined;
    const outputCost = outputCostRaw === undefined || typeof outputCostRaw === "number" ? outputCostRaw : undefined;
    const validation = validateModelParamInput({
      contextWindow: context,
      maxOutput: output,
      images: fields.images,
      reasoning: fields.reasoning,
      inputCost,
      outputCost,
    });
    if (validation) {
      view.error = validation;
      this.render();
      return;
    }
    void this.runSaveModel(view, {
      id,
      editing: view.editing,
      contextWindow: context,
      maxOutput: output,
      images: fields.images,
      reasoning: fields.reasoning,
      inputCost,
      outputCost,
    });
  }

  async runSaveModel(
    view: ModelFormView,
    input: Parameters<GateService["saveManualModel"]>[1],
  ): Promise<void> {
    const result = await this.withBusy(
      `正在保存模型「${input.id}」`,
      () => this.service.saveManualModel(view.providerId, input),
    );
    if (this.closed || this.view !== view) return;
    if (!result.ok) {
      view.error = result.error;
      this.render();
      return;
    }
    const parent = view.returnView;
    const provider = this.service.getProvider(view.providerId);
    parent.error = undefined;
    if (!view.editing) parent.query = "";
    parent.notice = result.merged
      ? `已合并同名模型「${input.id}」为手动模型，保留原有启用状态与未修改的参数`
      : view.editing
        ? `已保存模型参数：${input.id}`
        : `已添加手动模型：${input.id}`;
    if (result.warning) parent.notice = `${parent.notice} · ${result.warning}`;
    const models = provider ? this.filteredModels(provider, parent.query) : [];
    const idx = models.findIndex((m) => m.id === input.id);
    parent.selectedIndex = idx >= 0 ? idx : 0;
    parent.focus = "list";
    this.view = parent;
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Test pick / results
  // ---------------------------------------------------------------------------

  handleTestPickKey(key: KeyEvent): void {
    const view = this.view as TestPickView;
    const provider = this.service.getProvider(view.providerId);
    if (!provider) {
      this.openHome(undefined, { tone: "error", text: "服务商不存在或已被删除" });
      return;
    }
    const enabled = provider.models.filter((m) => m.enabled);
    if (enabled.length === 0) {
      this.openHome(provider.id, {
        tone: "warning",
        text: "该服务商没有已启用的模型，请先添加或启用模型后再测试连接。",
      });
      return;
    }
    view.selectedIndex = Math.max(0, Math.min(view.selectedIndex, enabled.length - 1));
    if (key.type === "esc") {
      this.openHome(provider.id);
      return;
    }
    if (key.type === "up" || key.type === "down") {
      const step = key.type === "down" ? 1 : -1;
      view.selectedIndex = (view.selectedIndex + step + enabled.length) % enabled.length;
      view.notice = undefined;
      this.render();
      return;
    }
    if (key.type === "enter") {
      const model = enabled[view.selectedIndex];
      void this.confirmTest(provider, model.id, view);
    }
  }

  async confirmTest(provider: ProviderRecord, modelId: string, view: TestPickView): Promise<void> {
    const lines = [
      `服务商：${provider.name}`,
      `模型：${modelId}`,
      "将向该模型发送一条最小测试对话，不包含当前会话内容。",
      "真实使用时可能产生费用；取消不会发送任何请求。",
      "测试结果仅说明本次目标模型的响应，不更改当前会话模型。",
    ];
    if (requiresHttpRiskConfirmation(provider.baseUrl)) {
      lines.push(`警告：${httpRiskText(provider.baseUrl)}`);
    }
    const choice = await this.askModal(
      "测试连接",
      lines,
      [
        { label: "取消", value: "cancel" },
        { label: "确认测试", value: "confirm", primary: true },
      ],
      "cancel",
    );
    if (choice !== "confirm") {
      if (!this.closed && this.view === view) {
        view.notice = "已取消测试：未发送任何请求。";
        this.render();
      }
      return;
    }
    const result = await this.withBusy(`正在测试连接 · ${provider.name} / ${modelId}`, () =>
      this.service.testProviderModel(provider.id, modelId),
    );
    if (this.closed) return;
    if (result.ok) {
      this.openHome(provider.id, {
        tone: "success",
        text: `测试通过 · ${provider.name} / ${modelId} 响应正常（仅本次测试，未更改当前会话模型）`,
      });
    } else {
      this.openHome(provider.id, {
        tone: "error",
        text: `测试失败 · ${provider.name} / ${modelId}：${result.error ?? "未知错误"}`,
      });
    }
  }

  handleResultsKey(key: KeyEvent): void {
    const view = this.view as ResultsView;
    if (view.results.length === 0) {
      this.openHome(view.returnProviderId);
      return;
    }
    view.selectedIndex = Math.max(0, Math.min(view.selectedIndex, view.results.length - 1));
    if (key.type === "esc") {
      this.openHome(view.returnProviderId ?? view.results[0].providerId);
      return;
    }
    if (key.type === "up" || key.type === "down") {
      const step = key.type === "down" ? 1 : -1;
      view.selectedIndex = (view.selectedIndex + step + view.results.length) % view.results.length;
      this.render();
      return;
    }
    if (key.type === "enter" || key.type === "space") {
      const result = view.results[view.selectedIndex];
      if (view.expanded.has(result.providerId)) view.expanded.delete(result.providerId);
      else view.expanded.add(result.providerId);
      this.render();
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  hintTokens(): Array<[string, string]> {
    if (this.modal) {
      return [
        ["←/→", "选择按钮"],
        ["Enter", "确认"],
        ["Esc", "取消"],
      ];
    }
    if (this.busy) return [];
    const view = this.view;
    const narrow = isNarrowWidth(this.deps.getSize().columns);
    switch (view.kind) {
      case "home": {
        const providers = this.service.getProviders();
        if (providers.length === 0) {
          return [
            ["Enter/A", "添加服务商"],
            ["Tab", "切换栏"],
            ["Esc", "关闭"],
          ];
        }
        if (view.focus === "menu" || (view.focus === "providers" && narrow && view.narrowDetail)) {
          return [
            ["↑/↓", "选择操作"],
            ["Enter", "执行"],
            ["Esc", narrow ? "返回列表" : "返回服务商"],
            ["Tab", "切换栏"],
            ["A/M/E/T/D/U/⇧U", "快捷键"],
          ];
        }
        if (view.focus === "tools") {
          return [
            ["↑/↓", "选择工具"],
            ["Enter", "执行"],
            ["Tab", "切换栏"],
            ["Esc", "返回"],
          ];
        }
        return [
          ["↑/↓", "选择服务商"],
          ["Enter", narrow ? "查看详情" : "进入操作"],
          ["Tab", "切换栏"],
          ["A", "添加"],
          ["M", "管理模型"],
          ["U", "更新模型"],
          ["⇧U", "更新全部"],
          ["E", "修改"],
          ["T", "测试"],
          ["D", "删除"],
          ["Esc", "关闭"],
        ];
      }
      case "pick":
        return [
          ["↑/↓", "选择服务商"],
          ["Enter", "确认"],
          ["Esc", "返回"],
        ];
      case "providerForm": {
        const focus = view.focus;
        if (focus === 4) {
          return [
            ["Enter", "管理自定义请求头"],
            ["Tab/↑↓", "切换字段"],
            ["Esc", "取消"],
          ];
        }
        if (focus === 5) {
          return [
            ["Space", "切换勾选"],
            ["Enter", "保存并验证"],
            ["Tab", "切换字段"],
            ["Esc", "取消"],
          ];
        }
        if (focus === 6) {
          return [
            ["←/→", "选择按钮"],
            ["Enter", "确认"],
            ["Esc", "取消"],
          ];
        }
        if (focus === 1) {
          return [
            ["←/→", "切换协议"],
            ["Enter", "保存并验证"],
            ["Tab", "切换字段"],
            ["Esc", "取消"],
          ];
        }
        return [
          ["Tab/↑↓", "切换字段"],
          ["Enter", "保存并验证"],
          ["Esc", "取消"],
          ...(focus === 3 ? ([["输入", "已遮蔽显示"]] as Array<[string, string]>) : []),
        ];
      }
      case "headerManager":
        return [
          ["↑/↓", "选择请求头"],
          ["Enter", "修改"],
          ["A", "添加请求头"],
          ["D", "移除请求头"],
          ["Esc", "返回表单"],
        ];
      case "headerForm":
        if (view.focus === 2) {
          return [
            ["←/→", "选择按钮"],
            ["Enter", "确认"],
            ["Esc", "返回"],
          ];
        }
        return [
          ["Tab/↑↓", "切换字段"],
          ["Enter", "保存请求头"],
          ["Esc", "返回"],
          ...(view.focus === 1 ? ([["输入", "已遮蔽显示"]] as Array<[string, string]>) : []),
        ];
      case "models":
        if (view.focus === "search") {
          return [
            ["输入", "搜索模型 ID"],
            ["Backspace", "删除"],
            ["Enter", "完成搜索"],
            ["Esc", "清除/返回列表"],
          ];
        }
        if (view.focus === "actions") {
          return [
            ["←/→", "选择操作"],
            ["Enter", "执行"],
            ["Tab", "切换区域"],
            ["Esc", "返回列表"],
          ];
        }
        return [
          ["↑/↓", "选择模型"],
          ["Space", "启用/禁用"],
          ["Enter", "修改参数"],
          ["/", "搜索"],
          ["Tab", "切换区域"],
          ["A", "添加模型"],
          ["Esc", "返回服务商"],
        ];
      case "modelForm":
        if (view.focus === 7) {
          return [
            ["←/→", "选择按钮"],
            ["Enter", "确认"],
            ["Esc", "取消"],
          ];
        }
        if (view.focus === 5 || view.focus === 6) {
          return [
            ["Space", "切换勾选"],
            ["Enter", "保存模型"],
            ["Tab", "切换字段"],
            ["Esc", "取消"],
          ];
        }
        return [
          ["Tab/↑↓", "切换字段"],
          ["Enter", "保存模型"],
          ["Esc", "取消"],
        ];
      case "testPick":
        return [
          ["↑/↓", "选择模型"],
          ["Enter", "测试连接"],
          ["Esc", "返回"],
        ];
      case "results":
        return [
          ["↑/↓", "选择结果"],
          ["Enter", "展开/收起"],
          ["Esc", "返回"],
        ];
    }
  }

  renderToLines(width: number, height: number): string[] {
    const lines: string[] = [];
    lines.push(this.renderHeader(width));
    if (this.busy) {
      const text = `⟳ ${this.busy}…`;
      for (const part of wrapText(text, width - 4)) {
        lines.push(styledLine(`  ${fg(COLORS.accent, part)}`, width, { bg: COLORS.panel, lineBg: COLORS.panel }));
      }
    }
    const flashLines = this.flash ? this.renderBanner(this.flash.text, this.flash.tone, width) : [];
    if (!this.modal && this.view.kind !== "home") lines.push(...flashLines);
    const hintTokens = this.hintTokens();
    const maxFooterLines = width < 60 ? 3 : 2;
    const footerLines = this.renderFooter(hintTokens, width, maxFooterLines);
    const used = lines.length + footerLines.length;
    const bodyHeight = Math.max(1, height - used);
    let body: string[];
    if (this.modal) body = this.renderModal(this.modal, width, bodyHeight);
    else if (this.view.kind === "home") body = this.renderHome(this.view as HomeView, width, bodyHeight);
    else if (this.view.kind === "pick") body = this.renderPick(this.view as PickView, width, bodyHeight);
    else if (this.view.kind === "providerForm") body = this.renderProviderForm(this.view as FormBase, width, bodyHeight);
    else if (this.view.kind === "headerManager") body = this.renderHeaderManager(this.view as HeaderManagerView, width, bodyHeight);
    else if (this.view.kind === "headerForm") body = this.renderHeaderForm(this.view as HeaderFormView, width, bodyHeight);
    else if (this.view.kind === "models") body = this.renderModels(this.view as ModelsView, width, bodyHeight);
    else if (this.view.kind === "modelForm") body = this.renderModelForm(this.view as ModelFormView, width, bodyHeight);
    else if (this.view.kind === "testPick") body = this.renderTestPick(this.view as TestPickView, width, bodyHeight);
    else body = this.renderResults(this.view as ResultsView, width, bodyHeight);

    if (body.length > bodyHeight) body = body.slice(0, bodyHeight);
    while (body.length < bodyHeight) body.push(styledLine("", width));
    const out = [...lines.filter(Boolean), ...body, ...footerLines];
    if (out.length > height) return out.slice(0, height);
    if (out.length < height) {
      while (out.length < height) out.push(styledLine("", width));
    }
    return out;
  }

  renderHeader(width: number): string {
    const titleMap: Record<string, string> = {
      home: "服务商管理",
      pick: "选择服务商",
      providerForm: "服务商配置",
      headerManager: "自定义请求头",
      headerForm: "自定义请求头",
      models: "管理模型",
      modelForm: "模型参数",
      testPick: "测试连接",
      results: "更新结果",
    };
    const title = titleMap[this.view.kind] ?? "";
    const left = `  ${fg(COLORS.accent, bold("Customed Gate"))} ${fg(COLORS.muted, "·")} ${fg(COLORS.fg, title)}`;
    const right = `${fg(COLORS.muted, this.deps.hostLabel)}  `;
    const leftWidth = Math.max(0, width - visibleWidth(right));
    const content = padEndVisible(left, leftWidth) + right;
    return styledLine(truncateVisible(content, width), width, { bg: COLORS.bar });
  }

  renderBanner(text: string, tone: FlashTone, width: number): string[] {
    const bgColor = toneBg(tone);
    const color = toneColor(tone);
    const innerWidth = Math.max(10, width - 4);
    const prefix = tonePrefix(tone);
    const wrapped = wrapText(safeText(text), innerWidth - visibleWidth(prefix));
    const out: string[] = [];
    wrapped.forEach((part, index) => {
      const content =
        "  " +
        fg(color, index === 0 ? prefix : "  ") +
        fg(COLORS.fg, part);
      out.push(styledLine(content, width, { bg: bgColor }));
    });
    return out;
  }

  renderFooter(tokens: Array<[string, string]>, width: number, maxLines: number): string[] {
    const innerWidth = Math.max(8, width - 4);
    const lines: string[] = [];
    let current = "";
    let currentWidth = 0;
    const separator = "  ";
    for (const [key, desc] of tokens) {
      const tokenPlain = `${key} ${desc}`;
      const tokenWidth = visibleWidth(tokenPlain);
      const sepWidth = current ? visibleWidth(separator) : 0;
      if (currentWidth + sepWidth + tokenWidth > innerWidth && current) {
        lines.push(current);
        if (lines.length >= maxLines) break;
        current = "";
        currentWidth = 0;
      }
      const styledToken = fg(COLORS.accent, key) + " " + fg(COLORS.muted, desc);
      const sep = current ? fg(COLORS.muted, separator) : "";
      current += sep + styledToken;
      currentWidth += sepWidth + tokenWidth;
    }
    if (lines.length < maxLines && current) lines.push(current);
    if (lines.length === 0) lines.push("");
    return lines.map((line) =>
      styledLine(`  ${truncateVisible(line, innerWidth)}`, width, { bg: COLORS.panelAlt }),
    );
  }

  padBody(lines: string[], height: number, width: number): string[] {
    const out = lines.slice(0, height);
    while (out.length < height) out.push(styledLine("", width));
    return out;
  }

  // ------------------------------- home --------------------------------------

  renderHome(view: HomeView, width: number, height: number): string[] {
    const providers = this.service.getProviders();
    this.ensureHomeSelection(view);
    this.lastNarrow = isNarrowWidth(width);
    if (providers.length === 0) return this.renderHomeEmpty(view, width, height);
    if (this.lastNarrow) {
      if (view.narrowDetail) return this.renderHomeNarrowDetail(view, width, height);
      return this.renderHomeNarrowList(view, width, height);
    }
    return this.renderHomeWide(view, width, height);
  }

  renderHomeEmpty(view: HomeView, width: number, height: number): string[] {
    const lines: string[] = [];
    const pad = Math.max(2, Math.floor((width - 60) / 2));
    const margin = " ".repeat(pad);
    lines.push(styledLine(margin + bold(fg(COLORS.fg, "尚未添加服务商")), width));
    lines.push(styledLine("", width));
    for (const part of wrapText(
      "还没有自定义服务商。按 Enter 或 A 打开添加表单；密钥输入会遮蔽显示。",
      Math.max(20, width - pad * 2),
    )) {
      lines.push(styledLine(margin + fg(COLORS.muted, part), width));
    }
    lines.push(styledLine("", width));
    const addFocused = view.focus === "tools" ? view.toolsIndex === 0 : true;
    const addLine =
      (view.focus === "tools" && view.toolsIndex === 0 ? fg(COLORS.accent, "› ") : "  ") +
      fg(addFocused ? COLORS.accent : COLORS.fg, "添加服务商") +
      "  " +
      fg(COLORS.muted, "[Enter / A]");
    lines.push(styledLine(margin + addLine, width, {
      lineBg: view.focus === "tools" && view.toolsIndex === 0 ? COLORS.hoverBg : undefined,
    }));
    const updateLine =
      (view.focus === "tools" && view.toolsIndex === 1 ? fg(COLORS.accent, "› ") : "  ") +
      fg(COLORS.muted, "更新全部模型") +
      "  " +
      fg(COLORS.muted, "(暂无可更新的服务商)");
    lines.push(styledLine(margin + updateLine, width, {
      lineBg: view.focus === "tools" && view.toolsIndex === 1 ? COLORS.hoverBg : undefined,
    }));
    if (view.notice) {
      lines.push(styledLine("", width));
      const tone = view.noticeTone ?? "info";
      for (const part of wrapText(safeText(view.notice), Math.max(20, width - pad * 2 - 3))) {
        lines.push(styledLine(margin + fg(toneColor(tone), tonePrefix(tone) + part), width));
      }
    }
    return this.padBody(lines, height, width);
  }

  computeWindow(count: number, selected: number, maxRows: number): { start: number; end: number } {
    if (count <= maxRows || maxRows <= 0) return { start: 0, end: Math.min(count, Math.max(0, maxRows)) };
    let start = Math.max(0, selected - Math.floor(maxRows / 2));
    if (start + maxRows > count) start = count - maxRows;
    return { start, end: start + maxRows };
  }

  leftProviderCell(provider: ProviderRecord, selected: boolean, active: boolean, width: number, lineIndex: 0 | 1): string {
    if (lineIndex === 0) {
      const marker = selected ? "› " : "  ";
      const activeTag = active ? " " + fg(COLORS.accent, "● 使用中") : "";
      const nameRaw = safeText(provider.name);
      const available = Math.max(4, width - 2 - (active ? 8 : 0));
      const name = truncateVisible(nameRaw, available);
      const content = fg(selected ? COLORS.accent : COLORS.fg, marker) + (selected ? bold(name) : name) + activeTag;
      return selected
        ? bg(COLORS.selBg, padEndVisible(content, width))
        : padEndVisible(content, width);
    }
    const proto = fg(COLORS.muted, `   ${protocolLabel(provider.protocol)}`);
    const content = truncateVisible(proto, width);
    return selected ? bg(COLORS.selBg, padEndVisible(content, width)) : padEndVisible(content, width);
  }

  renderHomeWide(view: HomeView, width: number, height: number): string[] {
    const providers = this.service.getProviders();
    const selected = providers.find((p) => p.id === view.selectedId) ?? providers[0];
    const current = this.service.getCurrentModel();
    const margin = 2;
    const innerWidth = Math.max(40, width - margin * 2);
    const leftWidth = Math.max(24, Math.floor(innerWidth * 0.38));
    const rightWidth = innerWidth - leftWidth - 3;

    const leftRows: string[] = new Array(height).fill("");
    leftRows[0] = padEndVisible(
      fg(COLORS.muted, "服务商") + "  " + fg(COLORS.muted, String(providers.length)),
      leftWidth,
    );

    const toolsHeight = 3;
    const listTop = 1;
    const listRowsAvailable = Math.max(2, height - listTop - toolsHeight);
    const rowHeight = 2;
    const maxProviders = Math.max(1, Math.floor(listRowsAvailable / rowHeight));
    const selectedIndex = providers.findIndex((p) => p.id === selected.id);
    const win = this.computeWindow(providers.length, Math.max(0, selectedIndex), maxProviders);
    let cursor = listTop;
    if (win.start > 0 && cursor < height - toolsHeight) {
      leftRows[cursor] = fg(COLORS.muted, `  ↑ 还有 ${win.start} 个`);
      cursor += 1;
    }
    for (let i = win.start; i < win.end && cursor + 1 < height - toolsHeight; i++) {
      const provider = providers[i];
      const isSelected = provider.id === selected.id;
      const isActive = !!current && current.providerId === provider.id;
      leftRows[cursor] = this.leftProviderCell(provider, isSelected, isActive, leftWidth, 0);
      leftRows[cursor + 1] = this.leftProviderCell(provider, isSelected, isActive, leftWidth, 1);
      cursor += 2;
    }
    if (win.end < providers.length) {
      const rem = providers.length - win.end;
      const lineIndex = Math.min(cursor, height - toolsHeight - 1);
      if (lineIndex >= 0) leftRows[lineIndex] = fg(COLORS.muted, `  ↓ 还有 ${rem} 个`);
    }

    const toolsLine = Math.max(0, height - toolsHeight);
    leftRows[toolsLine] = fg(COLORS.line, "─".repeat(leftWidth));
    const tool0Focused = view.focus === "tools" && view.toolsIndex === 0;
    const tool1Focused = view.focus === "tools" && view.toolsIndex === 1;
    leftRows[toolsLine + 1] = truncateVisible(
      (tool0Focused ? fg(COLORS.accent, "› ") : "  ") +
        fg(tool0Focused ? COLORS.accent : COLORS.fg, "添加服务商") +
        "  " +
        fg(COLORS.muted, "A"),
      leftWidth,
    );
    leftRows[toolsLine + 2] = truncateVisible(
      (tool1Focused ? fg(COLORS.accent, "› ") : "  ") +
        fg(tool1Focused ? COLORS.accent : COLORS.fg, "更新全部模型") +
        "  " +
        fg(COLORS.muted, "⇧U"),
      leftWidth,
    );
    if (tool0Focused) leftRows[toolsLine + 1] = bg(COLORS.hoverBg, padEndVisible(leftRows[toolsLine + 1], leftWidth));
    if (tool1Focused) leftRows[toolsLine + 2] = bg(COLORS.hoverBg, padEndVisible(leftRows[toolsLine + 2], leftWidth));
    for (let i = 0; i < leftRows.length; i++) {
      if (leftRows[i] === "") leftRows[i] = " ".repeat(leftWidth);
    }

    this.ensureMaskedKey(selected.id);
    const masked = this.maskedKeys.get(selected.id) ?? "••••••••";
    const rightLines = this.renderProviderDetail(
      selected,
      {
        focusMenu: view.focus === "menu",
        menuIndex: view.menuIndex,
        width: rightWidth,
        maskedKey: masked,
        current,
      },
    );
    while (rightLines.length < height) rightLines.push(" ".repeat(rightWidth));
    const divider = fg(COLORS.line, " │ ");
    const out: string[] = [];
    for (let i = 0; i < height; i++) {
      const left = padEndVisible(leftRows[i] ?? "", leftWidth);
      const right = padEndVisible(rightLines[i] ?? "", rightWidth);
      out.push(styledLine(`${" ".repeat(margin)}${left}${divider}${right}${" ".repeat(margin)}`, width));
    }
    if (view.notice) {
      const tone = view.noticeTone ?? "info";
      const banner = this.renderBanner(view.notice, tone, width);
      // Notice replaces top body rows to keep layout inside height.
      for (let i = 0; i < banner.length && i < out.length; i++) out[i] = banner[i];
    }
    return out;
  }

  renderProviderDetail(
    provider: ProviderRecord,
    options: {
      focusMenu: boolean;
      menuIndex: number;
      width: number;
      maskedKey: string;
      current: { providerId: string; modelId: string } | undefined;
    },
  ): string[] {
    const width = options.width;
    const lines: string[] = [];
    const active = !!options.current && options.current.providerId === provider.id;
    lines.push(bold(fg(COLORS.fg, safeText(provider.name))) + (active ? "  " + fg(COLORS.accent, "● 使用中") : ""));
    lines.push("");
    const addWrapped = (label: string, value: string, color: RGB = COLORS.fg) => {
      const labelText = fg(COLORS.muted, label);
      const firstPrefix = labelText + "  ";
      const wrapped = wrapText(value, Math.max(8, width - 10));
      wrapped.forEach((part, index) => {
        if (index === 0) lines.push(truncateVisible(firstPrefix + fg(color, part), width));
        else lines.push(" ".repeat(10) + fg(color, part));
      });
    };
    addWrapped("服务地址", safeText(provider.baseUrl));
    addWrapped("API 协议", protocolLabel(provider.protocol), COLORS.violet);
    addWrapped("API Key", options.maskedKey, options.maskedKey === "未设置" ? COLORS.red : COLORS.fg);
    const enabled = provider.models.filter((m) => m.enabled).length;
    const total = provider.models.length;
    const meterCount = 10;
    const filled = total > 0 ? Math.round((enabled / total) * meterCount) : 0;
    const meter =
      fg(COLORS.accent, "▮".repeat(filled)) + fg(COLORS.line, "▯".repeat(meterCount - filled));
    lines.push(
      truncateVisible(
        fg(COLORS.muted, "启用模型") + "  " + fg(COLORS.fg, `${enabled} / ${total}`) + "  " + meter,
        width,
      ),
    );
    if (provider.manual) {
      lines.push(fg(COLORS.warn, "  手动模式：不获取远端模型列表，对话未验证"));
    }
    lines.push("");
    const actions: Array<{ label: string; key: string; danger?: boolean }> = [
      { label: "管理模型", key: "M" },
      { label: "更新模型列表", key: "U" },
      { label: "修改服务商", key: "E" },
      { label: "测试连接", key: "T" },
      { label: "删除服务商", key: "D", danger: true },
    ];
    const header = fg(COLORS.muted, "操作");
    lines.push(header);
    actions.forEach((action, index) => {
      const focused = options.focusMenu && options.menuIndex === index;
      const marker = focused ? fg(COLORS.accent, "› ") : "  ";
      const labelColor = action.danger ? COLORS.red : focused ? COLORS.accent : COLORS.fg;
      const text = marker + fg(labelColor, action.label) + "  " + fg(COLORS.muted, action.key);
      const clipped = truncateVisible(text, width);
      lines.push(
        focused ? bg(COLORS.hoverBg, padEndVisible(clipped, width)) : clipped,
      );
    });
    return lines;
  }

  renderHomeNarrowList(view: HomeView, width: number, height: number): string[] {
    const providers = this.service.getProviders();
    const current = this.service.getCurrentModel();
    const out: string[] = [];
    const margin = "  ";
    const innerWidth = Math.max(20, width - 4);
    out.push(styledLine(margin + fg(COLORS.muted, `服务商  ${providers.length}`), width));
    const toolsHeight = 3;
    const availableRows = Math.max(2, height - 1 - toolsHeight);
    const selectedIndex = providers.findIndex((p) => p.id === view.selectedId);
    const maxProviders = Math.max(1, Math.floor(availableRows / 2));
    const win = this.computeWindow(providers.length, Math.max(0, selectedIndex), maxProviders);
    for (let i = win.start; i < win.end; i++) {
      const provider = providers[i];
      const selected = provider.id === providers[selectedIndex]?.id;
      const active = !!current && current.providerId === provider.id;
      const marker = selected ? fg(COLORS.accent, "› ") : "  ";
      const activeTag = active ? " " + fg(COLORS.accent, "● 使用中") : "";
      const name = truncateVisible(safeText(provider.name), innerWidth - 2 - (active ? 8 : 0));
      const line = styledLine(
        margin + marker + (selected ? bold(fg(selected ? COLORS.accent : COLORS.fg, name)) : fg(COLORS.fg, name)) + activeTag,
        width,
        { lineBg: selected ? COLORS.selBg : undefined },
      );
      out.push(line);
      out.push(
        styledLine(margin + "  " + fg(COLORS.muted, protocolLabel(provider.protocol)), width, {
          lineBg: selected ? COLORS.selBg : undefined,
        }),
      );
    }
    if (win.start > 0 || win.end < providers.length) {
      out.push(styledLine(margin + fg(COLORS.muted, `第 ${win.start + 1}–${win.end} 项 / 共 ${providers.length} 项`), width));
    }
    const spacer = Math.max(0, height - toolsHeight - out.length);
    for (let i = 0; i < spacer; i++) out.push(styledLine("", width));
    const t0 = view.focus === "tools" && view.toolsIndex === 0;
    const t1 = view.focus === "tools" && view.toolsIndex === 1;
    out.push(styledLine(margin + fg(COLORS.line, "─".repeat(innerWidth)), width));
    out.push(
      styledLine(
        margin +
          (t0 ? fg(COLORS.accent, "› ") : "  ") +
          fg(t0 ? COLORS.accent : COLORS.fg, "添加服务商") +
          "  " +
          fg(COLORS.muted, "A"),
        width,
        { lineBg: t0 ? COLORS.hoverBg : undefined },
      ),
    );
    out.push(
      styledLine(
        margin +
          (t1 ? fg(COLORS.accent, "› ") : "  ") +
          fg(t1 ? COLORS.accent : COLORS.fg, "更新全部模型") +
          "  " +
          fg(COLORS.muted, "⇧U"),
        width,
        { lineBg: t1 ? COLORS.hoverBg : undefined },
      ),
    );
    if (view.notice) {
      const tone = view.noticeTone ?? "info";
      const banner = this.renderBanner(view.notice, tone, width);
      return this.padBody([...banner, ...out], height, width);
    }
    return this.padBody(out, height, width);
  }

  renderHomeNarrowDetail(view: HomeView, width: number, height: number): string[] {
    const providers = this.service.getProviders();
    const selected = providers.find((p) => p.id === view.selectedId) ?? providers[0];
    this.ensureMaskedKey(selected.id);
    const masked = this.maskedKeys.get(selected.id) ?? "••••••••";
    const innerWidth = Math.max(20, width - 4);
    const detail = this.renderProviderDetail(selected, {
      focusMenu: true,
      menuIndex: view.menuIndex,
      width: innerWidth,
      maskedKey: masked,
      current: this.service.getCurrentModel(),
    });
    const lines = detail.map((content) => styledLine("  " + content, width));
    if (view.notice) {
      const banner = this.renderBanner(view.notice, view.noticeTone ?? "info", width);
      return this.padBody([...banner, ...lines], height, width);
    }
    return this.padBody(lines, height, width);
  }

  // ------------------------------- pick --------------------------------------

  renderPick(view: PickView, width: number, height: number): string[] {
    const providers = this.service.getProviders();
    const current = this.service.getCurrentModel();
    const titleMap: Record<PickPurpose, string> = {
      edit: "修改服务商 · 选择服务商",
      delete: "删除服务商 · 选择服务商",
      models: "管理模型 · 选择服务商",
      update: "更新模型列表 · 选择服务商",
    };
    const lines: string[] = [];
    lines.push(styledLine("  " + bold(fg(COLORS.fg, titleMap[view.purpose])), width));
    lines.push(styledLine("", width));
    if (view.notice) {
      lines.push(...this.renderBanner(view.notice, "error", width));
    }
    const maxRows = Math.max(1, height - lines.length - 1);
    const win = this.computeWindow(providers.length, view.selectedIndex, maxRows);
    if (win.start > 0) lines.push(styledLine("  " + fg(COLORS.muted, `↑ 还有 ${win.start} 个`), width));
    for (let i = win.start; i < win.end && lines.length < height; i++) {
      const provider = providers[i];
      const selected = i === view.selectedIndex;
      const active = !!current && current.providerId === provider.id;
      const marker = selected ? fg(COLORS.accent, "› ") : "  ";
      const name = safeText(provider.name);
      const tag = active ? "  " + fg(COLORS.accent, "● 使用中") : "";
      const line = `  ${marker}${selected ? bold(fg(COLORS.accent, name)) : fg(COLORS.fg, name)}${tag}  ${fg(COLORS.muted, protocolLabel(provider.protocol))}`;
      lines.push(styledLine(truncateVisible(line, width), width, { lineBg: selected ? COLORS.selBg : undefined }));
    }
    if (win.end < providers.length) lines.push(styledLine("  " + fg(COLORS.muted, `↓ 还有 ${providers.length - win.end} 个`), width));
    return this.padBody(lines, height, width);
  }

  // --------------------------- provider form ---------------------------------

  inputBox(text: string, focused: boolean, maxWidth: number, options?: { masked?: boolean; placeholder?: string }): string {
    const width = Math.max(8, maxWidth);
    let shown: string;
    if (options?.masked) {
      if (!text) {
        shown = fg(COLORS.muted, options.placeholder ?? "");
      } else {
        const chars = Array.from(text);
        const bullets = "•".repeat(Math.min(chars.length, Math.max(1, width - 4)));
        shown = fg(COLORS.fg, bullets);
      }
    } else if (!text) {
      shown = fg(COLORS.muted, options?.placeholder ?? "");
    } else {
      const chars = Array.from(text);
      const capped = width - 2;
      if (visibleWidth(text) > capped) {
        let tail = "";
        for (let i = chars.length - 1; i >= 0; i--) {
          const next = chars[i] + tail;
          if (visibleWidth(next) > capped) break;
          tail = next;
        }
        shown = fg(COLORS.fg, "…" + tail);
      } else {
        shown = fg(COLORS.fg, text);
      }
    }
    const inner = padEndVisible(shown, Math.max(0, width - 2));
    const caret = focused ? fg(COLORS.accent, "▌") : " ";
    const content = fg(COLORS.muted, "[") + inner + fg(COLORS.muted, "]") + caret;
    return content;
  }

  renderFormFieldLine(
    marker: string,
    label: string,
    body: string,
    width: number,
    focused: boolean,
    labelWidth = 16,
  ): string {
    const labelText = padEndVisible(fg(focused ? COLORS.accent : COLORS.muted, label), Math.min(labelWidth, Math.max(6, Math.floor(width / 3))));
    const line = `${marker}${labelText} ${body}`;
    return styledLine(truncateVisible(line, width), width, { lineBg: focused ? COLORS.hoverBg : undefined });
  }

  renderProviderForm(form: FormBase, width: number, height: number): string[] {
    const fields = form.fields;
    const lines: string[] = [];
    const title = form.mode === "edit" ? "修改服务商" : "添加服务商";
    lines.push(styledLine("  " + bold(fg(COLORS.fg, title)) + fg(COLORS.muted, form.mode === "edit" && form.editingId ? ` · ${safeText(this.service.getProvider(form.editingId)?.name ?? "")}` : ""), width));
    lines.push(styledLine("", width));
    if (form.error) lines.push(...this.renderBanner(form.error, "error", width));
    if (form.notice) lines.push(...this.renderBanner(form.notice, "info", width));
    const inputWidth = Math.max(18, width - 24);
    const labelWidth = Math.min(16, Math.max(8, Math.floor(width * 0.25)));
    const fieldIndicator = (index: number) => (form.focus === index ? fg(COLORS.accent, "› ") : "  ");

    lines.push(
      this.renderFormFieldLine(
        fieldIndicator(0),
        "服务商名称",
        this.inputBox(fields.name, form.focus === 0, inputWidth, { placeholder: "例如 主站" }),
        width,
        form.focus === 0,
        labelWidth,
      ),
    );
    const protocolIndex = PROTOCOLS.findIndex((p) => p.id === fields.protocol);
    const protocol = PROTOCOLS[protocolIndex >= 0 ? protocolIndex : 0];
    lines.push(
      this.renderFormFieldLine(
        fieldIndicator(1),
        "API 协议",
        fg(form.focus === 1 ? COLORS.accent : COLORS.violet, `◀ ${protocol.label} ▶`),
        width,
        form.focus === 1,
        labelWidth,
      ),
    );
    lines.push(
      this.renderFormFieldLine(
        fieldIndicator(2),
        "Base URL",
        this.inputBox(fields.baseUrl, form.focus === 2, inputWidth, { placeholder: "https://example.com/v1" }),
        width,
        form.focus === 2,
        labelWidth,
      ),
    );
    const keyPlaceholder =
      form.mode === "edit" ? "留空沿用原密钥" : "请输入 API Key（已遮蔽）";
    lines.push(
      this.renderFormFieldLine(
        fieldIndicator(3),
        "API Key",
        this.inputBox(fields.apiKey, form.focus === 3, inputWidth, {
          masked: true,
          placeholder: keyPlaceholder,
        }),
        width,
        form.focus === 3,
        labelWidth,
      ),
    );
    const headerNames = fields.headers.map((h) => safeText(h.name)).join("、");
    const headersSummary =
      fields.headers.length > 0
        ? `${fields.headers.length} 个（${truncateVisible(headerNames, Math.max(10, inputWidth - 12))}）`
        : "未配置";
    lines.push(
      this.renderFormFieldLine(
        fieldIndicator(4),
        "自定义请求头",
        fg(form.focus === 4 ? COLORS.accent : COLORS.fg, `${headersSummary}  [Enter 管理]`),
        width,
        form.focus === 4,
        labelWidth,
      ),
    );
    const checkbox = `[${fields.manual ? "x" : " "}]`;
    lines.push(
      this.renderFormFieldLine(
        fieldIndicator(5),
        "手动模式",
        fg(form.focus === 5 ? COLORS.accent : COLORS.fg, `${checkbox} 此服务商不提供模型列表，手动添加模型`),
        width,
        form.focus === 5,
        labelWidth,
      ),
    );
    if (fields.manual) {
      lines.push(styledLine("     " + fg(COLORS.warn, "手动模式：不获取模型列表，保存后对话能力未验证；初始没有模型。"), width));
    }
    lines.push(styledLine("", width));
    const saveLabel = form.mode === "edit" ? "验证并保存" : "登录并添加";
    const cancelSelected = form.focus === 6 && form.actionIndex === 0;
    const saveSelected = form.focus === 6 && form.actionIndex === 1;
    const cancelText = (cancelSelected ? fg(COLORS.accent, "› ") : "  ") + fg(cancelSelected ? COLORS.accent : COLORS.fg, "[ 取消 ]");
    const saveText = (saveSelected ? fg(COLORS.accent, "› ") : "  ") + fg(saveSelected ? COLORS.accent : COLORS.fg, `[ ${saveLabel} ]`);
    lines.push(styledLine("    " + cancelText + "   " + saveText, width, { lineBg: form.focus === 6 ? COLORS.hoverBg : undefined }));
    if (form.mode === "edit") {
      lines.push(styledLine("", width));
      lines.push(styledLine("  " + fg(COLORS.muted, "仅改名不会发送远端请求；地址、密钥、协议或请求头改变时会重新验证。"), width));
    }
    return this.padBody(lines, height, width);
  }

  // ------------------------- header manager/form -----------------------------

  renderHeaderManager(view: HeaderManagerView, width: number, height: number): string[] {
    const lines: string[] = [];
    const headers = view.form.fields.headers;
    lines.push(styledLine("  " + bold(fg(COLORS.fg, "自定义请求头")) + fg(COLORS.muted, ` · ${view.form.mode === "edit" ? "修改服务商" : "添加服务商"}`), width));
    lines.push(styledLine("", width));
    if (view.notice) lines.push(...this.renderBanner(view.notice, "info", width));
    lines.push(styledLine("  " + fg(COLORS.muted, `共 ${headers.length} 个（最多 50 个）· 敏感值只保存在宿主凭据中，表单提交前不会生效`), width));
    const topUsed = lines.length;
    const maxRows = Math.max(1, height - topUsed - 1);
    if (headers.length === 0) {
      lines.push(styledLine("", width));
      lines.push(styledLine("  " + fg(COLORS.muted, "尚未添加自定义请求头。按 A 或 Enter 添加。"), width));
      return this.padBody(lines, height, width);
    }
    const win = this.computeWindow(headers.length, view.selectedIndex, maxRows);
    for (let i = win.start; i < win.end; i++) {
      const header = headers[i];
      const selected = i === view.selectedIndex;
      const marker = selected ? fg(COLORS.accent, "› ") : "  ";
      const state = header.value === null ? "已保存（隐藏）" : "已输入（隐藏）";
      const line = `  ${marker}${selected ? bold(fg(COLORS.accent, safeText(header.name))) : fg(COLORS.fg, safeText(header.name))}  ${fg(COLORS.muted, "值：" + state)}`;
      lines.push(styledLine(truncateVisible(line, width), width, { lineBg: selected ? COLORS.selBg : undefined }));
    }
    if (win.start > 0 || win.end < headers.length) {
      lines.push(styledLine("  " + fg(COLORS.muted, `显示 ${win.start + 1}–${win.end} / 共 ${headers.length} 个`), width));
    }
    return this.padBody(lines, height, width);
  }

  renderHeaderForm(view: HeaderFormView, width: number, height: number): string[] {
    const lines: string[] = [];
    const target = view.editingSlot
      ? view.manager.form.fields.headers.find((h) => h.slot === view.editingSlot)
      : undefined;
    lines.push(styledLine("  " + bold(fg(COLORS.fg, view.editingSlot ? "修改自定义请求头" : "添加自定义请求头")), width));
    lines.push(styledLine("", width));
    if (view.error) lines.push(...this.renderBanner(view.error, "error", width));
    const inputWidth = Math.max(16, width - 24);
    const labelWidth = Math.min(10, Math.max(6, Math.floor(width * 0.2)));
    const marker = (idx: number) => (view.focus === idx ? fg(COLORS.accent, "› ") : "  ");
    const valuePlaceholder = view.editingSlot
      ? target?.value === null
        ? "留空沿用已保存的敏感值"
        : "留空保留当前输入值"
      : "请输入请求头值（已遮蔽）";
    lines.push(
      this.renderFormFieldLine(
        marker(0),
        "名称",
        this.inputBox(view.name, view.focus === 0, inputWidth, { placeholder: "例如 X-Client" }),
        width,
        view.focus === 0,
        labelWidth,
      ),
    );
    lines.push(
      this.renderFormFieldLine(
        marker(1),
        "值（遮蔽）",
        this.inputBox(view.value, view.focus === 1, inputWidth, { masked: true, placeholder: valuePlaceholder }),
        width,
        view.focus === 1,
        labelWidth,
      ),
    );
    lines.push(styledLine("", width));
    const cancel = view.focus === 2 && view.actionIndex === 0;
    const save = view.focus === 2 && view.actionIndex === 1;
    lines.push(
      styledLine(
        "    " +
          (cancel ? fg(COLORS.accent, "› ") : "  ") +
          fg(cancel ? COLORS.accent : COLORS.fg, "[ 取消 ]") +
          "   " +
          (save ? fg(COLORS.accent, "› ") : "  ") +
          fg(save ? COLORS.accent : COLORS.fg, "[ 保存请求头 ]"),
        width,
        { lineBg: view.focus === 2 ? COLORS.hoverBg : undefined },
      ),
    );
    return this.padBody(lines, height, width);
  }

  // ------------------------------- models ------------------------------------

  renderModels(view: ModelsView, width: number, height: number): string[] {
    const provider = this.service.getProvider(view.providerId);
    if (!provider) return [styledLine("  " + fg(COLORS.red, "服务商不存在或已被删除"), width)];
    const current = this.service.getCurrentModel();
    const filtered = this.filteredModels(provider, view.query);
    const active = !!current && current.providerId === provider.id;
    const enabledCount = provider.models.filter((m) => m.enabled).length;
    const lines: string[] = [];
    lines.push(
      styledLine(
        "  " +
          bold(fg(COLORS.fg, `${safeText(provider.name)} · 管理模型`)) +
          (active ? "  " + fg(COLORS.accent, "● 使用中") : ""),
        width,
      ),
    );
    lines.push(
      styledLine(
        "  " +
          fg(COLORS.muted, `已启用 ${enabledCount} / ${provider.models.length}`) +
          (view.query ? fg(COLORS.muted, ` · 匹配 ${filtered.length}`) : "") +
          fg(COLORS.muted, " · 勾选后立即生效"),
        width,
      ),
    );
    if (view.error) lines.push(...this.renderBanner(view.error, "error", width));
    if (view.notice) lines.push(...this.renderBanner(view.notice, "warning", width));
    const searchFocused = view.focus === "search";
    const searchMarker = searchFocused ? fg(COLORS.accent, "› ") : "  ";
    const searchWidth = Math.max(16, width - 16);
    const searchBox = this.inputBox(view.query, searchFocused, searchWidth, {
      placeholder: "搜索模型 ID（按 / 聚焦）",
    });
    lines.push(
      styledLine(
        "  " +
          fg(searchFocused ? COLORS.accent : COLORS.muted, "搜索") +
          "  " +
          searchBox,
        width,
        { lineBg: searchFocused ? COLORS.hoverBg : undefined },
      ),
    );
    const actions = ["全部启用", "全部禁用", "添加模型"];
    const actionParts = actions.map((label, index) => {
      const focused = view.focus === "actions" && view.actionIndex === index;
      return (
        (focused ? fg(COLORS.accent, "› ") : "  ") +
        fg(focused ? COLORS.accent : COLORS.fg, `[ ${label} ]`)
      );
    });
    lines.push(
      styledLine(
        "    " + actionParts.join("  "),
        width,
        { lineBg: view.focus === "actions" ? COLORS.hoverBg : undefined },
      ),
    );
    const listTop = lines.length;
    const maxRows = Math.max(1, height - listTop - 1);
    if (filtered.length === 0) {
      lines.push(styledLine("", width));
      if (provider.models.length === 0) {
        lines.push(styledLine("  " + bold(fg(COLORS.fg, "尚未添加模型")), width));
        lines.push(
          styledLine(
            "  " + fg(COLORS.muted, "按 Tab 到操作区选择「添加模型」，或按 A 手动添加模型。"),
            width,
          ),
        );
      } else {
        lines.push(styledLine("  " + fg(COLORS.muted, "没有匹配的模型，可修改搜索或按 A 手动添加。"), width));
      }
      return this.padBody(lines, height, width);
    }
    const selectedIndex = Math.max(0, Math.min(view.selectedIndex, filtered.length - 1));
    const win = this.computeWindow(filtered.length, selectedIndex, maxRows);
    for (let i = win.start; i < win.end; i++) {
      const model = filtered[i];
      const selected = i === selectedIndex;
      const marker = selected ? fg(COLORS.accent, "› ") : "  ";
      const checkbox = `[${model.enabled ? "x" : " "}]`;
      const idColor = model.enabled ? (selected ? COLORS.accent : COLORS.fg) : COLORS.muted;
      const manualTag = model.manual ? "  " + fg(COLORS.violet, "[手动]") : "";
      const rightHint = selected ? "  " + fg(COLORS.muted, "Enter 参数") : "";
      const leftPlainWidth = Math.max(8, width - 6 - visibleWidth(manualTag) - visibleWidth(rightHint));
      const idPart = truncateVisible(safeText(model.id), leftPlainWidth);
      const line =
        `  ${marker}${fg(COLORS.muted, checkbox)} ` +
        (selected ? bold(fg(idColor, idPart)) : fg(idColor, idPart)) +
        manualTag +
        rightHint;
      lines.push(styledLine(truncateVisible(line, width), width, { lineBg: selected ? COLORS.selBg : undefined }));
    }
    if (win.start > 0 || win.end < filtered.length) {
      lines.push(
        styledLine(
          "  " + fg(COLORS.muted, `显示 ${win.start + 1}–${win.end} / 共 ${filtered.length} 个模型（↑↓ 移动）`),
          width,
        ),
      );
    }
    return this.padBody(lines, height, width);
  }

  // ----------------------------- model form ----------------------------------

  renderModelForm(view: ModelFormView, width: number, height: number): string[] {
    const provider = this.service.getProvider(view.providerId);
    const lines: string[] = [];
    const title = view.editing ? `修改模型参数 · ${safeText(view.editingId ?? "")}` : "手动添加模型";
    lines.push(styledLine("  " + bold(fg(COLORS.fg, title)) + fg(COLORS.muted, ` · ${safeText(provider?.name ?? "")}`), width));
    lines.push(styledLine("", width));
    if (view.error) lines.push(...this.renderBanner(view.error, "error", width));
    const inputWidth = Math.max(14, Math.min(36, width - 34));
    const labelWidth = Math.min(24, Math.max(12, Math.floor(width * 0.34)));
    const marker = (idx: number) => (view.focus === idx ? fg(COLORS.accent, "› ") : "  ");
    const inputLine = (idx: number, label: string, value: string, placeholder?: string) =>
      this.renderFormFieldLine(
        marker(idx),
        label,
        this.inputBox(value, view.focus === idx, inputWidth, { placeholder }),
        width,
        view.focus === idx,
        labelWidth,
      );
    if (view.editing) {
      lines.push(
        this.renderFormFieldLine(
          "  ",
          "模型 ID",
          fg(COLORS.muted, `${safeText(view.fields.id)}（只读）`),
          width,
          false,
          labelWidth,
        ),
      );
    } else {
      lines.push(inputLine(0, "模型 ID", view.fields.id, "例如 gpt-5"));
    }
    lines.push(inputLine(1, "上下文窗口（Token）", view.fields.context));
    lines.push(inputLine(2, "最大输出 Token", view.fields.output));
    lines.push(inputLine(3, "输入价格（美元/百万 Token）", view.fields.inputCost, "未知"));
    lines.push(inputLine(4, "输出价格（美元/百万 Token）", view.fields.outputCost, "未知"));
    const checkboxLine = (idx: number, label: string, checked: boolean) =>
      this.renderFormFieldLine(
        marker(idx),
        label,
        fg(view.focus === idx ? COLORS.accent : COLORS.fg, `[${checked ? "x" : " "}] ${checked ? "支持" : "不支持"}`),
        width,
        view.focus === idx,
        labelWidth,
      );
    lines.push(checkboxLine(5, "图片输入", view.fields.images));
    lines.push(checkboxLine(6, "推理", view.fields.reasoning));
    lines.push(styledLine("  " + fg(COLORS.muted, "价格留空表示未知（不显示为免费）；窗口与输出须为正整数，最大输出不得大于窗口。"), width));
    lines.push(styledLine("", width));
    const cancel = view.focus === 7 && view.actionIndex === 0;
    const save = view.focus === 7 && view.actionIndex === 1;
    lines.push(
      styledLine(
        "    " +
          (cancel ? fg(COLORS.accent, "› ") : "  ") +
          fg(cancel ? COLORS.accent : COLORS.fg, "[ 取消 ]") +
          "   " +
          (save ? fg(COLORS.accent, "› ") : "  ") +
          fg(save ? COLORS.accent : COLORS.fg, "[ 保存模型 ]"),
        width,
        { lineBg: view.focus === 7 ? COLORS.hoverBg : undefined },
      ),
    );
    return this.padBody(lines, height, width);
  }

  // ------------------------------ test pick ----------------------------------

  renderTestPick(view: TestPickView, width: number, height: number): string[] {
    const provider = this.service.getProvider(view.providerId);
    if (!provider) return [styledLine("  " + fg(COLORS.red, "服务商不存在或已被删除"), width)];
    const enabled = provider.models.filter((m) => m.enabled);
    const lines: string[] = [];
    lines.push(styledLine("  " + bold(fg(COLORS.fg, "测试连接 · 选择目标模型")) + fg(COLORS.muted, ` · ${safeText(provider.name)}`), width));
    lines.push(styledLine("  " + fg(COLORS.muted, "仅在确认后发送一条最小测试对话，不包含当前会话内容，可能产生费用。"), width));
    lines.push(styledLine("", width));
    if (view.error) lines.push(...this.renderBanner(view.error, "error", width));
    if (view.notice) lines.push(...this.renderBanner(view.notice, "info", width));
    const top = lines.length;
    const maxRows = Math.max(1, height - top);
    const selectedIndex = Math.max(0, Math.min(view.selectedIndex, Math.max(0, enabled.length - 1)));
    const win = this.computeWindow(enabled.length, selectedIndex, maxRows);
    for (let i = win.start; i < win.end; i++) {
      const model = enabled[i];
      const selected = i === selectedIndex;
      const marker = selected ? fg(COLORS.accent, "› ") : "  ";
      const line = `  ${marker}${selected ? bold(fg(COLORS.accent, safeText(model.id))) : fg(COLORS.fg, safeText(model.id))}`;
      lines.push(styledLine(truncateVisible(line, width), width, { lineBg: selected ? COLORS.selBg : undefined }));
    }
    if (win.start > 0 || win.end < enabled.length) {
      lines.push(styledLine("  " + fg(COLORS.muted, `显示 ${win.start + 1}–${win.end} / 共 ${enabled.length} 个已启用模型`), width));
    }
    return this.padBody(lines, height, width);
  }

  // ------------------------------- results -----------------------------------

  resultsSummary(results: UpdateResult[]): string {
    const counts = { updated: 0, unchanged: 0, skipped: 0, failed: 0 };
    for (const result of results) counts[result.status] += 1;
    return `已更新 ${counts.updated} · 无变化 ${counts.unchanged} · 跳过 ${counts.skipped} · 失败 ${counts.failed}`;
  }

  resultBlockLines(result: UpdateResult, selected: boolean, expanded: boolean, width: number): { header: string; lines: string[] } {
    const marker = selected ? fg(COLORS.accent, "› ") : "  ";
    const status = `[${statusLabel(result.status)}]`;
    const statusColor =
      result.status === "failed"
        ? COLORS.red
        : result.status === "skipped"
          ? COLORS.warn
          : result.status === "unchanged"
            ? COLORS.muted
            : COLORS.accent;
    const counts =
      result.status === "updated"
        ? `新增 ${result.added.length} · 移除 ${result.removed.length}`
        : result.status === "unchanged"
          ? "新增 0 · 移除 0"
          : "";
    let header = `${marker}${fg(statusColor, status)} ${bold(fg(selected ? COLORS.accent : COLORS.fg, safeText(result.name)))}`;
    if (counts) header += `  ${fg(COLORS.muted, counts)}`;
    if (result.currentModelRemoved) header += `  ${fg(COLORS.warn, "! 当前会话模型受影响")}`;
    const lines: string[] = [];
    const indent = "      ";
    const wrapIdList = (label: string, ids: string[], color: RGB) => {
      if (ids.length === 0) return;
      const textLines = formatCountList(ids, 3, expanded);
      textLines.forEach((text, idx) => {
        const prefix = idx === 0 ? `${indent}${fg(COLORS.muted, label + "：")}` : `${indent}${" ".repeat(label.length + 1)}`;
        const wrapped = wrapText(text, Math.max(10, width - 6 - label.length - 1));
        wrapped.forEach((part, pidx) => {
          if (pidx === 0 && idx === 0) lines.push(prefix + fg(color, part));
          else lines.push(`${indent}${" ".repeat(label.length + 1)}${fg(color, part)}`);
        });
      });
    };
    if (result.status === "updated") {
      wrapIdList("新增", result.added, COLORS.accent);
      wrapIdList("移除", result.removed, COLORS.red);
    } else if (result.status === "unchanged") {
      lines.push(`${indent}${fg(COLORS.muted, result.reason ?? "模型列表无变化")}`);
    } else if (result.status === "skipped") {
      lines.push(`${indent}${fg(COLORS.warn, result.reason ?? "跳过")}`);
      if (result.preserved) lines.push(`${indent}${fg(COLORS.muted, result.preserved)}`);
    } else {
      lines.push(`${indent}${fg(COLORS.red, "原因：" + safeText(result.reason ?? "未知错误"))}`);
      if (result.preserved) lines.push(`${indent}${fg(COLORS.muted, "保留：" + safeText(result.preserved))}`);
      if (result.nextStep) lines.push(`${indent}${fg(COLORS.muted, "下一步：" + safeText(result.nextStep))}`);
    }
    if (result.currentModelRemoved) {
      lines.push(
        `${indent}${fg(COLORS.warn, "当前会话模型已被移除，请使用 /model 重新选择；未自动切换模型或重发对话。")}`,
      );
    }
    if (result.status === "updated") {
      const collapsedCounts = [...result.added, ...result.removed].length;
      if (collapsedCounts > 3) {
        lines.push(
          `${indent}${fg(COLORS.muted, expanded ? "按 Enter 收起变更 ID" : "按 Enter 展开全部变更 ID")}`,
        );
      }
    }
    return { header, lines };
  }

  renderResults(view: ResultsView, width: number, height: number): string[] {
    const lines: string[] = [];
    lines.push(styledLine("  " + bold(fg(COLORS.fg, view.title)) + fg(COLORS.muted, " · " + this.resultsSummary(view.results)), width));
    lines.push(styledLine("", width));
    const anyCurrentRemoved = view.results.some((r) => r.currentModelRemoved);
    if (anyCurrentRemoved) {
      const warning = this.renderBanner(
        "同步移除了当前会话模型：请使用 /model 重新选择；未自动切换模型、改用其他服务商或重发对话。",
        "warning",
        width,
      );
      lines.push(...warning);
    }
    // Build content blocks as framed lines; track header line indices.
    const framedLines: string[] = [];
    framedLines.push(lines[0], lines[1]);
    for (let i = 2; i < lines.length; i++) framedLines.push(lines[i]);
    const headerIndexes: number[] = [];
    view.results.forEach((result, index) => {
      const selected = index === view.selectedIndex;
      const block = this.resultBlockLines(result, selected, view.expanded.has(result.providerId), width);
      const headerLine = styledLine(truncateVisible("  " + block.header, width), width, {
        lineBg: selected ? COLORS.hoverBg : undefined,
      });
      headerIndexes.push(framedLines.length);
      framedLines.push(headerLine);
      for (const content of block.lines) {
        framedLines.push(styledLine(truncateVisible(content, width), width));
      }
      framedLines.push(styledLine("", width));
    });
    const fixedTop = 2 + (anyCurrentRemoved ? 1 : 0);
    if (framedLines.length <= height) {
      return this.padBody(framedLines, height, width);
    }
    const selectedHeaderLine = headerIndexes[Math.max(0, Math.min(view.selectedIndex, headerIndexes.length - 1))] ?? fixedTop;
    let start = Math.max(fixedTop, selectedHeaderLine - Math.floor((height - fixedTop) / 2));
    start = Math.min(start, Math.max(fixedTop, framedLines.length - height));
    const windowEnd = start + height;
    const out = framedLines.slice(start, windowEnd);
    if (start > fixedTop) {
      // sticky title summary at top
      out[0] = framedLines[0];
      out[1] = framedLines[1];
    }
    return this.padBody(out, height, width);
  }

  // ------------------------------- modal -------------------------------------

  renderModal(modal: ModalState, width: number, height: number): string[] {
    const boxWidth = Math.min(Math.max(24, width - 4), 72);
    const innerWidth = Math.max(16, boxWidth - 4);
    const content: string[] = [];
    content.push(bold(fg(COLORS.fg, safeText(modal.title))));
    content.push("");
    for (const line of modal.lines) {
      const wrapped = wrapText(safeText(line), innerWidth);
      for (const part of wrapped) content.push(fg(COLORS.fg, part));
    }
    content.push("");
    const buttons: string[] = modal.buttons.map((button, index) => {
      const focused = index === modal.focusIndex;
      const color = button.danger ? COLORS.red : focused ? COLORS.accent : COLORS.fg;
      return (focused ? fg(COLORS.accent, "› ") : "  ") + fg(color, `[ ${safeText(button.label)} ]`);
    });
    // Wrap button row if needed.
    let buttonLine = "";
    for (const part of buttons) {
      if (visibleWidth(buttonLine + "  " + part) > innerWidth && buttonLine) {
        content.push(buttonLine);
        buttonLine = part;
      } else {
        buttonLine = buttonLine ? buttonLine + "  " + part : part;
      }
    }
    if (buttonLine) content.push(buttonLine);

    const boxLines: string[] = [];
    const border = (text: string) => fg(COLORS.line, text);
    const titleLine = ` ${bold(fg(COLORS.accent, "Customed Gate"))} `;
    const topFill = Math.max(0, boxWidth - 2 - visibleWidth(titleLine));
    boxLines.push(border("┌") + titleLine + border("─".repeat(2)) + border("─".repeat(Math.max(0, topFill - 2))) + border("┐"));
    for (const item of content) {
      const padded = padEndVisible(item, innerWidth);
      boxLines.push(border("│") + " " + padded + " " + border("│"));
    }
    boxLines.push(border("└") + border("─".repeat(boxWidth - 2)) + border("┘"));
    const leftPad = Math.max(0, Math.floor((width - boxWidth) / 2));
    const framed = boxLines.map((line) => styledLine(" ".repeat(leftPad) + line, width));
    const topPad = Math.max(0, Math.floor((height - framed.length) / 2));
    const out: string[] = [];
    for (let i = 0; i < topPad; i++) out.push(styledLine("", width));
    out.push(...framed);
    while (out.length < height) out.push(styledLine("", width));
    if (out.length > height) {
      // Keep title/buttons visible if modal content is too tall for tiny terminals.
      const keepTop = out.slice(0, Math.max(1, height - 4));
      const bottom = framed.slice(-1);
      return this.padBody([...keepTop, ...bottom], height, width);
    }
    return out;
  }
}

function compactTools(providers: readonly ProviderRecord[]): string[] {
  return providers.length > 0 ? ["添加服务商", "更新全部模型"] : ["添加服务商"];
}
