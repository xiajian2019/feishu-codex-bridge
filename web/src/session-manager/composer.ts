import type { ShortcutDefinition } from "../tmux-shortcuts.js";

// Only local editing and reading actions belong here. A configured terminal
// sequence or command must never become a chat submission.
const actions = ["attachment", "phone-transfer", "skill-picker", "session-files", "scroll-top", "scroll-bottom"] as const;
export type ComposerTool = typeof actions[number];

export function sessionComposerTools(shortcuts: readonly ShortcutDefinition[], compact: boolean) {
  const inline: ComposerTool[] = [];
  const more: ComposerTool[] = [];
  for (const shortcut of shortcuts) {
    const key = actions.find(item => item === shortcut.actionKey);
    if (!key || !shortcut.enabled || shortcut.kind !== "insert" || inline.includes(key) || more.includes(key)) continue;
    const scroll = key === "scroll-top" || key === "scroll-bottom";
    const menu = shortcut.displayMode === "expanded" || (compact && scroll);
    const group = menu ? more : inline;
    const jump = group.findIndex(action => action === "scroll-top" || action === "scroll-bottom");
    if (key === "session-files" && jump >= 0) group.splice(jump, 0, key);
    else group.push(key);
  }
  return { inline, more };
}

type Key = Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "repeat">;

export function isSessionSubmitKey(event: Key, touch: boolean) {
  return event.key === "Enter" && !event.shiftKey && !event.altKey && !event.repeat
    && (!touch || event.ctrlKey || event.metaKey);
}

// Mirror the existing live endpoint before uploading. The server also counts
// the attachment descriptions it generates, and checks the final prompt.
export function sessionMessageError(text: string, attachmentCount: number) {
  if (attachmentCount > 16) return "当前会话每条消息最多接收 16 个附件，请分批发送。";
  const normalized = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "").trim();
  if (normalized.length > 32 * 1024 || new TextEncoder().encode(normalized).length > 32 * 1024) {
    return "消息正文超过 32 KiB，请分段发送。";
  }
  return "";
}
