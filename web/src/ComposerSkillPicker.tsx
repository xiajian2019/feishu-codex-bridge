import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { createComposerImeGuard } from "./composer-ime.js";
import { getLocalDraftScope } from "./local-draft-scope.js";
import { readCodexSkillCache, writeCodexSkillCache } from "./skill-cache.js";
import { useMobileBack } from "./use-mobile-back.js";

type Skill = { skillName: string; descriptionZh: string };
type Selection = { start: number; end: number; typed?: boolean };
type Editor = {
  input: RefObject<HTMLTextAreaElement | null>;
  sessionId: string | null;
  sessionCreatedAt: number | null;
  getText: () => string;
  setText: (text: string) => void;
  onOpen?: () => void;
};

function isSkillList(value: unknown): value is Skill[] {
  return Array.isArray(value) && value.every(skill => typeof skill?.skillName === "string"
    && typeof skill.descriptionZh === "string");
}

export function insertComposerSkill(text: string, skillName: string, range: Selection) {
  const start = Math.max(0, Math.min(text.length, range.start));
  const end = Math.max(start, Math.min(text.length, range.end));
  const prefix = text.slice(0, start);
  const after = text.slice(end);
  const before = prefix + (/\S$/u.test(prefix) ? " " : "") + "$" + skillName;
  const separator = /^\s/u.test(after) ? "" : " ";
  return { text: before + separator + after, cursor: before.length + (after.startsWith(" ") ? 1 : separator.length) };
}

function useSessionSkills(sessionId: string, createdAt: number | null) {
  const [skills, setSkills] = useState<Skill[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const scope = getLocalDraftScope();
    const key = "tmux-session:" + sessionId + ":" + (createdAt ?? "unknown");
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && scope === getLocalDraftScope();
    let timer: number | undefined;
    const saveNative = (items: Skill[]) => {
      if (import.meta.env.VITE_BRIDGE_MOBILE !== "true" || createdAt === null) return;
      void import("./composer-native-data.js")
        .then(module => { if (active()) return module.saveNativeComposerSessionSkills(scope, sessionId, createdAt, items); })
        .catch(() => {});
    };
    async function load(attempt: number) {
      try {
        const response = await fetch("/tmux-dashboard/api/sessions/" + encodeURIComponent(sessionId) + "/skills?all=1", {
          signal: controller.signal,
          headers: { Accept: "application/json", ...(createdAt === null ? {} : { "X-Bridge-Session-Created-At": String(createdAt) }) },
        });
        const data = await response.json() as { skills?: unknown; error?: string; refreshing?: boolean; fresh?: boolean };
        if (!active()) return;
        if (!response.ok || !isSkillList(data.skills)) throw new Error(data.error || "无法读取 Codex 技能。");
        setSkills(data.skills);
        if (data.fresh === true) {
          writeCodexSkillCache(key, data.skills, scope);
          saveNative(data.skills);
        }
        if (data.refreshing === true && attempt < 8) timer = window.setTimeout(() => void load(attempt + 1), 750);
      } catch (cause) {
        if (active()) setError(cause instanceof Error ? cause.message : "无法读取 Codex 技能。");
      }
    }
    const cached = readCodexSkillCache(key, isSkillList);
    if (cached) {
      setSkills(cached);
      saveNative(cached);
    } else void load(0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [sessionId, createdAt]);
  return { skills, error };
}

function SkillPicker({ sessionId, createdAt, button, select, close }: {
  sessionId: string;
  createdAt: number | null;
  button: RefObject<HTMLButtonElement | null>;
  select: (name: string) => void;
  close: (restoreFocus?: boolean) => void;
}) {
  const { skills, error } = useSessionSkills(sessionId, createdAt);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const picker = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const ime = useRef(createComposerImeGuard()).current;
  const listId = useId();
  const normalized = query.trim().toLowerCase();
  const choices = (normalized ? skills?.filter(skill => skill.skillName.toLowerCase().includes(normalized)
    || skill.descriptionZh.toLowerCase().includes(normalized)) : skills) ?? [];
  const active = Math.min(index, Math.max(choices.length - 1, 0));
  const closeRef = useRef(close);
  closeRef.current = close;
  useMobileBack(true, () => close(true), 65, { restoreFocus: false });
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (!window.matchMedia("(pointer: coarse)").matches) search.current?.focus({ preventScroll: true });
    });
    const outside = (event: Event) => {
      if (!picker.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) closeRef.current();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      closeRef.current(true);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [button]);

  return <div ref={picker} className="dashboard-skill-suggestions" role="dialog" aria-label="选择 Codex 技能"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
      // In Tmux the picker can be layered over the shortcut palette.
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }}>
    <input ref={search} className="dashboard-skill-picker-search" type="search" aria-label="筛选技能"
      aria-autocomplete="list" aria-controls={listId}
      aria-activedescendant={choices[active] ? listId + "-" + active : undefined}
      placeholder="搜索技能" value={query}
      onChange={event => { setQuery(event.currentTarget.value); setIndex(0); }}
      onCompositionStart={() => ime.start()} onCompositionEnd={event => ime.end(event.timeStamp)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || ime.isImeEnter(event.nativeEvent)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          if (!error && choices[active]) select(choices[active].skillName);
        } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && choices.length) {
          event.preventDefault();
          const next = (active + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
          setIndex(next);
          document.getElementById(listId + "-" + next)?.scrollIntoView({ block: "nearest" });
        }
      }} />
    <div id={listId} className="dashboard-skill-suggestions-list" role="listbox" aria-label="技能列表">
      {error ? <div className="dashboard-skill-picker-message is-error" role="status">{error}</div>
        : !skills || !choices.length ? <div className="dashboard-skill-picker-message" role="status">
          {skills ? "没有匹配的技能" : "正在读取技能…"}
        </div> : choices.map((skill, i) => <button type="button" key={skill.skillName} id={listId + "-" + i}
          className={"dashboard-skill-suggestion" + (i === active ? " is-active" : "")}
          role="option" aria-selected={i === active} onMouseDown={event => event.preventDefault()}
          onPointerMove={() => setIndex(i)} onClick={() => select(skill.skillName)}>
          <span className="dashboard-skill-suggestion-heading">
            <span className="dashboard-skill-suggestion-name">{skill.skillName}</span>
          </span>
          <span className="dashboard-skill-suggestion-description">{skill.descriptionZh}</span>
        </button>)}
    </div>
  </div>;
}

