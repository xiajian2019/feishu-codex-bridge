import type { WorkbenchPendingAction, WorkbenchTarget } from "../workbench-api.js";
import { isIdentity, parseSubmissions, sessionKey, sessionStatus, type Session, type Submission } from "./model.js";

interface TaskReview { taskGuid: string; runId: string; decision: "changes_requested" | null }
interface ScheduleIssues { failed: number; unconfirmed: number }
interface ActivityRow {
  submission: (Submission & { scheduled: boolean }) | null;
  scheduled: ScheduleIssues | null;
  review: TaskReview | null;
}
export interface ActivityFeed {
  submissions: Map<string, Submission>;
  sessions: Map<string, ActivityRow>;
  limited: boolean;
}

export function parseActivity(rows: unknown[], limited = false): ActivityFeed {
  const submissions = parseSubmissions(rows);
  const sessions = new Map<string, ActivityRow>();
  if (!limited) {
    for (const row of rows) {
      if (!isIdentity(row)) throw new Error("无效的会话标识。");
      const key = sessionKey(row);
      const { submission, scheduled, review } = row as typeof row & ActivityRow;
      if (sessions.has(key)
          || (submission !== null && (!submissions.has(key) || typeof submission.scheduled !== "boolean"))
          || (scheduled !== null && ![scheduled.failed, scheduled.unconfirmed].every(n => Number.isSafeInteger(n) && n >= 0))
          || (review !== null && (!validId(review.taskGuid) || !validId(review.runId)
            || (review.decision !== null && review.decision !== "changes_requested")))) {
        throw new Error("会话动态格式异常。");
      }
      sessions.set(key, { submission, scheduled, review });
    }
  }
  return { submissions, sessions, limited };
}

export interface SessionIssues {
  delivery?: "failed" | "unconfirmed";
  scheduled?: ScheduleIssues;
  review?: TaskReview;
}

export function collectIssues(sessions: Session[], feed: ActivityFeed | null) {
  const issues = new Map<string, SessionIssues>();
  let incomplete = !feed || feed.limited;
  for (const session of sessions) {
    if (sessionStatus(session) !== "available") continue;
    const key = sessionKey(session);
    const entry = feed?.sessions.get(key);
    if (!entry) { incomplete = true; continue; }
    const { submission, scheduled, review } = entry;
    const issue: SessionIssues = {};
    // A scheduled attempt also creates a tmux receipt. Only its own gate
    // determines whether the user still has to check this send.
    if (submission && !submission.scheduled && (submission.status === "failed" || submission.status === "unconfirmed")) {
      issue.delivery = submission.status;
    }
    if (scheduled && (scheduled.failed || scheduled.unconfirmed)) issue.scheduled = scheduled;
    if (review) {
      if (session.taskGuid === review.taskGuid) issue.review = review;
      else incomplete = true;
    }
    if (issue.delivery || issue.scheduled || issue.review) issues.set(key, issue);
  }
  return { issues, incomplete, keys: new Set(issues.keys()) };
}

function validId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value !== "." && value !== "..";
}

export interface PendingRequest {
  id: string;
  title: string;
  target: WorkbenchTarget;
  type: "approval" | "question";
  expiresAt: number;
}

export function pendingRequests(actions: WorkbenchPendingAction[], now: number, query: string): PendingRequest[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return actions.flatMap(action => {
    const { id, status, target, type, expiresAt } = action;
    if (status !== "pending" || !validId(id) || (type !== "approval" && type !== "question")
        || typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now
        || !target || !validId(target.id) || !(target.kind === "history" ? validId(target.homeId)
          : target.kind === "task" && ["desk", "direct", "aamp"].includes(target.source))) return [];
    const params = action.params;
    const first = Array.isArray(params?.questions) ? params.questions[0] : null;
    // Never display a raw command, permission payload, or server-supplied URL here.
    const prompt = [action.title, first?.question, params?.question, params?.message, action.body]
      .find(value => typeof value === "string" && value.trim());
    const title = prompt ? prompt.trim().slice(0, 140) : type === "approval" ? "请求审批" : "等待回答";
    const keywords = [title, target.id, target.kind === "history" ? "Codex 历史" : "任务 " + target.source].join(" ").toLowerCase();
    return terms.every(term => keywords.includes(term)) ? [{ id, title, target, type, expiresAt }] : [];
  });
}
