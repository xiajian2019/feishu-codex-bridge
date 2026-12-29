import { describe, expect, it } from "bun:test";
import type { CodexThread } from "../src/codex-app-server.js";
import { foregroundProcess, writableSessionPaths, type SessionPane } from "../src/tmux-pane-evidence.js";
import {
  displayTurns, matchForegroundThread, readSessionChat, readTerminalPreview, verifySessionBinding, type PaneReader, type SessionHistoryReader,
} from "../src/tmux-conversation.js";

const pane: SessionPane = { sessionId: "$1", createdAt: 54, paneId: "%7", panePid: 102, tty: "/dev/ttys001", command: "codex", cwd: "/work" };
const root: CodexThread = {
  id: "thread-ui", name: "主对话", path: "/private/home/sessions/opaque-1",
  source: "cli", sessionId: "shared-tree", parentThreadId: null, cwd: "/work", updatedAt: 70,
};
const other: CodexThread = { ...root, id: "other", name: "another", path: "/private/home/sessions/opaque-2", updatedAt: 80 };
const child: CodexThread = { ...other, id: "child", parentThreadId: root.id, source: { subAgent: { kind: "thread_spawn" } } };

function fixture() {
  const controller = new AbortController();
  let current = { ...pane };
  let authorized = true;
  let writer: Awaited<ReturnType<PaneReader["foregroundWriter"]>> = {
    pid: 204, startedAt: "start", homeId: "home2", paths: [root.path!],
  };
  let threads = [other, root];
  let pages: Record<string, { data: CodexThread[]; nextCursor: string | null }> = {};
  let after: () => void = () => {};
  let metadata: CodexThread | undefined;
  let closed = 0;
  const calls: string[] = [];
  const reader: PaneReader = {
    readSessionPane: async () => ({ ...current }),
    foregroundWriter: async () => writer,
    captureSessionPane: async id => {
      calls.push("capture:" + id);
      after();
      return Array.from({ length: 253 }, (_, i) => "line-" + i).join("\n") + "\n";
    },
  };
  const history: SessionHistoryReader = {
    listHomes: () => [
      { id: "home1", path: "/private/default", label: "默认", available: true },
      { id: "home2", path: "/private/home", label: "开发", available: true },
      { id: "gone", path: "/missing", label: "离线", available: false },
    ],
    openSessionReader: home => {
      calls.push("open:" + home);
      return {
        async listThreads(params) {
          expect(params?.useStateDbOnly).toBeTrue();
          calls.push("list:" + (params?.cwd ?? "auto"));
          const page = pages[params?.cursor ?? ""] ?? { data: threads, nextCursor: null };
          return { ...page, backwardsCursor: null };
        },
        async readThread(id, turns) {
          expect(turns).toBe(false);
          calls.push("metadata:" + id);
          return { thread: metadata ?? [...threads, ...Object.values(pages).flatMap(page => page.data)].find(item => item.id === id)! };
        },
        async listThreadTurns(id, params) {
          calls.push("turns:" + id);
          expect(params).toMatchObject({ itemsView: "summary", limit: 20, sortDirection: "desc" });
          after();
          return {
            data: [
              { id: "newer", items: [{ type: "agentMessage", text: "done" }] },
              { id: "older", items: [{ type: "userMessage", content: [{ type: "text", text: "问题" }] }] },
            ], nextCursor: "older-page", backwardsCursor: null,
          };
        },
        async close() { closed++; },
      };
    },
  };
  const request = { id: "$1", createdAt: 54, source: reader, signal: controller.signal, authorized: () => authorized };
  return {
    calls, request, chat: (params: Record<string, string> = {}) => readSessionChat(request, history, new URLSearchParams(params)),
    pane: (patch: Partial<SessionPane>) => { current = { ...current, ...patch }; },
    writer: (next: typeof writer) => { writer = next; },
    revoke: () => { authorized = false; }, after: (fn: () => void) => { after = fn; },
    metadata: (row: CodexThread) => { metadata = row; },
    list: (rows: CodexThread[]) => { threads = rows; },
    pages: (next: typeof pages) => { pages = next; }, history,
    closed: () => closed, controller,
  };
}

