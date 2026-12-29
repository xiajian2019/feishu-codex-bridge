import { afterEach, describe, expect, it } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StateDatabase } from "../src/db.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { collectIssues, parseActivity, pendingRequests } from "../web/src/session-manager/attention.js";
import { buildSessionList, parseSessions, sessionKey } from "../web/src/session-manager/model.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

function fixture() {
  let now = Date.parse("2026-12-20T07:00:00Z");
  const db = new StateDatabase(":memory:", () => new Date(now));
  const live = Array.from({ length: 7 }, (_, i) => ({
    id: "$" + i, createdAt: i + 1, name: "same", cwd: "/work", attachedClients: i % 2, windows: 1,
  }));
  const api = new TmuxDashboardApi({ db, operations: {
    listSessions: async () => live, findSession: async id => live.find(row => row.id === id),
    createSession: async () => { throw new Error("no creation"); },
    killSession: async () => { throw new Error("no termination"); },
  } });
  cleanup.push(async () => { await api.stop(); db.close(); });
  async function read(path = "session-activity", authorized = true, createdAt?: number) {
    const res = { statusCode: 0, body: "", setHeader() {}, end(data: string) { this.body = data; } };
    const headers = createdAt === undefined ? {} : { "x-bridge-session-created-at": String(createdAt) };
    await api.handleRequest({ method: "GET", url: "/tmux-dashboard/api/" + path, headers } as IncomingMessage,
      res as unknown as ServerResponse, null, () => true, () => authorized);
    return { status: res.statusCode, data: JSON.parse(res.body) };
  }
  async function summary() {
    const sessions = parseSessions((await read("sessions?includeHomes=0")).data.sessions);
    const activity = parseActivity((await read()).data.sessions);
    return { sessions, activity, ...collectIssues(sessions, activity) };
  }
  function submission(index: number, status: "sending" | "failed" | "unconfirmed" | "confirmed", requestId: string | null = null) {
    const record = db.recordTmuxSession(live[index]!);
    const { actionId } = db.beginTmuxSessionAction({ sessionRecordId: record.record_id, deviceId: null,
      actionType: "task_submit", requestId, content: '检查列表\n<file name="note" path="/hidden/attachment">' });
    if (status !== "sending") db.finishTmuxSessionAction(actionId, status, "private error");
  }
  function schedule(index: number, result: "invalid" | "unconfirmed") {
    const row = live[index]!;
    const store = db.workbench.requirements;
    const req = store.create("private title", "private body");
    store.schedule(req.id, now + 1, { sessionId: row.id, sessionCreatedAt: row.createdAt, sessionName: row.name, paneId: "%7", cwd: row.cwd });
    now += 2;
    const claim = store.claim(req.id)!;
    store.finish(req.id, claim.attemptId, { state: result, reason: "private reason" });
    return { id: req.id, requestId: "requirement:" + claim.attemptId };
  }
  return { db, read, summary, live, submission, schedule, advance(ms: number) { now += ms; } };
}

