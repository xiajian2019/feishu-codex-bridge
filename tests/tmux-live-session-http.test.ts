import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../src/db.js";
import { CodexHistoryService } from "../src/codex-history.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";
import type { SessionLiveFrame } from "../src/session-chat-types.js";
import type { LiveSessionSource } from "../src/tmux-live-session.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bridge-live-session-"));
  const db = new StateDatabase(":memory:");
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  const session = { id: "$3", createdAt: 27, name: "isolated", windows: 1, attachedClients: 0, cwd: root };
  const pane = { sessionId: session.id, createdAt: 27, paneId: "%8", panePid: 114, command: "codex", tty: "/dev/ttys007", cwd: root };
  const screen = { program: { pid: 105, startedAt: "start" } as { pid: number; startedAt: string } | null,
    running: false, approval: "", draft: "", reply: "answer", prompt: "test", writerPath: root + "/sessions/one" as string | null,
    beforePaste: async () => {}, beforeEnter: () => {}, afterRead: () => {} };
  const writes: string[] = [];
  const barrier = "─".repeat(80);
  const liveSession: LiveSessionSource = {
    readSessionPane: async () => ({ ...pane }),
    liveCodexProcess: async () => screen.program,
    captureLivePane: async (id, paneId) => {
      expect(id).toBe(session.id);
      expect(paneId).toBe(pane.paneId);
      const prompt = screen.draft ? "› " + screen.draft : "› \x1b[2mAsk Codex to do anything";
      const reply = ("• " + screen.reply).split("\n");
      const lines = ["› " + screen.prompt, ...reply, "",
        ...screen.approval ? ["  Would you like to run the following command?", "  $ " + screen.approval,
          "› 1. Yes", "  2. No", "  Press enter to confirm or esc to cancel"]
        : [barrier, prompt, barrier, "  gpt", screen.running ? "  ← for agents · esc to interrupt" : "  ? for shortcuts"]];
      screen.afterRead();
      return { createdAt: pane.createdAt, panePid: pane.panePid, command: pane.command, height: lines.length, width: 80,
        cursorX: screen.draft ? 5 : 2, cursorY: reply.length + 3, inMode: false, lines };
    },
    pasteTextToPane: async (id, text, before) => {
      await screen.beforePaste();
      await before!();
      writes.push("paste " + id);
      screen.draft = text;
    },
    sendEnterToPane: async (id, before) => {
      screen.beforeEnter();
      await before!();
      writes.push("enter " + id);
      screen.running = true;
      screen.prompt = screen.draft;
      screen.draft = "";
    },
    sendSessionKey: async (id, key) => { writes.push(key + " " + id); },
  };
  const thread = { id: "thread-one", source: "cli", cwd: root, path: root + "/sessions/one" };
  const history = new CodexHistoryService({ environment: { CODEX_HOME: root }, homePaths: [root], executable: "unused",
    createClient: () => ({
      async listThreads() { return { data: [thread], nextCursor: null, backwardsCursor: null }; },
      async readThread() { return { thread }; },
      async listThreadTurns() { return { data: [], nextCursor: null, backwardsCursor: null }; },
      async close() {},
    }),
  });
  const paneReader = { readSessionPane: async () => ({ ...pane }), captureSessionPane: async () => "",
    foregroundWriter: async () => screen.writerPath ? { pid: 105, startedAt: "start", homeId: history.listHomes()[0]!.id,
      paths: [screen.writerPath] } : null };
  const tmuxDashboard = new TmuxDashboardApi({ db, liveSession, paneReader, attachmentDirectory: join(root, "attachments"),
    operations: { listSessions: async () => [session], findSession: async () => session, createSession: async () => session,
      killSession: async () => { throw Error("must never kill"); } } });
  const server = new DashboardServer({ db, tmuxDashboard, auth, codexHistory: history, host: "127.0.0.1", port: 0, modes: [],
    webRoot: root, cleanupExpiredStagedAttachments: false, taskAttachmentsDirectory: join(root, "tasks") });
  cleanups.push(async () => { await server.stop(); db.close(); await rm(root, { recursive: true, force: true }); });
  const base = await server.start();
  const endpoint = base + "/tmux-dashboard/api/sessions/%243/live";
  const remote = { headers: {}, socket: { remoteAddress: "203.0.113.1" } } as IncomingMessage;
  const cookie = { Cookie: "bridge_session=" + auth.claimPairing(remote, auth.startPairing().code) };
  const { actionToken } = await (await fetch(base + "/api/session", { headers: cookie })).json() as { actionToken: string };
  const headers = { ...cookie, "X-Bridge-Session-Created-At": "27", Origin: base, "X-Bridge-Action-Token": actionToken };
  const get = (suffix = "") => fetch(endpoint + suffix, { headers });
  async function read() {
    const response = await get();
    expect(response.status).toBe(200);
    return await response.json() as SessionLiveFrame;
  }
  function act(frame: SessionLiveFrame, action = "send", extra: Record<string, unknown> = {}, head: Record<string, string> = headers) {
    const data = { action, target: frame.target, controlId: frame.controlId, text: "消息", idempotencyKey: "request-00001", ...extra };
    return fetch(endpoint, { method: "POST", headers: { ...head, "Content-Type": "application/json" }, body: JSON.stringify(data) });
  }
  return { base, endpoint, auth, cookie, headers, screen, session, pane, writes, read, get, act, db };
}

