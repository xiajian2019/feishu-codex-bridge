import { describe, expect, it } from "bun:test";
import { toolbarItems, type ReaderControls, type SessionToolbarProps } from "../web/src/session-manager/SessionToolbar.js";

function fixture() {
  const calls: string[] = [];
  const props: SessionToolbarProps & { onTodos: () => void } = {
    session: {
      id: "$8", name: "测试", createdAt: 8, cwd: "/work", windows: 1, attachedClients: 1, openCount: 0,
      workspaceBranch: null, lastOpenedAt: null, codexHomeId: null, endedAt: null, suspendedAt: null,
    },
    project: "项目", mode: "chat", stale: false,
    changeMode: mode => calls.push(mode), inspect: tab => calls.push(tab),
    onOpen: () => calls.push("open"), onTodos: () => calls.push("todos"), back: () => calls.push("back"),
    list: { refresh: () => calls.push("list"), busy: false, updated: "" },
  };
  const reader: ReaderControls = {
    status: "已连接", tone: "ready", context: "窗格 %8",
    refresh: { label: "刷新当前视图", icon: "refresh", run: () => calls.push("view") },
    details: { label: "详情", icon: "details", run: () => calls.push("detail") },
    more: [{ label: "查阅历史", icon: "archive", run: () => calls.push("archive") }],
  };
  return { props, reader, calls };
}

describe("Session detail toolbar", () => {
  it("offers each action once at every pane width, without changing its target", () => {
    const { props, reader, calls } = fixture();
    for (const width of [320, 359, 360, 390, 459, 460, 579, 580, 719, 720, 1440]) {
      const { inline, more } = toolbarItems({ ...props, reader }, width);
      const actions = [...inline, ...more];
      expect(new Set(actions.map(item => item.label)).size).toBe(9);
      expect(calls).toEqual([]);
      for (const item of actions) item.run();
      expect(calls.splice(0)).toEqual(["view", "open", "todos", "files", "git", "detail", "archive", "history", "list"]);
    }
  });

  it("prioritizes follow and return controls, and retains panel and refresh states", () => {
    const { props, reader, calls } = fixture();
    reader.primary = { label: "暂停", icon: "pause", run: () => calls.push("pause") };
    reader.details = undefined;
    props.tab = "git";
    props.list.busy = true;
    const { inline, more } = toolbarItems({ ...props, mode: "terminal", reader }, 390);
    expect(inline.map(item => item.label)).toEqual(["暂停"]);
    expect(more.find(a => a.label === "Git 变更")?.expanded).toBe(true);
    expect(more.find(a => a.label === "刷新会话列表")?.disabled).toBe(true);
    reader.primary = { label: "返回实时对话", icon: "message", run: () => calls.push("live") };
    toolbarItems({ ...props, reader }, 320).more[0]!.run();
    expect(calls).toEqual(["live"]);
  });

  it("does not offer active controls for an ended or stale session", () => {
    const { props } = fixture();
    for (const state of [{ ...props, stale: true }, { ...props, session: { ...props.session, endedAt: "2026-12-01" } }]) {
      const { active, inline, more } = toolbarItems(state, 520);
      expect(active).toBe(false);
      expect(inline).toEqual([]);
      expect(more.map(item => item.label)).toEqual(["刷新会话列表"]);
    }
  });
});
