import { describe, expect, it } from "bun:test";
import {
  buildSessionList, parseProjects, parseSessions, parseSubmissions, sessionDestination, sessionKey,
  type Session,
} from "../web/src/session-manager/model.js";
import { defaultView, readView, saveView } from "../web/src/session-manager/view.js";
import { getLocalDraftScope, scopedStorageKey, setLocalDraftScope } from "../web/src/local-draft-scope.js";

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id, name: "会话", createdAt: 100, cwd: "/work/food", windows: 1, attachedClients: 0, openCount: 1,
    lastOpenedAt: null, workspaceBranch: null, codexHomeId: null, endedAt: null, suspendedAt: null, ...overrides,
  };
}

const projects = parseProjects([{ root: "/work/food", name: "食物" }, { root: "/work/food/api/", name: "服务" }]);
const older = "2026-01-12T03:10:00Z";
const newer = "2026-12-01T02:00:00Z";

describe("independent Session manager", () => {
  it("uses complete path segments and the deepest project, keeping unrelated worktrees separate", () => {
    const rows = [session("$1"), session("$2", { cwd: "/work/food/api/lib" }), session("$3", { cwd: "/work/foodex" }),
      session("$4", { cwd: "/worktrees/food", name: "食物" }), session("$5", { cwd: "/work/food/../other" })];
    const { groups } = buildSessionList(rows, projects, "available", "", "recent");
    expect(groups.map(g => [g.project?.name, g.sessions.map(s => s.id)])).toEqual([
      ["食物", ["$1"]], ["服务", ["$2"]], [undefined, ["$3", "$4", "$5"]],
    ]);
    const ambiguous = parseProjects([...projects, { name: "other", root: "/work/food/" }]);
    expect(buildSessionList([rows[0]!], ambiguous, "available", "", "recent").groups[0]?.project).toBeNull();
  });

  it("finds partial names, directories, project names and known branches without changing the source order", () => {
    const rows = [session("$2"), session("$1", { name: "Modal", workspaceBranch: "Fix/Sheet" })];
    const result = buildSessionList(rows, projects, "available", "  食物 MOd /FOOD sheet  ", "recent");
    expect(result.groups[0]!.sessions.map(s => s.id)).toEqual(["$1"]);
    expect(buildSessionList(rows, projects, "available", "unknown", "recent").groups).toHaveLength(0);
    expect(rows.map(s => s.id)).toEqual(["$2", "$1"]);
  });

  it("sorts groups and rows by recent or frequent opens, with unknown timestamps last", () => {
    const rows = [session("$1", { openCount: 8, lastOpenedAt: older }),
      session("$2", { openCount: 2, lastOpenedAt: newer }), session("$3", { createdAt: 300 }),
      session("$4", { cwd: "/work/food/api", openCount: 9, lastOpenedAt: older })];
    const recent = buildSessionList(rows, projects, "available", "", "recent");
    expect(recent.groups.map(g => g.sessions.map(s => s.id))).toEqual([["$2", "$1", "$3"], ["$4"]]);
    const frequent = buildSessionList(rows, projects, "available", "", "frequent");
    expect(frequent.groups.map(g => g.sessions.map(s => s.id))).toEqual([["$4"], ["$1", "$2", "$3"]]);
  });

  it("keeps session incarnations distinct and only sends the live one through the verified handoff", () => {
    const active = session("$42", { createdAt: 180 });
    const ended = session("$42", { windows: 0, endedAt: older });
    const suspended = session("$43", { windows: 0, suspendedAt: newer, uncertain: true, source: "ssh-fallback" });
    const rows = parseSessions([ended, active, suspended]);
    const result = buildSessionList(rows, projects, "suspended", "", "recent");
    expect(result.counts).toEqual({ available: 1, attention: 0, suspended: 1, ended: 1 });
    expect(result.groups[0]?.sessions).toEqual([suspended]);
    expect(sessionDestination(active)).toEqual({
      to: "/tmux-dashboard?session=%2442", state: { personalSession: { id: "$42", createdAt: 180 } },
    });
    expect(sessionDestination(ended)).toBeNull();
    expect(sessionDestination(suspended)).toBeNull();
    const recent = parseSubmissions([
      { ...ended, submission: { status: "sent", text: "old", at: older } },
      { ...active, submission: { status: "unconfirmed", text: "new", at: newer } },
      { ...suspended, submission: null },
    ]);
    expect(recent.get(sessionKey(active))?.text).toBe("new");
    expect(recent.get(sessionKey(ended))?.text).toBe("old");
    expect(recent.has(sessionKey(suspended))).toBeFalse();
  });

  it("rejects invalid identities and ambiguous rows instead of linking to another session", () => {
    const a = session("$1");
    for (const rows of [[a, a], [{ ...a, id: "shell" }], [{ ...a, createdAt: null }], [{ ...a, windows: 0 }],
      [{ ...a, suspendedAt: false }], [null]]) {
      expect(() => parseSessions(rows)).toThrow();
    }
  });

  it("only restores this tab's view within its original Bridge and device scope", () => {
    const storage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    const previous = getLocalDraftScope();
    const values = new Map<string, string>();
    try {
      Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
        setItem: (k: string, v: string) => values.set(k, v), getItem: (k: string) => values.get(k) ?? null,
      } });
      setLocalDraftScope("a".repeat(43), "https://dev.example");
      const key = scopedStorageKey("session-manager-view")!;
      const view = { ...defaultView, query: "abc", selected: "$1:12", collapsed: ["/work"], scrollTop: 213 };
      saveView(key, view);
      expect(readView(key)).toEqual(view);
      setLocalDraftScope("a".repeat(43), "https://other.example");
      expect(readView(scopedStorageKey("session-manager-view"))).toEqual(defaultView);
      expect(readView(key)).toEqual(defaultView);
      saveView(key, defaultView);
      setLocalDraftScope("a".repeat(43), "https://dev.example");
      expect(readView(key)).toEqual(view);
      values.set(key, JSON.stringify({ ...view, status: "arbitrary", scrollTop: -1 }));
      expect(readView(key)).toEqual(defaultView);
      values.set(key, "invalid");
      expect(readView(key)).toEqual(defaultView);
      expect(readView(null)).toEqual(defaultView);
    } finally {
      setLocalDraftScope(previous);
      if (storage) Object.defineProperty(globalThis, "sessionStorage", storage);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
    }
  });
});
