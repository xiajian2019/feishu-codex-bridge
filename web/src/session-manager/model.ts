export const statusLabels = { available: "可用", attention: "需要我", suspended: "已挂起", ended: "已结束" } as const;
export type SessionFilter = keyof typeof statusLabels;
export type SessionStatus = Exclude<SessionFilter, "attention">;
export type SessionSort = "recent" | "frequent";
export interface Project { name: string; root: string }
export interface Session {
  id: string;
  createdAt: number;
  name: string;
  cwd: string;
  windows: number;
  attachedClients: number;
  openCount: number;
  lastOpenedAt: string | null;
  workspaceBranch: string | null;
  taskGuid?: string | null;
  codexHomeId: string | null;
  endedAt: string | null;
  suspendedAt: string | null;
  uncertain?: boolean;
  source?: string;
}
export const deliveryLabels = {
  sending: "提交中", sent: "已发送", confirmed: "已确认送达", failed: "提交失败", unconfirmed: "送达未知",
};
export interface Submission { text: string; at: string; status: keyof typeof deliveryLabels }
export interface SessionGroup { project: Project | null; sessions: Session[] }

type Identity = Pick<Session, "id" | "createdAt">;
export function sessionKey(session: Identity): string {
  return session.id + ":" + session.createdAt;
}

export function isIdentity(value: unknown): value is Identity {
  const row = value as Identity;
  return !!row && typeof row.id === "string" && /^\$\d+$/.test(row.id)
    && Number.isSafeInteger(row.createdAt) && row.createdAt > 0;
}

function isSession(value: unknown): value is Session {
  if (!isIdentity(value)) return false;
  const row = value as Session;
  return typeof row.name === "string" && typeof row.cwd === "string"
    && [row.windows, row.attachedClients, row.openCount].every(n => Number.isSafeInteger(n) && n >= 0)
    && [row.lastOpenedAt, row.endedAt, row.suspendedAt].every(date => date === null || validDate(date))
    && (row.workspaceBranch == null || typeof row.workspaceBranch === "string")
    && (row.codexHomeId == null || typeof row.codexHomeId === "string")
    && (row.windows > 0 || !!row.endedAt || !!row.suspendedAt);
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function parseSessions(rows: unknown[]): Session[] {
  if (!rows.every(isSession) || new Set(rows.map(sessionKey)).size !== rows.length) {
    throw new Error("Session 列表数据异常，请刷新重试。");
  }
  return rows;
}

export function parseProjects(rows: unknown[]): Project[] {
  return rows.map(value => {
    const row = value as Project;
    if (!row || typeof row.name !== "string" || !row.name || typeof row.root !== "string" || !row.root.startsWith("/")) {
      throw new Error("项目目录数据异常。");
    }
    return { name: row.name, root: row.root.replace(/\/+$/, "") || "/" };
  }).sort((a, b) => b.root.length - a.root.length);
}

export function parseSubmissions(rows: unknown[]): Map<string, Submission> {
  const submissions = new Map<string, Submission>();
  for (const row of rows) {
    if (!isIdentity(row)) continue;
    const submission = (row as { submission?: Submission }).submission;
    if (submission && typeof submission.text === "string" && validDate(submission.at)
        && Object.hasOwn(deliveryLabels, submission.status)) {
      submissions.set(sessionKey(row), submission);
    }
  }
  return submissions;
}

export function sessionStatus(session: Session): SessionStatus {
  return session.endedAt ? "ended" : session.suspendedAt ? "suspended" : "available";
}

// Use the same explicit handoff as the workbench. A cached dashboard won't
// reliably switch on a query string alone, and tmux can recycle an id.
export function sessionDestination(session: Session) {
  if (sessionStatus(session) !== "available" || session.uncertain) return null;
  const { id, createdAt } = session;
  return { to: "/tmux-dashboard?session=" + encodeURIComponent(id), state: { personalSession: { id, createdAt } } };
}

function matchProject(cwd: string, projects: Project[]): Project | null {
  if (!cwd.startsWith("/") || cwd.split("/").includes("..")) return null;
  const matches = projects.filter(({ root }) => root === "/" || cwd === root || cwd.startsWith(root + "/"));
  // parseProjects orders the deepest roots first. Two registrations of the
  // same directory don't provide enough evidence to pick a project.
  return matches.length && matches[0].root !== matches[1]?.root ? matches[0] : null;
}

export function buildSessionList(
  sessions: Session[], projects: Project[], status: SessionFilter, query: string, sort: SessionSort,
  needsAttention: ReadonlySet<string> = new Set(),
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const counts = { available: 0, attention: 0, suspended: 0, ended: 0 };
  const groups = new Map<string, SessionGroup>();
  const byRecent = (a: Session, b: Session) =>
    (b.lastOpenedAt ? Date.parse(b.lastOpenedAt) : 0) - (a.lastOpenedAt ? Date.parse(a.lastOpenedAt) : 0)
      || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  const compare = (a: Session, b: Session) =>
    (sort === "frequent" ? b.openCount - a.openCount : 0) || byRecent(a, b);

  for (const session of sessions) {
    const project = matchProject(session.cwd, projects);
    const keywords = [project?.name ?? "未归类", session.name, session.cwd, session.workspaceBranch, session.id].join(" ").toLowerCase();
    if (!terms.every(term => keywords.includes(term))) continue;
    const state = sessionStatus(session);
    counts[state]++;
    const attention = state === "available" && needsAttention.has(sessionKey(session));
    if (attention) counts.attention++;
    if (status === "attention" ? !attention : state !== status) continue;
    const key = project?.root ?? "";
    const group = groups.get(key) ?? { project, sessions: [] as Session[] };
    group.sessions.push(session);
    groups.set(key, group);
  }

  const list = [...groups.values()];
  for (const group of list) group.sessions.sort(compare);
  list.sort((a, b) => Number(!a.project) - Number(!b.project) || compare(a.sessions[0], b.sessions[0]));
  return { groups: list, counts };
}