describe("Session management activity", () => {
  it("reports all live sessions, keeps the workbench's top four, and does not store external sessions", async () => {
    const f = fixture();
    f.submission(5, "failed");
    for (let i = 0; i < 5; i++) { f.advance(1_000); f.submission(i, "confirmed"); }
    const recent = await f.read("recent-sessions");
    expect(recent.data.sessions).toHaveLength(4);
    expect(recent.data.sessions.some((row: { id: string }) => row.id === "$5")).toBe(false);
    const response = await f.read();
    expect(response.status).toBe(200);
    expect(response.data.sessions).toHaveLength(7);
    expect(JSON.stringify(response.data)).not.toContain("/hidden/");
    expect(JSON.stringify(response.data)).not.toContain("private");
    const s = await f.summary();
    expect([...s.keys]).toEqual(["$5:6"]);
    expect(s.incomplete).toBe(false);
    expect(f.db.getLatestTmuxSession("$6")).toBeNull();
    expect(f.db.getLatestTmuxSession("$5")!.open_count).toBe(0);
    expect((await f.read("session-activity", false)).status).toBe(401);
    f.live[5]!.createdAt++;
    expect((await f.summary()).issues.size).toBe(0);
    expect(collectIssues(s.sessions, (await f.summary()).activity).incomplete).toBeTrue();
  });

  it("binds operation summaries to one incarnation without syncing, opening the session or leaking terminal commands", async () => {
    const f = fixture();
    const path = "sessions/%240/operation-summary";
    expect((await f.read(path)).status).toBe(400);
    expect((await f.read(path, true, 2)).status).toBe(409);
    expect((await f.read(path, false, 1)).status).toBe(401);
    expect((await f.read(path, true, 1)).data.items).toEqual([]);
    expect(f.db.getLatestTmuxSession("$0")).toBeNull();
    f.submission(0, "confirmed");
    f.db.markTmuxSessionEnded("$0");
    f.live[0]!.createdAt = 110;
    f.advance(1000);
    const rec = f.db.recordTmuxSession(f.live[0]!);
    for (let i = 0; i < 22; i++) {
      f.advance(10);
      const { actionId } = f.db.beginTmuxSessionAction({ sessionRecordId: rec.record_id, deviceId: null,
        actionType: "terminal_command", requestId: null, content: "must-not-leak" });
      f.db.finishTmuxSessionAction(actionId, "sent");
    }
    f.advance(10);
    f.submission(0, "unconfirmed");
    expect((await f.read(path, true, 1)).status).toBe(409);
    const page = await f.read(path, true, 110);
    expect(page.data.total).toBe(23);
    expect(page.data.items).toHaveLength(20);
    expect(page.data.items[0]).toMatchObject({ status: "unconfirmed", text: "检查列表", type: "task_submit" });
    expect(page.data.items[1]).toMatchObject({ type: "terminal_command", text: null });
    expect(JSON.stringify(page.data)).not.toContain("must-not-leak");
    expect(JSON.stringify(page.data)).not.toContain("/hidden/");
    expect(f.db.getLatestTmuxSession("$0")?.open_count).toBe(0);
    expect(f.db.getLatestTmuxSession("$1")).toBeNull();
  });

  it("projects a timed-out send as unknown and clears the signal on a newer confirmed submission", async () => {
    const f = fixture();
    f.submission(1, "sending");
    expect((await f.summary()).issues.size).toBe(0);
    f.advance(10_001);
    expect((await f.summary()).issues.get("$1:2")?.delivery).toBe("unconfirmed");
    f.submission(1, "confirmed");
    expect((await f.summary()).issues.size).toBe(0);
  });

  it("keeps unresolved schedules across newer sends and drops resolved gates without double counting", async () => {
    const f = fixture();
    const failed = f.schedule(2, "invalid");
    const unknown = f.schedule(2, "unconfirmed");
    f.submission(2, "unconfirmed", unknown.requestId);
    const initial = await f.summary();
    expect(initial.issues.get("$2:3")).toEqual({ scheduled: { failed: 1, unconfirmed: 1 } });
    expect(JSON.stringify((await f.read()).data)).not.toContain("private");
    f.db.workbench.requirements.resolveGate(unknown.id);
    expect((await f.summary()).issues.get("$2:3")).toEqual({ scheduled: { failed: 1, unconfirmed: 0 } });
    f.db.workbench.requirements.cancel(failed.id);
    expect((await f.summary()).issues.size).toBe(0);
    f.advance(10);
    f.schedule(3, "unconfirmed");
    f.submission(3, "confirmed");
    expect((await f.summary()).issues.get("$3:4")?.scheduled?.unconfirmed).toBe(1);
  });

  it("requires an exact task binding and only shows the latest unaccepted web review", async () => {
    const f = fixture();
    const input = { projectKey: "demo", mode: "implement", summary: "review", description: "review" };
    const task = { ...input, taskGuid: "task-1", input, origin: "web", repo: "/work",
      inputHash: "test", sandboxMode: "workspace-write", completed: false } as const;
    const result = f.db.claimWebTaskSubmission({
      task, inputText: JSON.stringify(input), promptText: "prompt", idempotencyKey: "request-test", normalizedRequestJson: "{}",
      workspace: { workspaceId: "workspace-1", taskGuid: task.taskGuid, projectKey: "demo", projectRoot: "/work",
        projectGitRoot: "/work", gitCommonDirectory: "/work/.git", workingDirectory: "/work",
        worktreePath: "/work/test", branch: "feature/task", baseRef: "main", baseSha: "a".repeat(40),
        sourceSha: "b".repeat(40), sourceTmuxSessionId: "$6" },
    });
    if (result.status !== "created") throw new Error("expected a new task");
    const { runId } = result.claim;
    f.db.markTaskWorkspaceReady("workspace-1");
    f.db.recordTmuxSession(f.live[0]!, { workspaceId: "workspace-1" });
    f.db.markRunRunning(runId, 123, "fixture");
    expect((await f.summary()).issues.size).toBe(0);
    f.db.finishRun(runId, { status: "succeeded", finalResponse: "done" });
    f.submission(0, "failed");
    const pending = await f.summary();
    expect([...pending.keys]).toEqual(["$0:1"]);
    expect(pending.issues.get("$0:1")?.review).toEqual({ taskGuid: task.taskGuid, runId, decision: null });
    const list = buildSessionList(pending.sessions, [], "attention", "", "recent", pending.keys);
    expect(list.counts.attention).toBe(1);
    expect(list.groups[0]?.sessions).toHaveLength(1);
    f.db.saveWebRunReview(task.taskGuid, runId, "changes_requested", "please revise");
    expect((await f.summary()).issues.get("$0:1")?.review?.decision).toBe("changes_requested");
    f.db.saveWebRunReview(task.taskGuid, runId, "accepted", "");
    expect((await f.summary()).issues.get("$0:1")).toEqual({ delivery: "failed" });
  });

  it("never treats a partial preview as a complete count or an unrelated action as an approval", () => {
    const old = parseActivity([{ id: "$3", createdAt: 1, submission: { text: "old", at: "2026-01-01", status: "failed" } }], true);
    expect(old.submissions.get("$3:1")?.text).toBe("old");
    expect(collectIssues([], old).incomplete).toBeTrue();
    const question = { id: "active", target: { kind: "history", homeId: "home", id: "thread1" },
      type: "question", status: "pending", expiresAt: 150, params: { questions: [{ question: "Which host?" }] } } as const;
    const approval = { ...question, id: "request", type: "approval", target: { kind: "task", source: "desk", id: "task1" },
      params: { command: "never show" } } as const;
    const actions = [question, approval, { ...question, status: "resolved" }, { ...question, expiresAt: 123 },
      { ...question, target: { ...question.target, homeId: "" } }, { ...question, target: undefined }];
    expect(pendingRequests(actions, 123, "").map(row => row.id)).toEqual(["active", "request"]);
    expect(JSON.stringify(pendingRequests(actions, 123, ""))).not.toContain("never show");
    expect(pendingRequests(actions, 123, "HOST")[0]?.target).toEqual(question.target);
    expect(pendingRequests(actions, 150, "")).toHaveLength(0);
  });
});