describe("interactive Session manager HTTP", () => {
  it("requires pairing, generation, token and same-origin writes even for keys", async () => {
    const f = await fixture();
    const frame = await f.read();
    expect((await fetch(f.endpoint)).status).toBe(401);
    expect((await fetch(f.endpoint, { headers: f.cookie })).status).toBe(400);
    expect((await f.act(frame, "send", {}, {})).status).toBe(401);
    expect((await f.act(frame, "interrupt", {}, f.cookie)).status).toBe(403);
    expect((await f.act(frame, "confirm", {}, { ...f.headers, Origin: "https://other.example" })).status).toBe(403);
    expect((await f.act(frame, "send", {}, { ...f.headers, "X-Bridge-Session-Created-At": "8" })).status).toBe(409);
    expect((await f.act(frame, "send", { target: "untrusted" })).status).toBe(400);
    for (const key of ["Ctrl+C", "C-c", "Escape", "key", "kill", "constructor"]) {
      expect((await f.act(frame, key)).status).toBe(400);
    }
    expect(f.db.getLatestTmuxSession(f.session.id)).toBeNull();
    expect(f.writes).toEqual([]);
  });

  it("keeps raw tool output and long unbroken lines in the terminal only", async () => {
    const f = await fixture();
    const path = "/project/" + "a".repeat(700) + "/最后一个文件.txt";
    f.screen.reply = ["先看截图。", "• ViewImage", "  └ /tmp/input.png", "• Called",
      "  └ playwright.browser_evaluate({})", "    ### Result", '    {"file":"' + path + '"}',
      "    ### Ran Playwright code", "    +7 lines (^t to view transcript)", "• 检查完成。"].join("\n");
    const chat = await f.read();
    expect(chat.turns?.[0]?.messages.map(m => m.text)).toEqual(["test", "先看截图。", "检查完成。"]);
    expect(JSON.stringify(chat)).not.toMatch(/browser_evaluate|ViewImage|input.png|最后一个文件|view transcript/);
    const terminal = await (await f.get("?view=terminal&since=" + chat.revision)).json() as SessionLiveFrame;
    expect(terminal.terminal).toContain(f.screen.reply);
    expect(f.writes).toEqual([]);
  });

  it("returns status without sending pane transcript while keeping terminal output available", async () => {
    const f = await fixture();
    const full = await f.read();
    const status = await (await f.get("?view=status")).json() as SessionLiveFrame;
    expect(status.turns).toEqual([]);
    expect(status.controlId).toBe(full.controlId);
    expect(JSON.stringify(status)).not.toContain("answer");
    f.screen.reply = "another answer";
    expect((await f.get("?view=status&since=" + status.revision)).status).toBe(204);
    f.screen.prompt = "another question";
    expect((await f.get("?view=status&since=" + status.revision)).status).toBe(200);
  });

  it("does not paste a message after its verified history binding changes", async () => {
    const f = await fixture();
    const conversation = await (await fetch(f.base + "/tmux-dashboard/api/sessions/%243/conversation", { headers: f.headers })).json() as { contextId: string };
    const frame = await f.read();
    f.screen.beforePaste = async () => { f.screen.writerPath = null; };
    const response = await f.act(frame, "send", { historyContext: conversation.contextId });
    expect(response.status).toBe(409);
    expect(f.writes).toEqual([]);
  });

  it("does not press Enter when the verified history binding changes after paste", async () => {
    const f = await fixture();
    const conversation = await (await fetch(f.base + "/tmux-dashboard/api/sessions/%243/conversation", { headers: f.headers })).json() as { contextId: string };
    const frame = await f.read();
    f.screen.beforeEnter = () => { f.screen.writerPath = null; };
    const response = await f.act(frame, "send", { historyContext: conversation.contextId });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: false, resultUnknown: true });
    expect(f.writes).toEqual(["paste %8"]);
  });

  it("sends once, deduplicates retries and only interrupts the same still active turn", async () => {
    const f = await fixture();
    const frame = await f.read();
    expect(frame.state).toBe("ready");
    expect((await f.get("?since=" + frame.revision)).status).toBe(204);
    expect((await f.get()).headers.get("cache-control")).toContain("no-store");
    expect(JSON.stringify(frame)).not.toMatch(/ttys007|"pid"|Ask Codex/);
    const terminal = await (await f.get("?view=terminal&since=" + frame.revision)).json() as SessionLiveFrame;
    expect(terminal.terminal).toContain("Ask Codex");
    expect(terminal.turns).toBeUndefined();
    expect((await f.act(frame, "interrupt")).status).toBe(409);
    const sent = await f.act(frame);
    expect(await sent.json()).toMatchObject({ status: "sent", ok: true });
    expect(await (await f.act(frame)).json()).toMatchObject({ duplicate: true, ok: true });
    expect((await f.act(frame, "send", { text: "changed" })).status).toBe(409);
    const running = await f.read();
    expect(running.state).toBe("running");
    f.screen.reply = "answer continues";
    const growing = await f.read();
    expect(growing.revision).not.toBe(running.revision);
    expect(growing.controlId).toBe(running.controlId);
    expect((await f.act(running, "interrupt")).status).toBe(200);
    f.screen.prompt = "another turn";
    expect((await f.act(running, "interrupt")).status).toBe(409);
    expect(f.writes).toEqual(["paste %8", "enter %8", "Escape %8"]);
    expect(f.db.latestTmuxSubmissions()[0]).toMatchObject({ status: "sent", content: "消息" });
  });

  it("accepts a verified wrapped Codex, and stops writing when the child exits but bash stays", async () => {
    const f = await fixture();
    f.pane.command = "bash";
    const frame = await f.read();
    expect(frame.state).toBe("ready");
    expect((await f.act(frame)).status).toBe(200);
    const active = await f.read();
    expect(active.state).toBe("running");
    f.screen.program = null;
    expect((await f.read()).state).toBe("unavailable");
    expect((await f.act(active, "interrupt")).status).toBe(409);
    expect(f.writes).toEqual(["paste %8", "enter %8"]);
  });

  it("refuses stale approvals, unverified foreground processes, shell panes, drafts and revoked reads", async () => {
    const f = await fixture();
    f.screen.approval = "first";
    const frame = await f.read();
    expect(frame.state).toBe("approval");
    expect((await f.act(frame, "next")).status).toBe(200);
    f.screen.approval = "different";
    expect((await f.act(frame, "confirm")).status).toBe(409);
    f.screen.program = null;
    const none = await f.read();
    expect(none.state).toBe("unavailable");
    expect((await f.act(none, "confirm")).status).toBe(409);
    f.pane.command = "zsh";
    expect((await f.act(await f.read(), "send")).status).toBe(409);
    f.pane.command = "codex";
    f.screen.program = { pid: 100, startedAt: "now" };
    f.screen.approval = "";
    f.screen.draft = "私人草稿";
    const draft = await f.read();
    expect(draft.state).toBe("draft");
    expect(JSON.stringify(draft)).not.toContain("私人草稿");
    expect((await f.act(draft, "send", { idempotencyKey: "another-request" })).status).toBe(409);
    f.screen.afterRead = () => f.auth.revokeAll();
    expect((await f.get()).status).toBe(401);
    expect(f.writes).toEqual(["Down %8"]);
  });

  it("rejects concurrent requests and a pane or process replaced before paste", async () => {
    const f = await fixture();
    const frame = await f.read();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    f.screen.beforePaste = async () => { start(); await gate; };
    const pending = f.act(frame);
    await started;
    try {
      expect((await f.act(frame, "send", { idempotencyKey: "parallel-request" })).status).toBe(409);
      f.pane.paneId = "%99";
    } finally { release(); }
    expect((await pending).status).toBe(409);
    f.screen.beforePaste = async () => { f.screen.program!.startedAt = "reused"; };
    expect((await f.act(await f.read(), "send", { idempotencyKey: "next-request" })).status).toBe(409);
    expect(f.writes).toEqual([]);
  });

  it.each(["pane", "generation", "draft", "program", "revoked"])("never presses Enter or retries if %s changes after paste", async change => {
    const f = await fixture();
    const frame = await f.read();
    f.screen.beforeEnter = () => {
      if (change === "pane") f.pane.paneId = "%77";
      if (change === "generation") f.pane.createdAt++;
      if (change === "draft") f.screen.draft += "extra";
      if (change === "program") f.screen.program = null;
      if (change === "revoked") f.auth.revokeAll();
    };
    const response = await f.act(frame);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ resultUnknown: true });
    expect(f.db.latestTmuxSubmissions()[0]?.status).toBe("unconfirmed");
    if (change === "draft") expect((await f.act(frame)).status).toBe(202);
    expect(f.writes).toEqual(["paste %8"]);
  });
});
