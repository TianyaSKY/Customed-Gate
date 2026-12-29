export type KeyEvent =
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "enter" }
  | { type: "esc" }
  | { type: "tab" }
  | { type: "shift-tab" }
  | { type: "backspace" }
  | { type: "space" }
  | { type: "home" }
  | { type: "end" }
  | { type: "pageup" }
  | { type: "pagedown" }
  | { type: "delete" }
  | { type: "text"; text: string }
  | { type: "unknown" };

const EXACT: Record<string, KeyEvent> = {
  "\x1b[A": { type: "up" },
  "\x1bOA": { type: "up" },
  "\x1b[B": { type: "down" },
  "\x1bOB": { type: "down" },
  "\x1b[C": { type: "right" },
  "\x1bOC": { type: "right" },
  "\x1b[D": { type: "left" },
  "\x1bOD": { type: "left" },
  "\x1b[H": { type: "home" },
  "\x1bOH": { type: "home" },
  "\x1b[1~": { type: "home" },
  "\x1b[F": { type: "end" },
  "\x1bOF": { type: "end" },
  "\x1b[4~": { type: "end" },
  "\x1b[5~": { type: "pageup" },
  "\x1b[6~": { type: "pagedown" },
  "\x1b[3~": { type: "delete" },
  "\x1b[Z": { type: "shift-tab" },
  "\x1b": { type: "esc" },
  "\r": { type: "enter" },
  "\n": { type: "enter" },
  "\t": { type: "tab" },
  "\x7f": { type: "backspace" },
  "\x08": { type: "backspace" },
  "\x03": { type: "esc" },
  " ": { type: "space" },
};

function parseExtendedControl(data: string): KeyEvent | undefined {
  // Kitty CSI-u and xterm modifyOtherKeys. Only a press should dismiss a view,
  // never the repeat (:2) or release (:3) of that same key.
  const kitty = /^\x1b\[(\d+)(?:;(\d*)(?::1)?)?u$/.exec(data);
  const xterm = kitty ? null : /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
  if (!kitty && !xterm) return undefined;
  const code = Number(kitty?.[1] ?? xterm?.[2]);
  // Modifiers are one-based; Caps Lock and Num Lock don't change controls.
  const mods = (Number(kitty?.[2] || xterm?.[1] || 1) - 1) & ~(64 | 128);
  if (mods === 1 && code === 9) return EXACT["\x1b[Z"];
  if (mods === 4 && code === 99) return EXACT["\x03"];
  if (mods !== 0) return undefined;
  if (code === 27 || code === 13 || code === 9 || code === 127 || code === 8) {
    return EXACT[String.fromCharCode(code)];
  }
}

function isPrintable(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  if (cp < 0x20 || cp === 0x7f) return false;
  if (cp >= 0x80 && cp <= 0x9f) return false;
  return true;
}

export function parseKey(data: string): KeyEvent {
  if (!data) return { type: "unknown" };
  const pasteStart = data.indexOf("\x1b[200~");
  if (pasteStart >= 0) {
    const rest = data.slice(pasteStart + 6);
    const end = rest.indexOf("\x1b[201~");
    const pasted = end >= 0 ? rest.slice(0, end) : rest;
    const clean = Array.from(pasted)
      .filter((ch) => isPrintable(ch))
      .join("");
    if (clean) return { type: "text", text: clean };
    return { type: "unknown" };
  }
  const exact = EXACT[data];
  if (exact) return exact;
  if (data.startsWith("\x1b")) return parseExtendedControl(data) ?? { type: "unknown" };
  const cleanChars: string[] = [];
  for (const ch of Array.from(data)) {
    if (!isPrintable(ch)) return { type: "unknown" };
    cleanChars.push(ch);
  }
  if (cleanChars.length > 0) return { type: "text", text: cleanChars.join("") };
  return { type: "unknown" };
}

export function appendText(current: string, addition: string): string {
  const clean = Array.from(addition)
    .filter((ch) => isPrintable(ch))
    .join("");
  return current + clean;
}

export function backspaceText(current: string): string {
  const chars = Array.from(current);
  if (chars.length === 0) return current;
  chars.pop();
  return chars.join("");
}