/** The picker edits the current draft. It never submits a message or sends terminal keys. */
export function useComposerSkills({ input, sessionId, sessionCreatedAt, getText, setText, onOpen }: Editor) {
  const button = useRef<HTMLButtonElement>(null);
  const saved = useRef<Selection | null>(null);
  const [range, setRange] = useState<Selection | null>(null);
  const rememberSelection = () => {
    const node = input.current;
    if (node) saved.current = { start: node.selectionStart, end: node.selectionEnd };
  };
  function focus(cursor: number) {
    window.requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(cursor, cursor);
    });
  }
  function close(restoreFocus = false) {
    setRange(null);
    if (restoreFocus) {
      if (range?.typed || !button.current) focus(range?.end ?? getText().length);
      else button.current.focus({ preventScroll: true });
    }
  }
  function open(typed = false) {
    if (!sessionId) return;
    if (range && !typed) { close(); return; }
    const text = getText();
    if (document.activeElement === input.current || !saved.current) rememberSelection();
    const selection = saved.current ?? { start: text.length, end: text.length };
    onOpen?.();
    input.current?.blur();
    if (typed) {
      const { start, end } = selection;
      setText(text.slice(0, start) + "$" + text.slice(end));
      setRange({ start, end: start + 1, typed: true });
    } else setRange(selection);
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!sessionId || event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "$" || (event.key === "4" && event.shiftKey)) {
      event.preventDefault();
      open(true);
    }
  }
  // Soft keyboards may insert text without a usable keydown. The dollar is
  // already in the field here. Leave paste, undo and IME conversion alone.
  function onInput(event: FormEvent<HTMLTextAreaElement>) {
    const native = event.nativeEvent as InputEvent;
    if (!sessionId || native.inputType !== "insertText" || native.isComposing || native.data !== "$") return;
    const { selectionStart: end, value } = event.currentTarget;
    if (!end || value[end - 1] !== "$") return;
    onOpen?.();
    event.currentTarget.blur();
    setRange({ start: end - 1, end, typed: true });
  }
  const picker = sessionId && range && <SkillPicker key={JSON.stringify([sessionId, sessionCreatedAt])}
    sessionId={sessionId} createdAt={sessionCreatedAt} button={button} close={close}
    select={name => {
      const text = getText();
      const selection = range.typed && text.slice(range.start, range.end) !== "$" ? { start: range.end, end: range.end } : range;
      const next = insertComposerSkill(text, name, selection);
      setText(next.text);
      saved.current = null;
      close();
      focus(next.cursor);
    }} />;
  return { button, rememberSelection, toggle: () => open(), close, onKeyDown, onInput, picker, isOpen: !!range };
}