describe("active pane evidence", () => {
  it("accepts only a unique foreground Codex on this tty, belonging to the pane and user", () => {
    const stamp = "Mon Oct 12 17:54:51 2026";
    const rows = [
      "501 102 1 102 120 ttys001 Ss 1000 0.0 " + stamp + " zsh",
      "501 120 102 120 120 ttys001 S+ 2000 1.5 " + stamp + " codex   ",
      "501 121 102 121 120 ttys001 S 1000 0.0 " + stamp + " codex",
      "501 122 1 120 120 ttys001 S 1000 0.0 " + stamp + " codex",
      "501 123 102 120 120 ttys002 S 1000 0.0 " + stamp + " codex",
      "502 124 102 120 120 ttys001 S 1000 0.0 " + stamp + " codex",
    ].join("\n");
    expect(foregroundProcess(rows, pane, 501)).toEqual({ pid: 120, startedAt: stamp });
    expect(foregroundProcess(rows, { ...pane, command: "ssh" }, 501)).toBeNull();
    expect(foregroundProcess(rows + "\n501 125 102 120 120 ttys001 S 1000 0.0 " + stamp + " codex", pane, 501)).toBeNull();
    expect(foregroundProcess(rows, { ...pane, panePid: 999 }, 501)).toBeNull();
  });

  it("verifies the Codex child when tmux names the shell that leads its foreground group", () => {
    const wrapped = { ...pane, command: "bash" };
    const stamp = "Sat Dec 19 23:55:34 2026";
    const root = "501 102 1 102 150 ttys001 Ss 1000 0.0 " + stamp + " zsh";
    const shell = "501 150 102 150 150 ttys001 S+ 1000 0.0 " + stamp + " bash";
    const child = "501 152 150 150 150 ttys001 S+ 1000 0.0 " + stamp + " codex";
    const rows = [root, shell, child].join("\n");
    expect(foregroundProcess(rows, wrapped, 501)).toEqual({ pid: 152, startedAt: stamp });
    expect(foregroundProcess(rows, { ...wrapped, panePid: 150 }, 501)?.pid).toBe(152);
    for (const command of ["sh", "zsh", "node"]) {
      expect(foregroundProcess(rows.replace(" bash", " " + command), { ...wrapped, command }, 501)?.pid).toBe(152);
    }
    for (const bad of [
      [root, shell], [root, child], [root, shell, child, child.replace("152", "153")],
      [root, shell, child, child.replace("152 150", "153 152")],
      [root, shell, child.replace("152 150", "152 102")],
      [root, shell, child.replace("152 150 150", "152 150 152")],
      [root, shell, child.replace("ttys001", "ttys002")],
      [root, shell, child.replace("S+", "T")], [root, shell, child.replace("501", "502")],
      [root, shell.replace("501", "502"), child], [root, shell.replace("bash", "ssh"), child],
      [root, shell.replace("150 102", "150 152"), child],
      [root, shell, child.replace("152 150", "152 154"), child.replace("152", "154").replace("codex", "ssh")],
    ]) expect(foregroundProcess(bad.join("\n"), wrapped, 501)).toBeNull();
    expect(foregroundProcess(rows, { ...wrapped, command: "ssh" }, 501)).toBeNull();
  });

  it("does not equate a missing history writer with a disconnected CLI", async () => {
    const f = fixture();
    f.pane({ command: "bash" });
    f.writer(null);
    expect(await f.chat()).toMatchObject({ kind: "unmatched", reason: "未能自动匹配已保存的对话。" });
  });

  it("ignores read-only, non-regular and other processes' handles, deduplicating exact opaque paths", () => {
    const rows = ["p120", "\nf1", "au", "tREG", "n" + root.path, "\nf4", "aw", "tREG", "n" + root.path,
      "\nf5", "ar", "tREG", "n" + other.path, "\nf6", "au", "tREG", "n/private/home/not-a-session",
      "\nf7", "aw", "tDIR", "n/private/home/sessions/folder", "\np121", "\nf1", "au", "tREG", "n" + other.path];
    expect(writableSessionPaths(rows.join("\0"), 120)).toEqual([root.path!]);
  });

  it("never guesses based on shared sessionId, recent timestamps, directory or partial file names", () => {
    expect(matchForegroundThread(pane, [root.path!], [other, root])).toEqual(root);
    expect(matchForegroundThread(pane, [root.path!, other.path!], [other, root])).toBeNull();
    expect(matchForegroundThread(pane, [root.path!, child.path!], [child, root])).toEqual(root);
    expect(matchForegroundThread(pane, [root.path!, child.path!], [root, { ...child, parentThreadId: "unknown" }])).toBeNull();
    expect(matchForegroundThread(pane, [root.path!, "/unknown"], [root])).toBeNull();
    expect(matchForegroundThread(pane, [root.path!], [{ ...root, cwd: "/other" }])).toBeNull();
    expect(matchForegroundThread(pane, [root.path!], [{ ...root, source: "appServer" }])).toBeNull();
    expect(matchForegroundThread(pane, [root.path!], [{ ...root, path: "/elsewhere/opaque-1" }])).toBeNull();
    expect(matchForegroundThread(pane, [root.path!], [root, { ...other, path: root.path }])).toBeNull();
  });
});

