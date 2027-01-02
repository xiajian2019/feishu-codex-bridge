import { describe, expect, it } from "bun:test";
import type { Terminal } from "@xterm/xterm";
import { previewLink, selectionAction, terminalPathRange, terminalSelectionAction } from "../web/src/tmux-preview-path.js";

function buffer(lines: string[], cols: number, wrapped: number[] = []): Terminal {
  const rows = lines.map((line, row) => {
    const cells = Array.from(line).flatMap(char => /[\u4e00-\u9fff：。]/.test(char)
      ? [{ char, width: 2 }, { char: "", width: 0 }] : [{ char, width: 1 }]);
    return {
      isWrapped: wrapped.includes(row),
      translateToString: (_trim: boolean, from = 0, to = cols) => cells.slice(from, to).map(cell => cell.char).join(""),
      getCell: (col: number) => ({ getChars: () => cells[col]?.char ?? "", getWidth: () => cells[col]?.width ?? 1 }),
    };
  });
  return { cols, buffer: { active: { getLine: (y: number) => rows[y] } } } as unknown as Terminal;
}

describe("terminal selection menu", () => {
  it("recognizes a single file with optional line and column or URL, without treating arbitrary text as a path", () => {
    expect(selectionAction("  /private/tmp/设计方案.md  ")).toEqual({ type: "file", target: { path: "/private/tmp/设计方案.md" } });
    expect(selectionAction("'src/index.ts:120:6'")).toEqual({ type: "file", target: { path: "src/index.ts", lineNumber: 120 } });
    expect(selectionAction("README.md#L60-L74")).toEqual({ type: "file", target: { path: "README.md", lineNumber: 60 } });
    expect(selectionAction("https://example.com/doc.md")).toEqual({ type: "link", url: "https://example.com/doc.md" });
    for (const value of ["text", "see /tmp/note.md", "/tmp/", "a.md\nb.md", "../secret", "file:///etc/passwd", "javascript:alert(1)", "foo/../bar"]) {
      expect(selectionAction(value)).toBeNull();
    }
  });

  it("trims over-selected whitespace, closing brackets and punctuation before reading a line suffix", () => {
    for (const text of ["  README.md ）  ", "README.md).", "README.md)】。", "（ README.md ）", "[README.md]", " 'README.md'）， "]) {
      expect(selectionAction(text)).toEqual({ type: "file", target: { path: "README.md" } });
    }
    for (const text of ["src/example.ts:2  ）。  ", "(src/example.ts:2:8)", "【src/example.ts#L2-L8】", "src/example.ts:2 ) 】 ，", "[src/example.ts] :2）"]) {
      expect(selectionAction(text)).toEqual({ type: "file", target: { path: "src/example.ts", lineNumber: 2 } });
    }
    const header = "+++ b/src/example.ts:2 ）";
    expect(terminalSelectionAction(buffer([header], 40), 4, header.slice(4))).toEqual({
      type: "file", target: { path: "src/example.ts", lineNumber: 2 },
    });
  });

  it("preserves spaces and balanced brackets in filenames and does not relax path restrictions", () => {
    for (const path of ["/tmp/方案 （终稿）.md", "src/v (old).md", "src/draft(2)", "src/说明（附录）", "src/docs[1]"]) {
      for (const text of [path, path + "）", "(" + path + ")", path + ") "]) {
        expect(selectionAction(text)).toEqual({ type: "file", target: { path } });
      }
    }
    const url = "https://example.org/docs/(draft)";
    expect(selectionAction(url)).toEqual({ type: "link", url });
    for (const text of [" （ ） ", "(../secret.md)", "src/..）", "（file:///tmp/test.md）", "src/a.md\nb.md）", "src/ ）"]) {
      expect(selectionAction(text)).toBeNull();
    }
  });

  it("rejoins the displayed rows of one selected path before trimming brackets and line numbers", () => {
    const path = "/private/tmp/godspen-editor-eval.GhfBpxDs/editor-review.html";
    for (const text of [
      "(/private/tmp/\n  godspen-editor-eval.GhfBpxDs/editor-review.html)",
      "/private/tmp/\ngodspen-editor-eval.GhfBpxDs/editor-review.html",
      "（/private/tmp/   \r\n  godspen-editor-eval.GhfBpxDs/\r\n    editor-review.html  ）。",
      "/private/tmp/godspen-editor-\n  eval.GhfBpxDs/editor-review.html",
      "/private/tmp/\n  godspen-editor-eval.GhfBpxDs/editor-\n  review.html",
    ]) {
      expect(selectionAction(text)).toEqual({ type: "file", target: { path } });
    }
    expect(selectionAction("'src/\n  设计 方案（终稿）.md#L4-L6'")).toEqual({
      type: "file", target: { path: "src/设计 方案（终稿）.md", lineNumber: 4 },
    });
    const rows = ["+++ b/src/", "  example.ts:2:8 ）"];
    for (const start of [3, 4, 5]) {
      expect(terminalSelectionAction(buffer(rows, 40), start, rows.join("\n").slice(start))).toEqual({
        type: "file", target: { path: "src/example.ts", lineNumber: 2 },
      });
    }
  });

  it("does not merge separate files, unrelated output, protocols or invalid path components", () => {
    for (const text of [
      "/tmp/first.md\n  second.md", "src/a.ts\n  src/b.ts", "/tmp/a\n/tmp/b", "message\n  src/example.ts",
      "/tmp/README\n  next.md", "src/output\n  This is a sentence.", "/tmp/\n  not a file", "src/\n  a.md  /tmp/b.md",
      "/tmp/\n\n  a.md", "src/\n  /etc/passwd", "https://example.org/\n  doc.md", "src/\n  https://example.org/",
      "src/\n  ../secret.md", "src/\n  a/../secret.md", "src/\n  a\u0000b.md", "src/\n  dir/",
    ]) expect(selectionAction(text)).toBeNull();
  });

  it("long-presses either side of a displayed path across indentation and xterm soft wrapping", () => {
    const rows = ["报告：(/private/tmp/", "  godspen-editor-eval.Gh", "fBpxDs/editor-review.htm", "l) next.md"];
    const term = buffer(rows, 24, [2, 3]);
    for (const [x, y] of [[8, 0], [6, 1], [9, 2], [0, 3]]) {
      expect(terminalPathRange(term, x, y)).toEqual({ start: 7, end: 73 });
    }
    expect(terminalPathRange(term, 22, 0)).toBeNull();
    expect(terminalPathRange(term, 1, 1)).toBeNull();
    expect(terminalPathRange(term, 5, 3)).toEqual({ start: 75, end: 82 });
    expect(terminalPathRange(buffer(["/tmp/first.md", "  second.md"], 24), 6, 1)).toEqual({ start: 26, end: 35 });
    expect(terminalPathRange(buffer(["/tmp/", "  not a file"], 24), 3, 1)).toBeNull();
  });

  it("keeps a wrapped filename with spaces selectable from both halves of a wide character", () => {
    const term = buffer(["src/", "  new 方案.md"], 24);
    for (const column of [2, 5, 6, 7, 12]) {
      expect(terminalPathRange(term, column, 1)).toEqual({ start: 0, end: 37 });
    }
  });

  it("opens a Session file when a drag includes a Git diff marker, slash or trailing spaces", () => {
    const path = "web/src/TmuxDashboard.tsx";
    const header = "diff --git a/" + path + " b/" + path + "   ";
    const term = buffer([header], 90);
    for (const prefix of ["", "/", "b/", " b/"]) {
      const text = prefix + path + " ";
      expect(terminalSelectionAction(term, header.lastIndexOf(text), text)).toEqual({ type: "file", target: { path } });
    }
    const cols = 40;
    const softWrap = buffer([header.slice(0, cols), header.slice(cols)], cols, [1]);
    expect(terminalSelectionAction(softWrap, cols, "/" + path)).toEqual({ type: "file", target: { path } });
    const patches = buffer(["--- a/" + path, "+++ b/" + path + ":82 "], 64);
    expect(terminalSelectionAction(patches, 4, "a/" + path)).toEqual({ type: "file", target: { path } });
    expect(terminalSelectionAction(patches, 64 + 5, "/" + path + ":82 ")).toEqual({
      type: "file", target: { path, lineNumber: 82 },
    });
  });

  it("keeps absolute paths and actual a/ or b/ directories untouched outside a diff", () => {
    for (const path of ["/web/src/file.ts", "/private/tmp/测试 文件.md", "/tmp/log.txt", "/etc/passwd", "a/src.ts", "b/src.ts"]) {
      expect(terminalSelectionAction(buffer(["see " + path], 60), 4, path + " ")).toEqual({ type: "file", target: { path } });
    }
    expect(terminalSelectionAction(buffer(["+++ b/../outside.txt"], 60), 4, "b/../outside.txt")).toBeNull();
    expect(terminalSelectionAction(buffer(["+++ /tmp/file.md"], 60), 4, "/tmp/file.md")).toEqual({
      type: "file", target: { path: "/tmp/file.md" },
    });
  });

  it("maps Chinese, space-separated names, adjacent words and soft wrapping to terminal cell coordinates", () => {
    const text = buffer(["报告：/tmp/新的 方案.md。  next.md"], 46);
    expect(terminalPathRange(text, 17, 0)).toEqual({ start: 6, end: 23 });
    expect(terminalPathRange(text, 10, 0)).toEqual({ start: 6, end: 23 });
    expect(terminalPathRange(text, 1, 0)).toBeNull();
    expect(terminalPathRange(buffer(["see '/tmp/a b.md' now"], 30), 11, 0)).toEqual({ start: 5, end: 16 });
    const lines = ["abc /private", "/tmp/long.md", "x.txt"];
    expect(terminalPathRange(buffer(lines, 12, [1]), 4, 1)).toEqual({ start: 4, end: 24 });
    expect(terminalPathRange(buffer(lines, 12, [1]), 6, 0)).toEqual({ start: 4, end: 24 });
    expect(terminalPathRange(buffer(lines, 12), 4, 1)).toEqual({ start: 12, end: 24 });
    expect(terminalPathRange(buffer(["https://example.com"], 32), 11, 0)).toEqual({ start: 0, end: 19 });
  });
});

describe("preview links", () => {
  it("resolves local references in the originating tree and preserves line anchors", () => {
    const session = "/work/project";
    const doc = session + "/docs/readme.md";
    expect(previewLink(doc, "../src/app.ts#L30", session)).toEqual({ path: session + "/src/app.ts", lineNumber: 30 });
    expect(previewLink(doc, "run.rb:30", session)).toEqual({ path: session + "/docs/run.rb", lineNumber: 30 });
    expect(previewLink(doc, "/assets/test.png", session)).toEqual({ path: session + "/assets/test.png" });
    expect(previewLink("/private/tmp/report/1.md", "fig%201.png", session)).toEqual({ path: "/private/tmp/report/fig 1.png" });
    expect(previewLink("/private/tmp/report/1.md", "/tmp/other.md", session)).toEqual({ path: "/private/tmp/other.md" });
    for (const url of ["../../outside.md", "%2e%2e/%2e%2e/outside", "//example.org", "data:text/plain,x", "%00", "https://example.org", "file:///tmp/file.md"]) {
      expect(previewLink(doc, url, session)).toBeNull();
    }
    expect(previewLink("/private/tmp/1.md", "../secret.txt", session)).toBeNull();
  });
});
