export type IosVoiceEvent = {
  id: string;
  kind: "started" | "partial" | "final";
  text?: string;
  branch?: string;
  message?: string;
};

export type IosVoiceStatus = {
  locale: string;
  system: string;
  device: string;
  speechPermission: string;
  microphonePermission: string;
  analyzer: string;
  legacyOnDevice: boolean;
  legacyAvailable: boolean;
  polish?: string;
  translation?: string;
};

export type IosVoiceSettings = { terms: string[]; replacements: { from: string; to: string }[] };
export type IosVoiceListener = { remove(): Promise<void> };

export const DEFAULT_VOICE_TERMS = ["Codex", "tmux", "GitHub", "TypeScript", "JavaScript", "API", "iOS"];

/** Report entries that the on-device recognizer would otherwise ignore. */
export function validateIosVoiceSettings(value: string): string | null {
  const lines = value.split(/\r?\n/);
  if (lines.slice(100).some((line) => line.trim())) return "最多支持 100 行，请删除多余内容。";
  for (let index = 0; index < Math.min(lines.length, 100); index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;
    const parts = line.split("=>");
    if (parts.length > 2 || !parts[0]?.trim() || (parts.length === 2 && !parts[1]?.trim())) return `第 ${index + 1} 行格式无效，请输入词语或「错词 => 正词」。`;
    if (parts.some((part) => part.trim().length > 80)) return `第 ${index + 1} 行的词语超过 80 字。`;
  }
  return null;
}

/** A line is either a recognition hint or an exact, local replacement: 错词 => 正词. */
export function parseIosVoiceSettings(value: string): IosVoiceSettings {
  const terms: string[] = [];
  const replacements: IosVoiceSettings["replacements"] = [];
  for (const line of value.split(/\r?\n/).slice(0, 100)) {
    const parts = line.split("=>");
    if (parts.length > 2) continue;
    const from = parts[0]?.trim() ?? "";
    const to = parts.length === 2 ? (parts[1]?.trim() ?? "") : "";
    if (!from || from.length > 80 || to.length > 80 || (parts.length === 2 && !to)) continue;
    if (parts.length === 2) replacements.push({ from, to });
    terms.push(to || from);
  }
  return { terms: [...new Set([...DEFAULT_VOICE_TERMS, ...terms])].slice(0, 100), replacements };
}

export function applyIosVoiceReplacements(text: string, settings: IosVoiceSettings): string {
  const rules = [...settings.replacements].sort((a, b) => b.from.length - a.from.length);
  // Scan once so replacement output cannot itself trigger another rule.
  let result = "";
  for (let i = 0; i < text.length;) {
    const rule = rules.find((item) => text.startsWith(item.from, i));
    if (rule) { result += rule.to; i += rule.from.length; }
    else { result += text[i]; i += 1; }
  }
  return result;
}

/** Join separately finalized recognizer segments without merging adjacent English words. */
export function appendVoiceSegment(base: string, segment: string): string {
  if (!base || !segment) return base + segment;
  const separator = /[A-Za-z0-9]$/.test(base) && /^[A-Za-z0-9]/.test(segment) ? " " : "";
  return base + separator + segment;
}

export type VoiceSegments = { completed: string; partial: string; pausedPrefix?: string; emptyRestarts: number };
export type VoiceSegmentAction = "preview" | "continue" | "review" | "interrupt";

/** A recognizer may finalize one segment before the user's held gesture ends. */
export function advanceVoiceSegment(state: VoiceSegments, event: { kind: "partial" | "final"; text?: string; message?: string }, released: boolean): VoiceSegments & { action: VoiceSegmentAction } {
  // Older native builds can emit a blank partial at a pause, then report only
  // the next phrase under the same ID. Revisions replace just that phrase.
  const incoming = event.text?.trim() ? event.text : "";
  const prefix = state.pausedPrefix && !incoming.startsWith(state.pausedPrefix) ? state.pausedPrefix : "";
  const partial = incoming ? appendVoiceSegment(prefix, incoming) : state.partial;
  if (event.kind === "partial") {
    const pausedPrefix = !incoming && event.text !== undefined ? partial : prefix;
    return { completed: state.completed, partial, pausedPrefix, emptyRestarts: state.emptyRestarts, action: "preview" };
  }
  const completed = appendVoiceSegment(state.completed, partial);
  const emptyRestarts = partial ? 0 : state.emptyRestarts + 1;
  const action = released ? "review" : event.message || emptyRestarts > 2 ? "interrupt" : "continue";
  return { completed, partial: "", emptyRestarts, action };
}

export type VoiceGestureTarget = "send" | "cancel" | "edit";
export type VoiceGestureRect = { left: number; right: number; top: number; bottom: number };

/** Resolve the final finger position against the visible cancel/edit targets. */
export function resolveVoiceGesture(x: number, y: number, startX: number, startY: number, cancel: VoiceGestureRect | null, edit: VoiceGestureRect | null): VoiceGestureTarget {
  const contains = (rect: VoiceGestureRect | null): boolean => Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
  // A target can appear under the original finger when the composer is higher on screen.
  if (Math.hypot(x - startX, y - startY) < 20) return "send";
  if (contains(edit)) return "edit";
  if (contains(cancel) || y < startY - 55) return "cancel";
  return "send";
}

export type VoiceComposerTarget = { scope: string | null; sessionId: string | null; createdAt: number | null; text: string; attachmentKey: string };

/** Only return focus to the same device, Session, draft and attachment set. */
export function voiceComposerTargetMatches(expected: VoiceComposerTarget, actual: VoiceComposerTarget): boolean {
  return Boolean(expected.scope && expected.sessionId && expected.createdAt !== null && expected.scope === actual.scope &&
    expected.sessionId === actual.sessionId && expected.createdAt === actual.createdAt && expected.text === actual.text && expected.attachmentKey === actual.attachmentKey);
}

export function voiceDraft(base: string, text: string): string {
  return base + (base && text && !base.endsWith("\n") ? "\n" : "") + text;
}

export function voiceDraftExceedsTerminalLimit(text: string): boolean {
  const normalized = text.trim().replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");
  return new TextEncoder().encode(normalized).length > 32 * 1024;
}

/** Only auto-send a complete result to the unchanged, available composer. */
export function shouldAutoSendVoice(options: {
  releaseTarget: VoiceGestureTarget;
  expected: VoiceComposerTarget;
  actual: VoiceComposerTarget;
  ready: boolean;
  recognitionMessage?: string;
}): boolean {
  return options.releaseTarget === "send" && options.ready && !options.recognitionMessage &&
    Boolean(options.expected.text.trim()) && !voiceDraftExceedsTerminalLimit(options.expected.text) &&
    voiceComposerTargetMatches(options.expected, options.actual);
}