describe("read-only conversation and terminal preview", () => {
  it("selects by the verified foreground Home and path, reads recent pages and exposes no raw metadata", async () => {
    const f = fixture();
    const result = await f.chat();
    expect(result).toMatchObject({ kind: "conversation", source: "foreground", homeId: "home2", thread: { id: root.id } });
    if (result.kind !== "conversation") throw new Error("not matched");
    expect(result.turns.map(turn => turn.id)).toEqual(["older", "newer"]);
    expect(result.turns[0]!.messages[0]).toEqual({ role: "user", text: "问题" });
    expect(JSON.stringify(result)).not.toMatch(/private|opaque|missing|shared-tree|ttys|startedAt/);
    expect(f.calls).toEqual(["open:home2", "list:/work", "metadata:thread-ui", "turns:thread-ui"]);
    expect(f.closed()).toBe(1);
    const query = { cursor: result.nextCursor!, context: result.contextId, forThread: root.id };
    await expect(f.chat({ ...query, forThread: "wrong" })).rejects.toMatchObject({ status: 409 });
    f.writer({ pid: 205, startedAt: "new", homeId: "home2", paths: [root.path!] });
    await expect(f.chat(query)).rejects.toMatchObject({ status: 409 });
  });

  it("does not read any thread on ambiguous evidence and keeps explicit history tied to the chosen Home and directory", async () => {
    const f = fixture();
    f.writer({ pid: 204, startedAt: "start", homeId: "home2", paths: [other.path!, root.path!] });
    expect(await f.chat()).toMatchObject({ kind: "unmatched" });
    expect(f.calls).toEqual(["open:home2", "list:auto"]);
    f.writer(null);
    expect(await f.chat()).toMatchObject({ kind: "unmatched" });
    f.list([root, other, child, { ...other, id: "unrelated", cwd: "/another" }]);
    const choices = await f.chat({ home: "home1" });
    if (choices.kind !== "choices") throw new Error("missing choices");
    expect(choices.choices.map(item => item.id)).toEqual(["thread-ui", "other"]);
    const selected = { home: "home1", context: choices.contextId, thread: root.id };
    await expect(f.chat({ home: "gone" })).rejects.toMatchObject({ status: 400 });
    await expect(f.chat({ home: "home1", thread: root.id })).rejects.toMatchObject({ status: 400 });
    await expect(f.chat({ ...selected, thread: "unrelated" })).rejects.toMatchObject({ status: 409 });
    await expect(f.chat({ ...selected, home: "home2" })).rejects.toMatchObject({ status: 409 });
    expect(f.calls.filter(call => call.includes("turns:"))).toEqual([]);
    expect(await f.chat(selected)).toMatchObject({ source: "selected", homeId: "home1", thread: { id: "thread-ui" } });
    f.pane({ paneId: "%new" });
    await expect(f.chat(selected)).rejects.toMatchObject({ status: 409 });
  });

  it("pages through manual history and validates a selected thread beyond the first page", async () => {
    const f = fixture();
    f.writer(null);
    f.pages({ "": { data: [root], nextCursor: "next-page" },
      "next-page": { data: [other], nextCursor: null } });
    const first = await f.chat({ home: "home1" });
    if (first.kind !== "choices") throw new Error("missing choices");
    expect(first.nextCursor).toBe("next-page");
    await expect(f.chat({ home: "home1", listCursor: "next-page" })).rejects.toMatchObject({ status: 400 });
    const next = await f.chat({ home: "home1", context: first.contextId, listCursor: first.nextCursor! });
    if (next.kind !== "choices") throw new Error("missing next page");
    expect(next.choices.map(item => item.id)).toEqual([other.id]);
    const selected = await f.chat({ home: "home1", context: next.contextId, thread: other.id });
    expect(selected).toMatchObject({ kind: "conversation", source: "selected", thread: { id: other.id } });
    expect(f.calls.slice(-3)).toEqual(["open:home1", "metadata:other", "turns:other"]);
    f.pane({ paneId: "%new" });
    await expect(f.chat({ home: "home1", context: first.contextId, listCursor: first.nextCursor! }))
      .rejects.toMatchObject({ status: 409 });
  });

  it("invalidates a verified binding when the writer or its session changes in the same pane", async () => {
    const f = fixture();
    const result = await f.chat();
    if (result.kind !== "conversation") throw new Error("not matched");
    await expect(verifySessionBinding(f.request, f.history, result.contextId)).resolves.toBeUndefined();
    f.writer({ pid: 204, startedAt: "start", homeId: "home2", paths: [other.path!] });
    await expect(verifySessionBinding(f.request, f.history, result.contextId)).rejects.toMatchObject({ status: 409 });
    f.writer(null);
    await expect(verifySessionBinding(f.request, f.history, result.contextId)).rejects.toMatchObject({ status: 409 });
    await expect(verifySessionBinding(f.request, f.history, "invalid")).rejects.toMatchObject({ status: 400 });
  });

  it("keeps partial and legacy answers while filtering commentary and tool data from compact history", () => {
    const input = [{ id: "turn", status: "completed", items: [
      { type: "userMessage", text: "问题" },
      { type: "agentMessage", phase: "commentary", text: "执行进度" },
      { type: "commandExecution", command: "secret --token value", aggregatedOutput: "private output" },
      { type: "agentMessage", phase: "partial_answer", text: "回答第一部分" },
      { type: "agentMessage", phase: "final_answer", text: "最终结论" },
    ] }];
    const compact = displayTurns(input);
    expect(compact[0]?.messages.map(item => item.text)).toEqual(["问题", "回答第一部分", "最终结论"]);
    expect(JSON.stringify(compact)).not.toMatch(/执行进度|secret|private output/);
    expect(displayTurns(input, true)[0]?.messages.map(item => item.text))
      .toEqual(["问题", "执行进度", "回答第一部分", "最终结论"]);
    expect(displayTurns([{ id: "legacy", items: [{ type: "agentMessage", text: "旧版答复" }] }])[0]?.messages[0]?.text).toBe("旧版答复");
    expect(displayTurns([{ id: "unfinished", items: [{ type: "agentMessage", phase: "commentary", text: "需要用户选择" }] }])[0]?.messages[0]?.text)
      .toBe("需要用户选择");
    expect(displayTurns([{ id: "failed", status: "failed", items: [] }])[0]?.status).toBe("failed");
  });

  it("refuses stale or mismatched metadata before requesting any message", async () => {
    for (const bad of [other, { ...root, path: "/wrong" }, { ...root, cwd: "/other" }, { ...root, source: "exec" }]) {
      const f = fixture();
      f.metadata(bad);
      await expect(f.chat()).rejects.toMatchObject({ status: 409 });
      expect(f.calls.some(call => call.startsWith("turns:"))).toBeFalse();
      expect(f.closed()).toBe(1);
    }
    const f = fixture();
    f.pane({ createdAt: 56 });
    await expect(f.chat()).rejects.toMatchObject({ status: 409 });
    expect(f.calls).toEqual([]);
  });

  it("discards results when the pane, process, open paths or authorization change mid-request", async () => {
    for (const change of ["session", "pane", "writer", "process", "gone", "auth", "abort"]) {
      const f = fixture();
      f.after(() => {
        if (change === "session") f.pane({ createdAt: 800 });
        if (change === "pane") f.pane({ paneId: "%12" });
        if (change === "process") f.writer({ pid: 204, startedAt: "reused", homeId: "home2", paths: [root.path!] });
        if (change === "writer") f.writer({ pid: 204, startedAt: "start", homeId: "home2", paths: [other.path!] });
        if (change === "gone") f.writer(null);
        if (change === "auth") f.revoke();
        if (change === "abort") f.controller.abort();
      });
      await expect(f.chat()).rejects.toMatchObject({ status: ["auth", "abort"].includes(change) ? 401 : 409 });
      expect(f.closed()).toBe(1);
    }
  });

  it("only exposes textual Q&A without commands, tool results, reasoning or attachment paths", () => {
    const turns = displayTurns([{ id: "turn", status: "completed", items: [
      { type: "userMessage", content: [{ type: "text", text: "看一下" }, { type: "localImage", path: "private" }] },
      { type: "developerMessage", text: "private" },
      { type: "commandExecution", command: "private" },
      { type: "reasoning", text: "private" },
      { type: "agentMessage", text: "**answer**", metadata: "private" },
      { type: "user_message", text: '再看一下\n<file name="note" path="private">' },
      { type: "assistant_message", text: "ok" },
    ] }, { id: "empty", items: [] }]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.messages.map(m => m.text)).toEqual(["看一下\n（含附件）", "**answer**", "再看一下\n（含附件）", "ok"]);
    expect(JSON.stringify(turns)).not.toContain("private");
  });

  it("captures only the selected pane without attaching or starting any history reader", async () => {
    const f = fixture();
    const response = await readTerminalPreview(f.request);
    expect(response.truncated).toBeTrue();
    expect(response.text.split("\n")).toHaveLength(240);
    expect(response.text.endsWith("line-252")).toBeTrue();
    expect(f.calls).toEqual(["capture:%7"]);
    f.after(() => f.pane({ paneId: "%9" }));
    await expect(readTerminalPreview(f.request)).rejects.toMatchObject({ status: 409 });
    f.revoke();
    await expect(readTerminalPreview(f.request)).rejects.toMatchObject({ status: 401 });
  });
});
