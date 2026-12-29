import { padEndVisible, truncateVisible, visibleWidth } from "./util.ts";

export type RGB = readonly [number, number, number];

export const COLORS = {
  bg: [21, 25, 31] as RGB,
  panel: [29, 34, 43] as RGB,
  panelAlt: [27, 32, 40] as RGB,
  bar: [36, 41, 50] as RGB,
  line: [52, 60, 72] as RGB,
  fg: [236, 241, 246] as RGB,
  muted: [162, 175, 192] as RGB,
  accent: [114, 225, 191] as RGB,
  violet: [183, 172, 255] as RGB,
  red: [255, 150, 151] as RGB,
  warn: [237, 191, 97] as RGB,
  selBg: [28, 55, 53] as RGB,
  hoverBg: [41, 49, 60] as RGB,
  inputBg: [16, 21, 26] as RGB,
  successBg: [27, 56, 51] as RGB,
  errorBg: [61, 40, 47] as RGB,
  warningBg: [61, 53, 32] as RGB,
};

function rgbCodes(color: RGB, layer: 38 | 48): string {
  return `${layer};2;${color[0]};${color[1]};${color[2]}`;
}

export function fg(color: RGB, text: string): string {
  if (!text) return "";
  return `\x1b[${rgbCodes(color, 38)}m${text}\x1b[39m`;
}

export function bg(color: RGB, text: string): string {
  if (!text) return "";
  return `\x1b[${rgbCodes(color, 48)}m${text}\x1b[49m`;
}

export function bold(text: string): string {
  if (!text) return "";
  return `\x1b[1m${text}\x1b[22m`;
}

export function underline(text: string): string {
  if (!text) return "";
  return `\x1b[4m${text}\x1b[24m`;
}

export function styledLine(
  content: string,
  width: number,
  options?: { bg?: RGB; lineBg?: RGB; reset?: boolean },
): string {
  const baseBg = options?.bg ?? COLORS.bg;
  const clipped = truncateVisible(content, width);
  const padded = padEndVisible(clipped, width);
  const lineBg = options?.lineBg;
  const inner = lineBg ? `\x1b[${rgbCodes(lineBg, 48)}m${padded}\x1b[49m` : padded;
  return `\x1b[${rgbCodes(baseBg, 48)}m${inner}\x1b[0m`;
}

export function blankLine(width: number, lineBg?: RGB): string {
  return styledLine(" ".repeat(width), width, { lineBg });
}

export function boxText(text: string, width: number): string[] {
  const clipped = truncateVisible(text, Math.max(1, width));
  return [clipped];
}

export function joinColumns(columns: Array<{ text: string; width: number }>): string {
  return columns.map((column) => padEndVisible(column.text, column.width)).join("");
}

export function separatorLine(width: number, lineColor: RGB = COLORS.line): string {
  return fg(lineColor, "─".repeat(Math.max(1, width)));
}

export function sameWidth(content: string, width: number): string {
  return padEndVisible(content, width);
}

export function maxContentWidth(width: number): number {
  return Math.max(10, width);
}

export function visibleLength(text: string): number {
  return visibleWidth(text);
}
