import { describe, expect, it, spyOn } from "bun:test";
import type { SessionChatTurn, SessionLiveFrame } from "../src/session-chat-types.js";
import { displayTurns } from "../src/tmux-conversation.js";
import { captureLivePane, sendSessionKey } from "../src/tmux-dashboard.js";
import { classifyLiveScreen, paneTurns, pastedPromptMatches } from "../src/tmux-live-session.js";
import { combineTurns, retainPaneTurns } from "../web/src/session-manager/live.js";

const line = "─".repeat(80);
function view(rows: string[], cursorY = 3, cursorX = 2) {
  return { lines: rows, cursorX, cursorY, height: rows.length, width: 80, createdAt: 18, panePid: 45, command: "codex", inMode: false };
}
const empty = "\x1b[1m\x1b[39m›\x1b[0m \x1b[2mAsk Codex to do anything";

describe("Codex in a live tmux pane", () => {
  it("uses the actual prompt position, not an old prompt or the bottom of a sparse viewport", () => {
    const rows = ["› previous", "• esc to interrupt", line, empty, line, "  gpt-5.4", "  ? for shortcuts", "", "", ""];
    const screen = view(rows);
    const state = classifyLiveScreen(screen);
    expect(state.state).toBe("ready");
    expect(state.transcript).toEqual(rows.slice(0, 2));
    expect(classifyLiveScreen({ ...screen, inMode: true }).state).toBe("unknown");
    expect(classifyLiveScreen({ ...screen, cursorY: 1 }).state).toBe("unknown");
    expect(classifyLiveScreen(view([...rows.slice(0, 6), "  \x1b[1mesc\x1b[0m to interrupt"])).state).toBe("running");
    expect(classifyLiveScreen(view(["just a shell", "$ "])).state).toBe("unknown");
    expect(classifyLiveScreen(view(["• Working (2s • esc to interrupt)", "", ...rows.slice(2)])).state).toBe("running");
  });

  it("recognizes a changing CLI progress description above an empty prompt", () => {
    for (const elapsed of ["6s", "3m 28s", "1h 5m 52s"]) {
      const progress = "• Checking active pane (" + elapsed + " • \x1b[0;1mesc\x1b[0;2m to interrupt)";
      const result = classifyLiveScreen(view(["› 问题", "", progress, "", line, empty, line, "  ? for shortcuts"], 5));
      expect(result.state).toBe("running");
      expect(paneTurns(result.transcript)[0]?.messages).toEqual([{ role: "user", text: "问题" }]);
    }
    expect(classifyLiveScreen(view(["• Press esc to interrupt", "", line, empty, line, "  ? for shortcuts"])).state).toBe("ready");
  });

  it("will not submit drafts, including a real draft that happens to match placeholder text", () => {
    for (const draft of ["Ask Codex to do anything", "未发送", "before \x1b[2mremaining"]) {
      const result = classifyLiveScreen(view(["", "", line, "› " + draft, line, "  ? for shortcuts"]));
      expect(result.state).toBe("draft");
    }
    const pasted = classifyLiveScreen(view(["", line, "› 多行", "  提问", line, "  gpt"], 3, 6));
    expect(pasted.state).toBe("draft");
    expect(pastedPromptMatches(pasted.draft, "多行\n提问")).toBe(true);
    expect(pastedPromptMatches(pasted.draft, "多行\n别的问题")).toBe(false);
    expect(pastedPromptMatches("a b", "ab")).toBe(false);
    expect(pastedPromptMatches("one\ntwo", "one two")).toBe(true);
    expect(pastedPromptMatches("[Pasted Content 1400 chars]", "测".repeat(1400))).toBe(true);
    expect(pastedPromptMatches("[Pasted Content 1400 chars]", "测".repeat(1350))).toBe(false);
  });

  it("recognizes only active selectable questions and approvals with the expected CLI footer", () => {
    const approval = ["› 测试", "• Running printf test", "", "  Would you like to run the following command?",
      "  $ printf test", "", "› 1. Yes, proceed (y)", "  2. No (esc)", "  Press enter to confirm or esc to cancel", ""];
    const question = ["› 选择", "  Question 1/1 (1 unanswered)", "  新页面应该使用哪种主题？",
      "  › 1. 亮色", "    2. 深色", "  tab to add notes | enter to submit answer | esc to interrupt", ""];
    expect(classifyLiveScreen(view(approval))).toMatchObject({ state: "approval", transcript: approval.slice(0, 3) });
    expect(classifyLiveScreen(view(question)).state).toBe("question");
    expect(classifyLiveScreen(view(approval.slice(0, -2))).state).toBe("unknown");
    expect(classifyLiveScreen(view(question.filter(row => !row.includes("›")))).state).toBe("unknown");
    expect(classifyLiveScreen(view([...approval, line, empty, line, "  ? for shortcuts"], approval.length + 1)).state).toBe("ready");
  });

  it("keeps message order, tool progress and interruptions without copying private tool data", () => {
    const rows = ["› old", "  >_ OpenAI Codex (v0.180)", "  Tip: hello", "› 提问", "  第二行", "",
      "  请读取我附上的文件，再结合上面的文字处理：", '  <file name="x" path="/tmp/private">', "",
      "• 我先检查一下", "• Ran bun test --token private", "  └ private", "• Edited change.ts", "  └ private",
      "• 完成", "", "  • 第一项", "  • 第二项", "  └ Tip: Use /agents", "  Worked for 8s • 10:59 PM", "",
      "› 继续", "• 正在做", "", "■ Conversation interrupted – use /feedback if something went wrong"];
    const turns = paneTurns(rows);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.messages).toEqual([{ role: "user", text: "提问\n第二行\n（含附件）" },
      { role: "assistant", text: "我先检查一下" }, { role: "assistant", text: "完成\n\n- 第一项\n- 第二项" }]);
    expect(turns[0]?.activities?.map(item => [item.before, item.label])).toEqual([[2, "执行命令"], [2, "变更文件"]]);
    expect(turns[0]?.activities?.[0]?.detail).toBe("bun test");
    expect(turns[1]?.status).toBe("interrupted");
    expect(JSON.stringify(turns)).not.toContain("private");
  });

  it("keeps wrapped CLI calls, image previews, Playwright results and transcript hints out of replies", () => {
    const rows = [
      "› 图片里为什么会出现 Ran、ViewImage 和 Called？", "",
      "• 我先看截图。", "", "• ViewImage", "  └ /tmp/screenshot.png", "• Viewed Image /tmp/other.png",
      "• Ran", "  └ bun test", "    +41 lines (⌃t to view transcript)",
      "• Called", "  └ playwright.browser_evaluate({\"function\":\"() =>",
      "      document.querySelector('.private')\"})", "    ### Result", "    {\"state\":\"private\"}",
      "    ### Ran Playwright code", "    await page.evaluate()", "    +7 lines (^t to view transcript)",
      "• Called  └ playwright.browser_click({\"target\":\"private\"})", "    ### Result",
      "    └ private", "• 已处理。", "  下面仍然可以看到完整的回答。", "",
      "› Called", "  Ran", "  ViewImage", "• 对，正文里提到 Called 仍然保留。",
    ];
    const turns = paneTurns(rows);
    expect(turns[0]?.messages).toEqual([
      { role: "user", text: "图片里为什么会出现 Ran、ViewImage 和 Called？" },
      { role: "assistant", text: "我先看截图。" },
      { role: "assistant", text: "已处理。\n下面仍然可以看到完整的回答。" },
    ]);
    expect(turns[0]?.activities?.map(a => a.label)).toEqual(["查看图片", "查看图片", "执行命令", "调用工具", "调用工具"]);
    expect(turns[1]?.messages.map(m => m.text)).toEqual(["Called\nRan\nViewImage", "对，正文里提到 Called 仍然保留。"]);
    expect(JSON.stringify(turns)).not.toMatch(/private|\.png|playwright|to view transcript/i);
  });

  it("ignores cropped tool output under a pinned prompt and resumes at the next answer", () => {
    for (const fragment of ["### Ran Playwright code", "### Result", "Called  └ playwright.browser_evaluate({", "… +7 lines (⌃t to view transcript)"]) {
      const rows = ["› 看结果", "", "  " + fragment, "    private", "", "• 回答还在。"];
      const turns = paneTurns(rows, ["› 看结果", "\x1b[49m"]);
      expect(turns[0]?.messages.map(m => m.text)).toEqual(["看结果", "回答还在。"]);
      expect(turns[0]?.partialAnswer).toBeFalsy();
    }
  });

  it("keeps the original summary intact and exposes only opted-in activity details in full history", () => {
    const input = [{ id: "t", items: [
      { type: "userMessage", text: "test" }, { type: "reasoning", text: "private" },
      { type: "commandExecution", command: "secret", aggregatedOutput: "private", exitCode: 2, status: "failed" },
      { type: "commandExecution", commandActions: [{ type: "read", path: "/private/README.md" }] },
      { type: "fileChange", changes: [{ path: "/private/source.ts", diff: "secret" }] },
      { type: "mcpToolCall", server: "private", tool: "search", arguments: { token: "secret" }, result: "private" },
      { type: "agentMessage", text: "done" },
    ] }];
    expect(displayTurns(input)[0]?.activities).toBeUndefined();
    const [turn] = displayTurns(input, true);
    expect(turn?.activities).toHaveLength(4);
    expect(turn?.activities?.map(row => row.detail)).toEqual(["退出码 2", "README.md", "source.ts", "search"]);
    expect(turn?.activities?.[0]?.state).toBe("failed");
    expect(JSON.stringify(turn)).not.toMatch(/private|secret/);
  });

  it("reconciles the persisted tail with a live answer without doubling the last prompt", () => {
    const item = (id: string, value: string, reply?: string): SessionChatTurn => ({ id, messages: [
      { role: "user", text: value }, ...(reply ? [{ role: "assistant" as const, text: reply }] : []),
    ] });
    const a = item("t1", "已完成", "**结论**");
    const b = { ...item("t2", "继续"), status: "interrupted" };
    const pending = item("p1", "继\n续", "正在处理");
    expect(combineTurns([a, b], [pending], true)).toEqual([a, { ...pending, id: b.id }]);
    expect(combineTurns([a], [item("p0", "已完成", "结论"), pending], true)).toEqual([a, pending]);
    expect(combineTurns([], [pending], true)).toEqual([pending]);
    expect(combineTurns([a], [], false)).toEqual([a]);
  });

  it("keeps repeated prompts separate without duplicating turns on each update", () => {
    function item(id: string, answer: string): SessionChatTurn {
      return { id, messages: [{ role: "user", text: "继续" }, { role: "assistant", text: answer }] };
    }
    const frame: SessionLiveFrame = { target: "p", paneId: "%5", controlId: "test", revision: "r",
      capturedAt: 1, state: "running", turns: [item("0", "第一轮"), item("1", "第二轮")] };
    let previous = frame;
    for (const answer of ["我", "我在", "我在验证"]) {
      const next = { ...frame, turns: [item("0", "第一轮"), item("1", answer)] };
      previous = { ...next, turns: retainPaneTurns(previous, next) };
      expect(previous.turns?.map(t => t.messages[1]?.text)).toEqual(["第一轮", answer]);
      expect(new Set(previous.turns?.map(t => t.id)).size).toBe(2);
      const merged = combineTurns([{ ...item("stored", "第一轮"), status: "completed" }], previous.turns!, true);
      expect(merged.map(t => t.messages[1]?.text)).toEqual(["第一轮", answer]);
    }
  });

  it("keeps the observed answer when a narrow alternate screen drops its start and pins the question", () => {
    const first = ["› 第一段", "", "  第二段", "", "• 回复开头", "", "  第二行内容"];
    const second = ["", "• 回复开头", "", "  第二行内容", "", "  第三行内容"];
    const pinned = ["› 第一段 第二段", "\x1b[39m\x1b[49m", "  第三行内容", "", "  最后一行"];
    function read(lines: string[], state: "ready" | "running", previous?: SessionLiveFrame) {
      const screen = view([...lines, line, empty, line, state === "running" ? "  esc to interrupt" : ""], lines.length + 1);
      const { transcript } = classifyLiveScreen(screen);
      const frame = { target: "a", state, paneId: "%3", revision: "r", controlId: "c", capturedAt: 1,
        turns: paneTurns(transcript, lines) };
      frame.turns = retainPaneTurns(previous, frame);
      return frame;
    }
    const live = read(second, "running", read(first, "running"));
    const complete = read(pinned, "ready", live);
    expect(complete.turns[0]?.messages).toEqual([
      { role: "user", text: "第一段\n\n第二段" },
      { role: "assistant", text: "回复开头\n\n第二行内容\n\n第三行内容\n\n最后一行" },
    ]);
    expect(complete.turns[0]?.partialAnswer).toBeFalsy();
    const changed = read(pinned, "ready", { ...live, target: "b" });
    expect(changed.turns[0]?.partialAnswer).toBeTrue();
    expect(changed.turns[0]?.messages[0]?.text).toBe("第一段 第二段");
    expect(JSON.stringify(changed.turns)).not.toContain("回复开头");
  });

  it("pins captures and key presses to a specific pane, rejecting switched screens or arbitrary key names", async () => {
    const commands: string[][] = [];
    const identity = "$2\t18\t%3\t45\t0\tcodex";
    let after = identity;
    const mock = spyOn(Bun, "spawn").mockImplementation(((args: string[]) => {
      commands.push(args);
      const output = identity + "\t2\t1\t3\t80\n" + [line, empty, line, after, ""].join("\n");
      return { stdout: { text: async () => output }, stderr: { text: async () => "" }, exited: Promise.resolve(0) };
    }) as never);
    try {
      const signal = new AbortController().signal;
      expect(await captureLivePane("$2", "%3", signal)).toMatchObject({ lines: [line, empty, line], createdAt: 18, inMode: false });
      expect(commands[0].join(" ")).toContain("capture-pane -p -e -t %3 -S -240");
      after = "$2\t18\t%4\t45\t0\tcodex";
      await expect(captureLivePane("$2", "%3", signal)).rejects.toThrow();
      await expect(sendSessionKey("%3", "C-c" as never)).rejects.toThrow();
      await expect(sendSessionKey("$2", "Escape")).rejects.toThrow();
      await sendSessionKey("%3", "Escape");
      expect(commands[2]).toEqual(["tmux", "send-keys", "-t", "%3", "Escape"]);
      expect(commands.flat()).not.toContain("attach-session");
      expect(commands).toHaveLength(3);
    } finally { mock.mockRestore(); }
  });
});
