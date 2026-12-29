import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionLiveFrame } from "../src/session-chat-types.js";
import { insertComposerSkill } from "../web/src/ComposerSkillPicker.js";
import { isSessionSubmitKey, sessionComposerTools, sessionMessageError } from "../web/src/session-manager/composer.js";
import { SessionComposer } from "../web/src/session-manager/SessionComposer.js";
import { DEFAULT_COMPOSER_SHORTCUTS, type ShortcutDefinition } from "../web/src/tmux-shortcuts.js";

const shortcuts = [...DEFAULT_COMPOSER_SHORTCUTS].sort((a, b) => a.sortOrder - b.sortOrder);
const enter = { key: "Enter", altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, repeat: false };

function editor(state: SessionLiveFrame["state"], prompt?: string, disabled = false) {
  const unused = () => { throw new Error("Rendering must not perform a session action"); };
  return renderToStaticMarkup(<SessionComposer session={{
    id: "$2", createdAt: 5, name: "example", cwd: "/demo", windows: 1, attachedClients: 0,
    openCount: 0, lastOpenedAt: null, workspaceBranch: null, codexHomeId: null, endedAt: null, suspendedAt: null,
  }} frame={{ paneId: "%1", target: "target", revision: "one", controlId: "current", capturedAt: 123, state, prompt }}
    disabled={disabled} refresh={unused} sent={unused} onFiles={unused} onTop={unused} onBottom={unused} filesOpen={false} />);
}

describe("Session management composer", () => {
  it("uses the editing subset of the configured toolbar and moves scroll controls into the mobile menu", () => {
    expect(sessionComposerTools(shortcuts, false)).toEqual({
      inline: ["attachment", "phone-transfer", "session-files", "scroll-top", "scroll-bottom"],
      more: ["skill-picker"],
    });
    expect(sessionComposerTools(shortcuts, true)).toEqual({
      inline: ["attachment", "phone-transfer", "session-files"],
      more: ["scroll-top", "scroll-bottom", "skill-picker"],
    });
  });

  it("honors disabled and expanded tools without accepting terminal, send or sequence actions", () => {
    const tool = (actionKey: string, overrides: Partial<ShortcutDefinition> = {}): ShortcutDefinition =>
      ({ ...shortcuts[0]!, kind: "insert", enabled: true, displayMode: "both", actionKey, ...overrides });
    const config = [
      tool("attachment", { enabled: false }), tool("skill-picker", { displayMode: "closed" }),
      tool("phone-transfer", { displayMode: "expanded" }), tool("session-files"), tool("session-files"),
      tool("attachment", { kind: "send" }), tool("scroll-top", { kind: "sequence" }),
      tool("scroll-bottom", { kind: "terminal" }), tool("ctrl-panel"), tool("custom"),
    ];
    expect(sessionComposerTools(config, false)).toEqual({ inline: ["skill-picker", "session-files"], more: ["phone-transfer"] });
    expect(sessionComposerTools([], true)).toEqual({ inline: [], more: [] });
  });

  it("uses desktop Enter and touch Ctrl/Command+Enter without submitting newlines or repeated keys", () => {
    expect(isSessionSubmitKey(enter, false)).toBe(true);
    expect(isSessionSubmitKey(enter, true)).toBe(false);
    for (const touch of [true, false]) {
      expect(isSessionSubmitKey({ ...enter, metaKey: true }, touch)).toBe(true);
      expect(isSessionSubmitKey({ ...enter, ctrlKey: true }, touch)).toBe(true);
      for (const props of [{ key: "ArrowUp" }, { shiftKey: true }, { altKey: true }, { repeat: true }]) {
        expect(isSessionSubmitKey({ ...enter, ...props }, touch)).toBe(false);
      }
    }
  });

  it("inserts a skill over a selection or typed dollar without losing the suffix", () => {
    expect(insertComposerSkill("用 $ 查看", "review", { start: 2, end: 3 })).toEqual({ text: "用 $review 查看", cursor: 10 });
    expect(insertComposerSkill("改成旧内容并核对", "web", { start: 2, end: 5 })).toEqual({ text: "改成 $web 并核对", cursor: 8 });
    expect(insertComposerSkill("首行\n$", "check", { start: 3, end: 4 })).toEqual({ text: "首行\n$check ", cursor: 10 });
    expect(insertComposerSkill("再看 ", "dev", { start: 50, end: 50 })).toEqual({ text: "再看 $dev ", cursor: 8 });
  });

  it("checks live message bytes and attachment references before uploading", () => {
    expect(sessionMessageError("中".repeat(10922) + "ab", 16)).toBe("");
    expect(sessionMessageError("中".repeat(10923), 1)).toContain("32 KiB");
    expect(sessionMessageError("a".repeat(32768) + "\r\n", 0)).toBe("");
    expect(sessionMessageError("", 17)).toContain("16");
  });

  it("separates editing from stopping and verified prompt controls", () => {
    const ready = editor("ready");
    expect(ready).toContain('aria-label="给 Codex 发消息"');
    expect(ready).toContain('aria-label="全屏编辑"');
    expect(ready).toContain('aria-label="发送"');
    expect(ready).not.toMatch(/TUI|方向键|键盘面板|确认选项|延迟发送|停止/);
    const running = editor("running");
    expect(running).toContain("可以先写下要追问的内容");
    expect(running).toContain('aria-label="停止"');
    expect(running).not.toContain('aria-label="发送"');
    expect(editor("draft")).toContain("终端已有输入");
    expect(editor("unknown")).toContain("暂时无法确认");
    for (const state of ["approval", "question"] as const) {
      const prompt = editor(state, "选择当前选项", true);
      expect(prompt).not.toContain("textarea");
      expect(prompt).toContain("确认选项");
      expect(prompt.match(/disabled=""/g)).toHaveLength(4);
    }
  });
});
