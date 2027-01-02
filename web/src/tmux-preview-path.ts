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

const BARE_FILENAME = /^(?:[^\s]+\.[a-z][a-z\d_-]{0,15}|Makefile|Dockerfile|Gemfile|Rakefile|README)$/i;

// xterm already joins soft wraps. A TUI can also print a newline and indent
// the rest of a path. Keep real line breaks between files, URLs and prose.
function continuesFilePath(previous: string, next: string): boolean {
  const left = previous.trimEnd();
  if (!left.includes("/") || left.includes("://")) return false;
  const right = splitLineNumber(trimFileSelection(next.trim())).path;
  if (!right || /^(?:\/|~\/|\.{1,2}\/|[a-z][a-z\d+.-]*:)/i.test(right)) return false;
  if (/\s/.test(right) && !/[./]/.test(right)) return false;
  if (left.endsWith("/")) return true;
  // Inside a component require indentation and an unfinished name.
  const name = left.slice(left.lastIndexOf("/") + 1);
  return /^[ \t]/.test(next) && /^[\p{L}\p{N}_-]+$/u.test(name) && !BARE_FILENAME.test(name) && /[./]/.test(right);
}

function joinFileRows(text: string): string {
  if (!text.includes("\n")) return text;
  const rows = text.split(/\r?\n/);
  for (let i = 1; i < rows.length; i++) {
    if (!continuesFilePath(rows[i - 1], rows[i])) return text;
  }
  return text.replace(/[ \t]*\r?\n[ \t]*/g, "");
}

/** Interpret only the selected text, never submit terminal output to search for files. */
export function selectionAction(text: string): SelectionAction | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  const input = joinFileRows(trimmed).replace(/^([\x60"'])(.+)\1$/, "$2");
  if (/[\u0000-\u001f\u007f]/.test(input)) return null;
  if (/^https?:\/\/\S+$/i.test(input)) {
    try { return { type: "link", url: new URL(input).href }; }
    catch { return null; }
  }
  const target = splitLineNumber(trimFileSelection(input));
  if (target.lineNumber !== undefined) target.path = trimFileSelection(target.path.trimEnd());
  const path = target.path;
  if (!path || path.startsWith("//") || path.endsWith("/") || path.split("/").includes("..")
    || /[<>|*?"\x60\\]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith("~/")) return null;
  if (!path.includes("/") && !BARE_FILENAME.test(path)) return null;
  if (/\s/.test(path)) {
    if (!/^(?:\/|\.\/|\S+\/)/.test(path)) return null;
    if (trimmed.includes("\n") && (/\s\//.test(path) || !BARE_FILENAME.test(path.split(/\s+/).at(-1)!))) return null;
  }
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
  const slashSelected = path.startsWith("/");
  // Only the leading marker is guaranteed to be contiguous in the raw selection.
  prefix += text.slice(0, text.indexOf(slashSelected ? "/" : path.slice(0, 2)));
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
  const continuesRow = (y: number): boolean => {
    const line = buffer.getLine(y);
    return !!line && (line.isWrapped || continuesFilePath(
      buffer.getLine(y - 1)?.translateToString(true) ?? "", line.translateToString(true),
    ));
  };
  let first = row;
  while (first > 0 && row - first < 32 && continuesRow(first)) first--;
  let text = "";
  const offsets: number[] = [];
  let endOffset = first * terminal.cols;
  for (let y = first; y <= row + 32; y++) {
    const line = buffer.getLine(y);
    if (!line || (y > row && !continuesRow(y))) break;
    endOffset = (y + 1) * terminal.cols;
    let startColumn = 0;
    if (y > first && !line.isWrapped) {
      // Drop display padding only in the token map. Keep original cell coordinates.
      text = text.trimEnd();
      offsets.length = text.length;
      startColumn = line.translateToString(true).search(/\S/);
    }
    for (let x = startColumn; x < terminal.cols; x++) {
      const cell = line.getCell(x);
      if (!cell?.getWidth()) continue;
      const value = cell.getChars() || " ";
      text += value;
      for (let i = 0; i < value.length; i++) offsets.push(y * terminal.cols + x);
    }
  }
  offsets.push(endOffset);
  // Skipped indentation and row padding lie inside the cell range but outside
  // the filename. Map both cells of a wide character to the same text offset.
  const wideTail = buffer.getLine(row)?.getCell(column)?.getWidth() === 0;
  const hit = offsets.indexOf(row * terminal.cols + column - (wideTail ? 1 : 0));
  if (hit < 0) return null;
  // Keep spaces inside quoted names or a path ending in a file extension.
  // Stop at the first complete filename so adjacent output isn't selected.
  const tokens = /([\x60"'])([^\x60"']+)\1|[^\s\x60"'<>()[\]{}，。；：！？、（）【】]+/gu;
  for (const match of text.matchAll(tokens)) {
    const raw = match[2] ?? match[0];
    let value = raw.replace(/^[^/:]+:(?=\/(?!\/))/, "").replace(/[.,;:!?]+$/, "");
    if (!value) continue;
    const index = match.index! + match[0].indexOf(value);
    const spansRows = Math.floor(offsets[index] / terminal.cols)
      !== Math.floor(offsets[index + value.length - 1] / terminal.cols);
    const pathWithSpaces = value.startsWith("/") || (spansRows && value.includes("/") && !value.includes("://"));
    if (!match[2] && pathWithSpaces && !/\.\w+$/.test(splitLineNumber(value).path)) {
      const continuation = /^(?: [^\s/\x60"'<>()[\]{}，。；：！？、（）【】]+){1,12}?\.\w+(?::\d+(?::\d+)?|#L\d+)?(?=$|[\s,.;，。；)）])/u
        .exec(text.slice(index + value.length));
      if (continuation) value += continuation[0];
    }
    if (index <= hit && hit < index + value.length && selectionAction(value)) {
      return { start: offsets[index], end: offsets[index + value.length] };
    }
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
