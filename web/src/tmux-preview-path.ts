import type { Terminal } from "@xterm/xterm";

export type PreviewTarget = { path: string; lineNumber?: number };
type SelectionAction = { type: "file"; target: PreviewTarget } | { type: "link"; url: string };

function splitLineNumber(input: string): PreviewTarget {
  const suffix = /(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)$/i.exec(input);
  return suffix ? { path: input.slice(0, suffix.index), lineNumber: Number(suffix[1] || suffix[2]) } : { path: input };
}

const OPENING_BRACKET: Record<string, string> = {
  ")": "(", "）": "（", "]": "[", "】": "【", "］": "［", "}": "{", "｝": "｛", "》": "《", "」": "「", "』": "『",
};

function trimFileSelection(value: string): string {
  while (value) {
    const last = value.at(-1)!;
    const sentenceEnd = last === "." && !value.endsWith("..") && !value.endsWith("/.");
    if (sentenceEnd || /[。，、；,;!！?？]/.test(last)) {
      value = value.slice(0, -1).trimEnd();
      continue;
    }
    const open = OPENING_BRACKET[last];
    if (!open) break;
    // Strip a stray closer or a pair surrounding the entire selection.
    // A matching opener inside the filename belongs to it, e.g. src/draft(2).
    let depth = 1;
    let i = value.length - 2;
    for (; i >= 0; i--) {
      if (value[i] === last) depth++;
      if (value[i] === open && --depth === 0) break;
    }
    if (i > 0) break;
    value = value.slice(i === 0 ? 1 : 0, -1).trim();
  }
  return value.replace(/^([\x60"'])(.+)\1$/, "$2").trim();
}

/** Interpret only the selected text, never submit terminal output to search for files. */
export function selectionAction(text: string): SelectionAction | null {
  const input = text.trim().replace(/^([\x60"'])(.+)\1$/, "$2");
  if (!input || input.length > 4096 || /[\u0000-\u001f\u007f]/.test(input)) return null;
  if (/^https?:\/\/\S+$/i.test(input)) {
    try { return { type: "link", url: new URL(input).href }; }
    catch { return null; }
  }
  const target = splitLineNumber(trimFileSelection(input));
  if (target.lineNumber !== undefined) target.path = trimFileSelection(target.path.trimEnd());
  const path = target.path;
  if (!path || path.startsWith("//") || path.endsWith("/") || path.split("/").includes("..")
    || /[<>|*?"\x60\\]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith("~/")) return null;
  if (!path.includes("/") && !/^(?:[^\s]+\.[a-z][a-z\d_-]{0,15}|Makefile|Dockerfile|Gemfile|Rakefile|README)$/i.test(path)) return null;
  if (/\s/.test(path) && !/^(?:\/|\.\/|\S+\/)/.test(path)) return null;
  return { type: "file", target };
}

/** Git shows the old/new paths as a/... and b/.... A drag may start at
 * the marker, the slash, or the actual path. Never rewrite clipboard text. */
export function terminalSelectionAction(terminal: Terminal, start: number, text: string): SelectionAction | null {
  const action = selectionAction(text);
  if (action?.type !== "file") return action;
  const path = action.target.path;
  if (!/^(?:[ab])?\/[^/]/.test(path)) return action;

  const buffer = terminal.buffer.active;
  let row = Math.floor(start / terminal.cols);
  let line = buffer.getLine(row);
  const column = start % terminal.cols;
  let prefix = column ? line?.translateToString(false, 0, column) ?? "" : "";
  while (line?.isWrapped && row > 0 && prefix.length < 4096) {
    line = buffer.getLine(--row);
    prefix = (line?.translateToString(false) ?? "") + prefix;
  }
  prefix += text.slice(0, text.indexOf(path));
  const slashSelected = path.startsWith("/");
  if (slashSelected && !/(?:^|\s)[ab]$/.test(prefix)) return action;
  const beforeMarker = slashSelected ? prefix.slice(0, -1) : prefix;
  // Keep real a/ and b/ directories intact outside a diff header.
  if (!/(?:^|\s)(?:---|\+\+\+|diff --git(?:\s+a\/.*)?)\s+$/.test(beforeMarker)) return action;
  const relative = path.slice(slashSelected ? 1 : 2);
  return { type: "file", target: { ...action.target, path: relative } };
}

// Map JS character offsets back to xterm cells. Chinese characters may span
// two cells, and combining marks need not occupy a separate cell at all.
export function terminalPathRange(terminal: Terminal, column: number, row: number): { start: number; end: number } | null {
  const buffer = terminal.buffer.active;
  let first = row;
  while (first > 0 && row - first < 32 && buffer.getLine(first)?.isWrapped) first--;
  let text = "";
  const offsets: number[] = [];
  let endOffset = first * terminal.cols;
  for (let y = first; y <= row + 32; y++) {
    const line = buffer.getLine(y);
    if (!line || (y > row && !line.isWrapped)) break;
    endOffset = (y + 1) * terminal.cols;
    for (let x = 0; x < terminal.cols; x++) {
      const cell = line.getCell(x);
      if (!cell?.getWidth()) continue;
      const value = cell.getChars() || " ";
      text += value;
      for (let i = 0; i < value.length; i++) offsets.push(y * terminal.cols + x);
    }
  }
  offsets.push(endOffset);
  const hit = row * terminal.cols + column;
  // Keep spaces inside quoted names or a path ending in a file extension.
  // Stop at the first complete filename so adjacent output isn't selected.
  const tokens = /([\x60"'])([^\x60"']+)\1|[^\s\x60"'<>()[\]{}，。；：！？、（）【】]+/gu;
  for (const match of text.matchAll(tokens)) {
    const raw = match[2] ?? match[0];
    let value = raw.replace(/^[^/:]+:(?=\/(?!\/))/, "").replace(/[.,;:!?]+$/, "");
    const index = match.index! + match[0].indexOf(value);
    if (!match[2] && value.startsWith("/") && !/\.\w+(?::\d+|#L\d+)?$/.test(value)) {
      const continuation = /^(?: [^\s/\x60"'<>()[\]{}，。；：！？、（）【】]+){1,12}?\.\w+(?::\d+(?::\d+)?|#L\d+)?(?=$|[\s,.;，。；)）])/u
        .exec(text.slice(index + value.length));
      if (continuation) value += continuation[0];
    }
    const start = offsets[index]!, end = offsets[index + value.length]!;
    if (start <= hit && hit < end && selectionAction(value)) return { start, end };
  }
  return null;
}

/** Resolve Markdown references within their original Session or temporary tree. */
export function previewLink(current: string, href: string, root: string): PreviewTarget | null {
  const target = splitLineNumber(href);
  if (!href || href.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(target.path)) return null;
  let path: string;
  try { path = decodeURIComponent(target.path.split(/[?#]/, 1)[0]!); }
  catch { return null; }
  if (!path || /[\u0000-\u001f\\]/.test(path) || path.startsWith("//")) return null;
  const prefix = root === "/" ? "/" : root + "/";
  const session = current.startsWith(prefix);
  const base = session ? prefix : current.startsWith("/private/tmp/") ? "/private/tmp/" : "/tmp/";
  const parts = current.slice(base.length).split("/").slice(0, -1);
  if (!session && base === "/private/tmp/" && path.startsWith("/tmp/")) path = "/private" + path;
  if (path.startsWith("/")) {
    if (path.startsWith(base)) path = path.slice(base.length);
    else if (!session || /^\/(?:tmp|private|Users|home|etc|var|opt|Volumes)\//.test(path)) return null;
    parts.length = 0;
  }
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length ? { ...target, path: base + parts.join("/") } : null;
}
