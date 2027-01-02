import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import type { ShortcutDefinition, ShortcutStore } from "./tmux-shortcuts.js";
import { useMobileBack } from "./use-mobile-back.js";
import { createComposerImeGuard } from "./composer-ime.js";

// The first few built-ins still have one-word English hints in the palette.
// Keep custom descriptions and use the same text for display and filtering.
const hints: Record<string, string> = {
  fresh: "新建会话", context: "压缩上下文", switch: "切换模型", access: "设置权限",
  design: "计划模式", continue: "恢复会话", changes: "查看改动", usage: "查看状态与用量",
  "退出 Codex 别名": "退出 Codex",
};

function description(item: ShortcutDefinition) {
  return item.builtIn && Object.hasOwn(hints, item.detail) ? hints[item.detail] : item.detail;
}

export function composerSlashCommands(store: ShortcutStore, text: string) {
  if (!/^\/[\p{L}\p{N}_-]*$/u.test(text)
    || !store.groups.some(group => group.id === "codex" && group.enabled && group.surface === "palette")) return [];
  const query = text.slice(1).toLowerCase();
  const matches = [];
  for (const item of store.shortcuts) {
    // The Codex group also contains shell commands and can contain key sequences.
    if (!item.enabled || item.groupId !== "codex" || item.kind !== "send"
      || !/^\/[a-z0-9][a-z0-9_-]*$/i.test(item.value)) continue;
    const name = item.value.slice(1).toLowerCase();
    const rank = name === query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2
      : [item.title, description(item)].some(value => value.toLowerCase().includes(query)) ? 3 : -1;
    if (rank < 0) continue;
    const priority = name === "new" ? 0 : name === "exit" ? 1 : 2;
    matches.push({ item, rank, priority });
  }
  return matches.sort((a, b) => a.rank - b.rank || a.priority - b.priority || a.item.sortOrder - b.item.sortOrder)
    .map(match => match.item);
}

type Options = {
  input: RefObject<HTMLTextAreaElement | null>;
  enabled: boolean;
  store: ShortcutStore;
  send: (item: ShortcutDefinition) => Promise<{ ok: boolean }>;
  clearQuery: (text: string) => void;
  insertSlash: () => void;
  compact: boolean;
};

/** Typed commands filter in the draft; the shortcut opens a separate picker. */
export function useComposerCommands({ input, enabled, store, send, clearQuery, insertSlash, compact }: Options) {
  const [text, setText] = useState<string | null>(null);
  const [shortcutOpen, setShortcutOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [index, setIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const ime = useRef(createComposerImeGuard()).current;
  const listId = useId();
  const filter = shortcutOpen ? "/" + search.trim().replace(/^\//, "") : text;
  const choices = useMemo(() => enabled && filter ? composerSlashCommands(store, filter) : [], [enabled, store, filter]);
  const active = Math.min(index, choices.length - 1);
  const open = shortcutOpen || active >= 0;
  const close = () => { setText(null); setShortcutOpen(false); setSearch(""); };
  useMobileBack(open, close, 65, { restoreFocus: false });
  useEffect(() => { if (!enabled) close(); }, [enabled]);
  useEffect(() => {
    if (!shortcutOpen) return;
    const frame = window.requestAnimationFrame(() => { if (!compact) searchRef.current?.focus({ preventScroll: true }); });
    const outside = (event: Event) => {
      if (!pickerRef.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [shortcutOpen, compact]);
  useLayoutEffect(() => {
    if (open && active >= 0) document.getElementById(listId + "-" + active)?.scrollIntoView({ block: "nearest" });
  }, [listId, open, active, text, search]);

  function onInput(event: FormEvent<HTMLTextAreaElement>) {
    if (!enabled) return;
    const native = event.nativeEvent as InputEvent;
    const { value, selectionStart } = event.currentTarget;
    // Only a typed leading slash opens the menu, never paste, undo or draft restoration.
    if (text === null && (native.inputType !== "insertText" || native.isComposing || native.data !== "/" || value !== "/")) return;
    setText(selectionStart === value.length && /^\/[^\s/]*$/u.test(value) ? value : null);
    setIndex(0);
  }

  async function select(item: ShortcutDefinition) {
    if (!enabled || pending.current || (!shortcutOpen && (!text || input.current?.value !== text))) return;
    pending.current = true;
    setSending(true);
    close();
    try {
      const result = await send(item);
      // Only a typed query belongs to this send. The shortcut never owns the draft.
      if (result.ok && !shortcutOpen && text && input.current?.value === text) clearQuery(text);
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && choices.length) {
      event.preventDefault();
      setIndex((active + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat && choices[active]) void select(choices[active]);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) { handleKeyDown(event); }

  // Retain textarea focus on mousedown. Cancelling pointerdown suppresses the
  // subsequent click on touch WebKit.
  const picker = open && <div ref={pickerRef} className={"dashboard-skill-suggestions dashboard-command-picker" + (shortcutOpen ? " is-shortcut-picker" : "")} role="dialog" aria-label="选择 Codex 命令"
    onMouseDown={event => { if (!shortcutOpen) event.preventDefault(); }}>
    <div className="dashboard-command-heading">
      <strong>Codex 命令</strong>
      <span>{sending ? "发送中…" : "选择即发送"}</span>
      {shortcutOpen ? <button className="dashboard-command-insert" type="button" onClick={() => { close(); insertSlash(); }}>插入 /</button> : null}
      <button type="button" aria-label="关闭命令列表" tabIndex={-1} onClick={close}>×</button>
    </div>
    {shortcutOpen ? <input ref={searchRef} className="dashboard-skill-picker-search" type="search" aria-label="筛选 Codex 命令"
      aria-autocomplete="list" aria-controls={listId} aria-activedescendant={choices[active] ? listId + "-" + active : undefined}
      placeholder="搜索命令" value={search} onChange={event => { setSearch(event.currentTarget.value); setIndex(0); }}
      onCompositionStart={() => ime.start()} onCompositionEnd={event => ime.end(event.timeStamp)}
      onKeyDown={event => { if (!ime.isImeEnter(event.nativeEvent)) handleKeyDown(event); }} /> : null}
    <div id={listId} className="dashboard-skill-suggestions-list" role="listbox" aria-label="Codex 命令列表" aria-busy={sending}>
      {!choices.length ? <div className="dashboard-skill-picker-message" role="status">没有匹配的命令</div> : choices.map((item, i) => <button key={item.id} id={listId + "-" + i} type="button" role="option"
        aria-selected={i === active} tabIndex={-1} disabled={sending}
        className={"dashboard-skill-suggestion" + (i === active ? " is-active" : "") + (item.dangerous ? " is-danger" : "")}
        onPointerMove={event => { if (event.pointerType === "mouse") setIndex(i); }} onClick={() => void select(item)}>
        <code>{item.value}</code>
        <span className="dashboard-skill-suggestion-description">{description(item)}</span>
      </button>)}
    </div>
  </div>;
  return {
    button, picker, sending, shortcutOpen, onInput, onKeyDown, close,
    toggleShortcut: () => { if (enabled) { setText(null); setSearch(""); setIndex(0); setShortcutOpen(value => !value); } },
    aria: open && !shortcutOpen ? { "aria-autocomplete": "list" as const, "aria-controls": listId, "aria-activedescendant": listId + "-" + active } : {},
  };
}
