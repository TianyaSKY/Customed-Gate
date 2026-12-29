import type { ErrorKind } from "./types.ts";

export function maskSecret(value: string | undefined | null): string {
  if (!value) return "未设置";
  const chars = Array.from(value);
  if (chars.length <= 4) return "••••";
  return "••••••••" + chars.slice(-4).join("");
}

export function shortMask(value: string): string {
  const chars = Array.from(value);
  if (chars.length <= 4) return "••••";
  return "••••" + chars.slice(-4).join("");
}

export function stripControlChars(value: string): string {
  // Remove ANSI CSI/OSC sequences and C0/C1 controls (except none kept here).
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function safeText(value: unknown): string {
  return stripControlChars(String(value ?? ""));
}

export function hasControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f-\x9f]/.test(value);
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export function isValidHeaderName(name: string): boolean {
  return HEADER_NAME_RE.test(name);
}
export function isValidHeaderValue(value: string): boolean {
  return value.length > 0 && !/[\r\n\x00]/.test(value);
}

export function codePointWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    codePoint === 0xfeff
  ) {
    return 0;
  }
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/;

export interface TextToken {
  text: string;
  width: number;
  ansi: boolean;
}

export function tokenizeVisible(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\x1b") {
      const rest = text.slice(i);
      const match = ANSI_RE.exec(rest);
      if (match) {
        tokens.push({ text: match[0], width: 0, ansi: true });
        i += match[0].length;
        continue;
      }
    }
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    tokens.push({ text: ch, width: codePointWidth(cp), ansi: false });
    i += ch.length;
  }
  return tokens;
}

export function visibleWidth(text: string): number {
  let width = 0;
  for (const token of tokenizeVisible(text)) width += token.width;
  return width;
}

export function truncateVisible(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  let width = 0;
  let out = "";
  let hasAnsi = false;
  let truncated = false;
  for (const token of tokenizeVisible(text)) {
    if (token.width === 0 && token.ansi) {
      out += token.text;
      hasAnsi = true;
      continue;
    }
    if (width + token.width > maxWidth) {
      truncated = true;
      break;
    }
    out += token.text;
    width += token.width;
  }
  if (truncated && hasAnsi && !out.endsWith("\x1b[0m")) out += "\x1b[0m";
  return out;
}

export function padEndVisible(text: string, width: number): string {
  const clipped = truncateVisible(text, width);
  const remaining = width - visibleWidth(clipped);
  return remaining > 0 ? clipped + " ".repeat(remaining) : clipped;
}

export function padStartVisible(text: string, width: number): string {
  const clipped = truncateVisible(text, width);
  const remaining = width - visibleWidth(clipped);
  return remaining > 0 ? " ".repeat(remaining) + clipped : clipped;
}

export function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [""];
  const paragraphs = text.split(/\r?\n/);
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      lines.push("");
      continue;
    }
    const tokens = tokenizeVisible(paragraph);
    let line = "";
    let lineWidth = 0;
    for (const token of tokens) {
      if (token.ansi) {
        line += token.text;
        continue;
      }
      if (lineWidth + token.width > width && lineWidth > 0) {
        lines.push(line);
        line = "";
        lineWidth = 0;
      }
      if (token.width > width && lineWidth === 0) {
        // Extremely narrow terminal: avoid infinite issues, accept the character.
        line += token.text;
        lineWidth += token.width;
        continue;
      }
      line += token.text;
      lineWidth += token.width;
    }
    lines.push(line);
  }
  return lines.length > 0 ? lines : [""];
}

export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

export function shortId(bytes = 6): string {
  const arr = new Uint8Array(bytes);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class GateError extends Error {
  kind: ErrorKind;
  status?: number;
  constructor(kind: ErrorKind, message: string, status?: number) {
    super(message);
    this.name = "GateError";
    this.kind = kind;
    this.status = status;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function errorKind(error: unknown): ErrorKind {
  if (error instanceof GateError) return error.kind;
  return "network";
}

export function formatCountList(ids: readonly string[], collapsedLimit: number, expanded: boolean): string[] {
  if (ids.length === 0) return [];
  if (expanded || ids.length <= collapsedLimit) {
    return [ids.map(safeText).join("、")];
  }
  return [
    `${ids
      .slice(0, collapsedLimit)
      .map(safeText)
      .join("、")} … 共 ${ids.length} 个（Enter 展开）`,
  ];
}

export function parsePositiveInt(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

export function parsePrice(value: string): number | undefined | "invalid" | "negative" {
  const text = value.trim();
  if (text === "") return undefined;
  if (text.startsWith("-")) {
    const rest = text.slice(1).trim();
    if (rest !== "" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(rest)) return "negative";
    return "invalid";
  }
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return "invalid";
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) return "invalid";
  return parsed;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
