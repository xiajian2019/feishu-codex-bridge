import { describe, expect, it } from "bun:test";
import { DEFAULT_SHORTCUT_GROUPS, DEFAULT_SHORTCUTS } from "../src/tmux-shortcut-defaults.js";
import { composerSlashCommands } from "../web/src/ComposerCommandPicker.js";
import type { ShortcutDefinition, ShortcutStore } from "../web/src/tmux-shortcuts.js";

const store: ShortcutStore = {
  groups: DEFAULT_SHORTCUT_GROUPS.map(group => ({ ...group, enabled: true, builtIn: true })),
  shortcuts: DEFAULT_SHORTCUTS.map((item, sortOrder) => ({
    enabled: true, builtIn: true, dangerous: false, sortOrder, actionKey: null,
    operationCount: 0, displayMode: "both", ...item,
  })),
};
const values = (text: string, source = store) => composerSlashCommands(source, text).map(item => item.value);

describe("tmux Composer slash commands", () => {
  it("shows new and exit first without changing the existing palette order or losing danger flags", () => {
    const original = store.shortcuts.map(item => item.id);
    const matches = composerSlashCommands(store, "/");
    expect(matches.slice(0, 3).map(item => item.value)).toEqual(["/new", "/exit", "/compact"]);
    expect(matches[1]).toMatchObject({ id: "codex-exit", dangerous: true });
    expect(matches.length).toBeGreaterThan(30);
    expect(matches.every(item => item.groupId === "codex" && item.kind === "send" && item.value.startsWith("/"))).toBe(true);
    expect(store.shortcuts.map(item => item.id)).toEqual(original);
  });

  it("filters by command, title and description, preferring exact matches and prefixes", () => {
    expect(values("/eX")[0]).toBe("/exit");
    expect(values("/new")[0]).toBe("/new");
    expect(values("/新建")[0]).toBe("/new");
    expect(values("/退出")[0]).toBe("/exit");
    expect(values("/status")[0]).toBe("/status");
    expect(values("/tui")[0]).toBe("/tui");
    expect(values("/key")).toContain("/keymap");
    expect(values("/missing-command")).toEqual([]);
  });

  it("respects disabled and custom records and excludes non-command actions", () => {
    const custom = (overrides: Partial<ShortcutDefinition>) => ({
      ...store.shortcuts.find(item => item.id === "codex-new")!, builtIn: false, ...overrides,
    });
    const source: ShortcutStore = {
      groups: store.groups,
      shortcuts: [
        custom({ enabled: false }), custom({ kind: "insert" }), custom({ kind: "terminal" }),
        custom({ kind: "sequence" }), custom({ groupId: "favorites" }),
        ...["proxyctl", "/tmp/work", "/new\n/exit", "/new extra", "/new;pwd", "//", "/"].map(value => custom({ value })),
        custom({ id: "custom", value: "/try-me", title: "自定义", detail: "快捷操作", sortOrder: 8 }),
        custom({ id: "second", value: "/another", sortOrder: 1 }),
      ],
    };
    expect(values("/", source)).toEqual(["/another", "/try-me"]);
    expect(values("/自定义", source)).toEqual(["/try-me"]);
    expect(values("/快捷", source)).toEqual(["/try-me"]);
    expect(values("/", { ...source, groups: [] })).toEqual([]);
    expect(values("/", { ...source, groups: source.groups.map(group => ({ ...group, enabled: false })) })).toEqual([]);
  });

  it("does not treat drafts, URLs, paths, arguments or skill tokens as commands", () => {
    for (const text of ["", "new", "https://example.org/new", "问一下 /new", "/tmp/file", "/new /exit", "/cd ..", "$review", "/new\n", "//"]) {
      expect(values(text)).toEqual([]);
    }
  });
});
