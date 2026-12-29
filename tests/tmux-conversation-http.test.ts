import { expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexHistoryService } from "../src/codex-history.js";
import { StateDatabase } from "../src/db.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { captureSessionPane, readSessionPane } from "../src/tmux-dashboard.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

it("targets a concrete pane, never selecting, resizing, attaching or writing to tmux", async () => {
  const commands: string[][] = [];
  const mock = spyOn(Bun, "spawn").mockImplementation(((command: string[]) => {
    commands.push(command);
    const out = command[1] === "display-message"
      ? "$1\t55\t%7\t99\t/dev/ttys002\tcodex\t/work/with spaces\n"
      : "hello\n";
    return { stdout: { text: async () => out }, stderr: { text: async () => "" }, exited: Promise.resolve(0) };
  }) as never);
  try {
    const pane = await readSessionPane("$1");
    expect(pane).toMatchObject({ sessionId: "$1", createdAt: 55, paneId: "%7", panePid: 99, cwd: "/work/with spaces" });
    expect(await captureSessionPane(pane.paneId)).toBe("hello\n");
    expect(commands[0]!.slice(0, 5)).toEqual(["tmux", "display-message", "-p", "-t", "$1"]);
    expect(commands[1]).toEqual(["tmux", "capture-pane", "-p", "-t", "%7", "-S", "-240"]);
    await expect(captureSessionPane("untrusted")).rejects.toThrow();
    await expect(readSessionPane("arbitrary")).rejects.toThrow();
    expect(commands).toHaveLength(2);
  } finally { mock.mockRestore(); }
});

it("protects pane reads with pairing, checks the expected generation and drops a revoked response", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-pane-chat-"));
  const db = new StateDatabase(":memory:");
  const auth = new WebPairingAuth({ db });
  const session = { id: "$41", createdAt: 7, name: "fixture", windows: 1, attachedClients: 1, cwd: root };
  const pane = { sessionId: session.id, createdAt: session.createdAt, paneId: "%3", panePid: 911, command: "codex", tty: "/dev/ttys007", cwd: root };
  const thread = { id: "test-thread", path: root + "/sessions/opaque", source: "cli", cwd: root, preview: "hello" };
  let readCount = 0, closeCount = 0, revoke = false, fail = false;
  let writerPath: string | null = thread.path;
  const history = new CodexHistoryService({
    environment: { CODEX_HOME: root }, homePaths: [root], executable: "unused", runStore: db,
    createClient: () => ({
      async listThreads() { return { data: [thread], nextCursor: null, backwardsCursor: null }; },
      async readThread() { return { thread }; },
      async listThreadTurns() {
        readCount++;
        if (fail) throw new Error("do-not-expose-this-error " + root);
        if (revoke) auth.revokeAll();
        return { data: [{ id: "one", items: [{ type: "agentMessage", text: "response-unique" }] }],
          nextCursor: null, backwardsCursor: null };
      },
      async close() { closeCount++; },
    }),
    createAgent: () => { throw new Error("must not launch an agent"); },
  });
  const tmux = new TmuxDashboardApi({
    db, attachmentDirectory: join(root, "tmux"), operations: {
      listSessions: async () => [session], findSession: async () => session, createSession: async () => session,
      killSession: async () => { throw new Error("stop not permitted"); },
    },
    paneReader: {
      readSessionPane: async () => pane,
      captureSessionPane: async () => "terminal-unique\n",
      foregroundWriter: async () => writerPath ? ({ pid: 8, startedAt: "start", homeId: history.listHomes()[0]!.id, paths: [writerPath] }) : null,
    },
  });
  const server = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [], tmuxDashboard: tmux,
    codexHistory: history, cleanupExpiredStagedAttachments: false, taskAttachmentsDirectory: join(root, "tasks") });
  try {
    const base = await server.start() + "/tmux-dashboard/api/sessions/%2441/";
    const remote = { headers: {}, socket: { remoteAddress: "203.0.113.1" } } as IncomingMessage;
    const device = { Cookie: "bridge_session=" + auth.claimPairing(remote, auth.startPairing().code) };
    const headers = { ...device, "X-Bridge-Session-Created-At": "7" };
    for (const path of ["conversation", "terminal-preview"]) {
      expect((await fetch(base + path)).status).toBe(401);
      expect((await fetch(base + path, { headers: device })).status).toBe(400);
      expect((await fetch(base + path, { headers: { ...headers, "X-Bridge-Session-Created-At": "8" } })).status).toBe(409);
    }
    expect(readCount).toBe(0);
    const preview = await fetch(base + "terminal-preview", { headers });
    expect(preview.headers.get("cache-control")).toContain("no-store");
    expect(await preview.json()).toMatchObject({ paneId: "%3", text: "terminal-unique" });
    const first = await fetch(base + "conversation", { headers });
    expect(first.headers.get("cache-control")).toContain("no-store");
    const body = await first.text();
    expect(body).toContain("response-unique");
    expect(body).not.toContain(root);
    const context = (JSON.parse(body) as { contextId: string }).contextId;
    const binding = base + "conversation-binding?context=" + encodeURIComponent(context);
    expect((await fetch(binding)).status).toBe(401);
    expect((await fetch(binding, { headers })).status).toBe(200);
    writerPath = null;
    expect((await fetch(binding, { headers })).status).toBe(409);
    writerPath = thread.path;
    expect(readCount).toBe(1);
    expect(db.getLatestTmuxSession(session.id)).toBeNull();
    fail = true;
    const error = await fetch(base + "conversation", { headers });
    expect(error.status).toBe(503);
    expect(await error.text()).not.toContain("do-not-expose-this-error");
    fail = false;
    revoke = true;
    const denied = await fetch(base + "conversation", { headers });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain("response-unique");
    expect(closeCount).toBe(3);
  } finally {
    await server.stop();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
