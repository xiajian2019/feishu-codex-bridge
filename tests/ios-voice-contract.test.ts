import { describe, expect, it } from "bun:test";
import { advanceVoiceSegment, appendVoiceSegment, resolveVoiceGesture, shouldAutoSendVoice, applyIosVoiceReplacements, parseIosVoiceSettings, validateIosVoiceSettings, voiceDraft, voiceDraftExceedsTerminalLimit, voiceComposerTargetMatches } from "../web/src/ios-voice-contract.js";

describe("iOS voice drafts", () => {
  it("preserves the existing draft and all recognized text, including more than 8,000 characters", () => {
    const spoken = "语".repeat(9_000);
    expect(voiceDraft("已有内容", spoken)).toBe("已有内容\n" + spoken);
    expect(voiceDraft("已有内容\n", spoken)).toBe("已有内容\n" + spoken);
    expect(voiceDraft("原稿", "")).toBe("原稿");
    expect(voiceDraftExceedsTerminalLimit(voiceDraft("已有内容", spoken))).toBe(false);
    expect(voiceDraftExceedsTerminalLimit("语".repeat(11_000))).toBe(true);
    expect(voiceDraftExceedsTerminalLimit("a".repeat(32 * 1024))).toBe(false);
    expect(voiceDraftExceedsTerminalLimit("a".repeat(32 * 1024) + "\r\n")).toBe(false);
    expect(voiceDraftExceedsTerminalLimit("a".repeat(32 * 1024 + 1))).toBe(true);
  });

  it("keeps every finalized segment in order while retaining English word boundaries", () => {
    expect(appendVoiceSegment("我们来", "继续说话")).toBe("我们来继续说话");
    expect(appendVoiceSegment("open", "Codex")).toBe("open Codex");
    expect(appendVoiceSegment("使用 Codex", "继续")).toBe("使用 Codex继续");
    expect(appendVoiceSegment("原有转写", "")).toBe("原有转写");
  });

  it("continues after an early final and only reviews the combined result after release", () => {
    const initial = { completed: "", partial: "", emptyRestarts: 0 };
    const first = advanceVoiceSegment(initial, { kind: "partial", text: "第一" }, false);
    expect(first.action).toBe("preview");
    const earlyFinal = advanceVoiceSegment(first, { kind: "final", text: "第一段" }, false);
    expect(earlyFinal).toEqual({ completed: "第一段", partial: "", emptyRestarts: 0, action: "continue" });
    const second = advanceVoiceSegment(earlyFinal, { kind: "partial", text: "后面" }, false);
    expect(appendVoiceSegment(second.completed, second.partial)).toBe("第一段后面");
    const released = advanceVoiceSegment(second, { kind: "final", text: "后面的内容" }, true);
    expect(released).toEqual({ completed: "第一段后面的内容", partial: "", emptyRestarts: 0, action: "review" });
  });

  it("does not clear the last words on silent partials or an empty final after release", () => {
    const state = { completed: "第一句，", partial: "第二句", emptyRestarts: 0 };
    for (const text of ["", "  \n", undefined]) {
      const paused = advanceVoiceSegment(state, { kind: "partial", text }, false);
      expect(appendVoiceSegment(paused.completed, paused.partial)).toBe("第一句，第二句");
      const released = advanceVoiceSegment(paused, { kind: "final", text }, true);
      expect(released.completed).toBe("第一句，第二句");
      expect(released.action).toBe("review");
    }
  });

  it("keeps the snapshot before a silent partial when the same request resumes with only the next phrase", () => {
    const initial = { completed: "已有分段，", partial: "先排查输入问题，", emptyRestarts: 0 };
    const gap = advanceVoiceSegment(initial, { kind: "partial", text: "" }, false);
    const second = advanceVoiceSegment(gap, { kind: "partial", text: "再补侧" }, false);
    expect(appendVoiceSegment(second.completed, second.partial)).toBe("已有分段，先排查输入问题，再补侧");
    const revised = advanceVoiceSegment(second, { kind: "partial", text: "再补测试" }, false);
    const nextGap = advanceVoiceSegment(revised, { kind: "partial", text: " " }, false);
    const last = advanceVoiceSegment(nextGap, { kind: "partial", text: "然后验证" }, false);
    const final = advanceVoiceSegment(last, { kind: "final", text: "" }, true);
    expect(final.completed).toBe("已有分段，先排查输入问题，再补测试然后验证");
    expect(final.action).toBe("review");
  });

  it("does not duplicate a cumulative transcript that resumes after a silent partial", () => {
    const state = { completed: "", partial: "第一句", emptyRestarts: 0 };
    const gap = advanceVoiceSegment(state, { kind: "partial", text: "" }, false);
    const continued = advanceVoiceSegment(gap, { kind: "partial", text: "第一句第二" }, false);
    const final = advanceVoiceSegment(continued, { kind: "final", text: "第一句第二句" }, true);
    expect(final.completed).toBe("第一句第二句");
    const tail = advanceVoiceSegment(gap, { kind: "partial", text: "第二" }, false);
    const cumulative = advanceVoiceSegment(tail, { kind: "final", text: "第一句第二句" }, true);
    expect(cumulative.completed).toBe("第一句第二句");
  });

  it("keeps the preceding request once across an early empty final and later corrections", () => {
    const first = { completed: "", partial: "先检查，", emptyRestarts: 0 };
    const next = advanceVoiceSegment(first, { kind: "final", text: "" }, false);
    expect(next.action).toBe("continue");
    expect(next.completed).toBe("先检查，");
    const after = advanceVoiceSegment(next, { kind: "partial", text: "再侧" }, false);
    const revised = advanceVoiceSegment(after, { kind: "partial", text: "再测" }, false);
    expect(appendVoiceSegment(revised.completed, revised.partial)).toBe("先检查，再测");
    const interrupted = advanceVoiceSegment(revised, { kind: "final", text: "", message: "中断" }, false);
    expect(interrupted).toEqual({ completed: "先检查，再测", partial: "", emptyRestarts: 0, action: "interrupt" });
  });

  it("preserves the last partial on interruption and bounds empty automatic restarts", () => {
    const state = { completed: "已经说的", partial: "最后一句", emptyRestarts: 0 };
    expect(advanceVoiceSegment(state, { kind: "final", message: "系统中断" }, false)).toEqual({
      completed: "已经说的最后一句", partial: "", emptyRestarts: 0, action: "interrupt",
    });
    const empty = { completed: "已经说的", partial: "", emptyRestarts: 2 };
    expect(advanceVoiceSegment(empty, { kind: "final" }, false).action).toBe("interrupt");
    expect(advanceVoiceSegment(empty, { kind: "final" }, true).action).toBe("review");
  });

  it("selects send, edit or cancel from the release gesture", () => {
    const cancel = { left: 0, right: 140, top: 600, bottom: 670 };
    const edit = { left: 220, right: 390, top: 600, bottom: 670 };
    expect(resolveVoiceGesture(300, 630, 180, 750, cancel, edit)).toBe("edit");
    expect(resolveVoiceGesture(70, 630, 180, 750, cancel, edit)).toBe("cancel");
    expect(resolveVoiceGesture(180, 650, 180, 750, cancel, edit)).toBe("cancel");
    expect(resolveVoiceGesture(180, 730, 180, 750, cancel, edit)).toBe("send");
    expect(resolveVoiceGesture(180, 750, 180, 750, null, null)).toBe("send");
    expect(resolveVoiceGesture(350, 650, 350, 650, cancel, edit)).toBe("send");
    expect(resolveVoiceGesture(352, 640, 350, 650, cancel, edit)).toBe("send");
  });

  it("only sends an uninterrupted result to the unchanged, ready composer", () => {
    const expected = { scope: "device-a", sessionId: "session-a", createdAt: 12, text: "已有草稿\n转写结果", attachmentKey: '["file-a"]' };
    const options = { releaseTarget: "send" as const, expected, actual: { ...expected }, ready: true };
    expect(shouldAutoSendVoice(options)).toBe(true);
    expect(shouldAutoSendVoice({ ...options, releaseTarget: "edit" })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, releaseTarget: "cancel" })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, recognitionMessage: "识别中断" })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, ready: false })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, actual: { ...expected, scope: "device-b" } })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, actual: { ...expected, sessionId: "session-b" } })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, actual: { ...expected, text: "已修改" } })).toBe(false);
    expect(shouldAutoSendVoice({ ...options, actual: { ...expected, attachmentKey: '["file-b"]' } })).toBe(false);
    const long = { ...expected, text: "语".repeat(11_000) };
    expect(shouldAutoSendVoice({ ...options, expected: long, actual: { ...long } })).toBe(false);
    const empty = { ...expected, text: "  " };
    expect(shouldAutoSendVoice({ ...options, expected: empty, actual: { ...empty } })).toBe(false);
  });

  it("does not refocus a different device, Session, draft or attachment set", () => {
    const target = { scope: "device-a", sessionId: "session-a", createdAt: 12, text: "转写结果", attachmentKey: '["file-a"]' };
    expect(voiceComposerTargetMatches(target, { ...target })).toBe(true);
    expect(voiceComposerTargetMatches(target, { ...target, scope: "device-b" })).toBe(false);
    expect(voiceComposerTargetMatches(target, { ...target, sessionId: "session-b" })).toBe(false);
    expect(voiceComposerTargetMatches(target, { ...target, createdAt: 13 })).toBe(false);
    expect(voiceComposerTargetMatches(target, { ...target, text: "修改后的草稿" })).toBe(false);
    expect(voiceComposerTargetMatches(target, { ...target, attachmentKey: '["file-b"]' })).toBe(false);
    expect(voiceComposerTargetMatches({ ...target, scope: null }, { ...target, scope: null })).toBe(false);
  });

  it("explains invalid or ignored vocabulary entries before saving", () => {
    expect(validateIosVoiceSettings("术语\n错词 => 正词")).toBeNull();
    expect(validateIosVoiceSettings("坏词 => ")).toContain("第 1 行");
    expect(validateIosVoiceSettings("长".repeat(81))).toContain("超过 80 字");
    expect(validateIosVoiceSettings(Array.from({ length: 101 }, (_, i) => `词${i}`).join("\n"))).toContain("100 行");
  });

  it("uses bounded terms and applies exact longest-first corrections without cascading", () => {
    const settings = parseIosVoiceSettings("口德克斯 => Codex\n口德 => 错误\nCodex => 不应连锁\n专用词\n无效 =>\n" + "长".repeat(81));
    expect(settings.terms).toContain("专用词");
    expect(settings.terms).toContain("Codex");
    expect(settings.terms).not.toContain("长".repeat(81));
    expect(applyIosVoiceReplacements("口德克斯 和 口德", settings)).toBe("Codex 和 错误");
    expect(parseIosVoiceSettings(Array.from({ length: 120 }, (_, i) => `词${i}`).join("\n")).terms.length).toBeLessThanOrEqual(100);
  });
});
