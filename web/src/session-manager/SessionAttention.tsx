import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

import { useWorkbenchPendingActions, workbenchTargetRoute } from "../Workbench.js";
import { collectIssues, pendingRequests, type ActivityFeed, type SessionIssues, type PendingRequest } from "./attention.js";
import { deliveryLabels, type Session } from "./model.js";
import { SESSION_MANAGER_PATH } from "./trial.js";

const RequirementPool = lazy(() => import("../RequirementPool.js").then(module => ({ default: module.RequirementPool })));
const returnToManager = { returnTo: SESSION_MANAGER_PATH };

export function useAttention(sessions: Session[], activity: ActivityFeed | null, query: string, unavailable: boolean) {
  const inbox = useWorkbenchPendingActions();
  const { issues, incomplete, keys } = useMemo(() => collectIssues(sessions, activity), [sessions, activity]);
  const [, expire] = useState(0);
  const requests = unavailable ? [] : pendingRequests(inbox.actions, Date.now(), query);
  const nextExpiry = requests.reduce((earliest, item) => Math.min(earliest, item.expiresAt), Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => expire(n => n + 1), Math.max(0, nextExpiry - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);

  const notice = [
    unavailable ? "会话数据暂不可用" : activity?.limited ? "当前后端仅提供最近 4 个会话摘要"
      : incomplete ? "会话动态不完整" : "",
    inbox.unavailable ? "提问与审批暂不可用" : "",
  ].filter(Boolean).join("，");
  return { issues, keys, requests, notice, loading: inbox.loading, incomplete, noInbox: inbox.unavailable };
}

export function RequestList({ requests }: { requests: PendingRequest[] }) {
  if (!requests.length) return null;
  return <section className="sm-requests" aria-label="提问与审批">
    <h3>提问与审批 <small>{requests.length}</small></h3>
    {requests.map(request => {
      const source = request.target.kind === "history" ? "Codex 历史"
        : { desk: "网页任务", direct: "飞书任务", aamp: "AAMP 任务" }[request.target.source];
      return <Link key={request.id} to={workbenchTargetRoute(request.target)} state={returnToManager}
        onClick={event => { if (request.expiresAt <= Date.now()) event.preventDefault(); }}>
        <span><strong>{request.title}</strong><small>{source} · {request.target.id}</small></span>
        <b>{request.type === "approval" ? "待审批" : "待回答"} ›</b>
      </Link>;
    })}
  </section>;
}

function reviewLabel(review: NonNullable<SessionIssues["review"]>) {
  return review.decision === "changes_requested" ? "需修改" : "待验收";
}

export function IssueBadge({ issue }: { issue: SessionIssues }) {
  const labels = [
    issue.delivery && deliveryLabels[issue.delivery],
    issue.scheduled && (issue.scheduled.unconfirmed ? "定时待核对" : "定时失败"),
    issue.review && reviewLabel(issue.review),
  ].filter(Boolean);
  return <small className="sm-badge" title={labels.join(" · ")}>{labels[0]}{labels.length > 1 && " +" + (labels.length - 1)}</small>;
}

export function SessionAttention({ session, issue, refresh }: {
  session: Session; issue: SessionIssues; refresh: () => void;
}) {
  const [tasksOpen, setTasksOpen] = useState(false);
  const { delivery, scheduled, review } = issue;
  return <section className="sm-issues" aria-label="会话待办">
    {delivery && <p>{delivery === "failed" ? "最近一次提交失败，请在原终端核对。" : "最近一次提交送达未知，请先在原终端核对，避免重复发送。"}</p>}
    {scheduled && <div>
      <span>定时任务 · {[
        scheduled.unconfirmed > 0 && scheduled.unconfirmed + " 条待核对",
        scheduled.failed > 0 && scheduled.failed + " 条发送失败",
      ].filter(Boolean).join("，")}</span>
      <button type="button" onClick={() => setTasksOpen(true)}>查看任务 ›</button>
    </div>}
    {review && <div>
      <span>关联任务 · {reviewLabel(review)}</span>
      <Link to={workbenchTargetRoute({ kind: "task", source: "desk", id: review.taskGuid })} state={returnToManager}>
        打开任务 ›
      </Link>
    </div>}
    {tasksOpen && <Suspense fallback={<span role="status">正在打开任务…</span>}>
      <RequirementPool session={{ id: session.id, createdAt: session.createdAt, name: session.name, available: true }}
        onClose={() => { setTasksOpen(false); refresh(); }} />
    </Suspense>}
  </section>;
}
