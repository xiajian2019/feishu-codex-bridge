import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { scopedStorageKey } from "../local-draft-scope.js";
import { resolveCodexHomeLabel } from "../tmux-codex-account.js";
import { useMobileBack } from "../use-mobile-back.js";
import { refreshWorkbenchInbox } from "../Workbench.js";
import { IssueBadge, RequestList, SessionAttention, useAttention } from "./SessionAttention.js";
import type { SessionIssues } from "./attention.js";
import { Icon } from "./SessionIcon.js";
import { SessionToolbar, type SessionMode, type SessionToolbarProps } from "./SessionToolbar.js";
import { SessionInspector, type InspectorTab } from "./SessionInspector.js";
import {
  buildSessionList, deliveryLabels, sessionDestination, sessionKey, sessionStatus, statusLabels,
  type Session, type SessionSort, type SessionFilter, type Submission,
} from "./model.js";
import { supplementalLabels, useSessions } from "./use-sessions.js";
import { readView, saveView, type ListView } from "./view.js";
import "./session-manager.css";

const SessionReader = lazy(() => import("./SessionReader.js"));

function dateLabel(value: string | number): string {
  return new Date(value).toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function lastOpened(value: string | null, now: number) {
  if (!value) return "未记录";
  const minutes = Math.floor((now - Date.parse(value)) / 60_000);
  if (minutes >= 0 && minutes < 60) return minutes === 0 ? "刚刚" : minutes + " 分钟前";
  if (minutes >= 60 && minutes < 1440) return Math.floor(minutes / 60) + " 小时前";
  return new Date(value).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function Overview({ visible, startInChat, session, project, account, issue, refresh, submission, submissionHint, onOpen, stale, tab, inspect, back, list }: {
  back?: () => void;
  list: SessionToolbarProps["list"];
  visible: boolean;
  startInChat: boolean;
  tab?: InspectorTab;
  inspect: (tab: InspectorTab) => void;
  issue?: SessionIssues;
  refresh: () => void;
  session: Session;
  project: string;
  account: string;
  submission?: Submission;
  submissionHint: string;
  onOpen: () => void;
  stale: boolean;
}) {
  const [mode, setMode] = useState<SessionMode>(startInChat ? "chat" : "overview");
  const status = sessionStatus(session);
  const stoppedAt = session.endedAt || session.suspendedAt;
  const toolbar: SessionToolbarProps = { session, project, mode, changeMode: setMode, onOpen, back, stale, tab, inspect, list };
  if (!stale && visible && mode !== "overview" && sessionDestination(session)) {
    return <Suspense fallback={<><SessionToolbar {...toolbar} /><p className="sm-empty" role="status">正在加载视图…</p></>}>
      <SessionReader mode={mode} toolbar={toolbar} />
    </Suspense>;
  }
  return <>
    <SessionToolbar {...toolbar} />
    <div className="sm-overview">
      {issue && !stale && <SessionAttention session={session} issue={issue} refresh={refresh} />}
      <dl className="sm-facts">
        <div><dt>会话状态</dt><dd><span className={"sm-state is-" + status}>
          {session.uncertain ? "恢复结果未知" : statusLabels[status]}
        </span>{session.source === "ssh-fallback" && " · SSH 快照"}</dd></div>
        <div><dt>Codex 账号标记</dt><dd>{account}</dd></div>
        <div className="sm-wide"><dt>工作目录</dt><dd><code>{session.cwd || "未记录"}</code></dd></div>
        {session.workspaceBranch && <div className="sm-wide"><dt>任务分支</dt>
          <dd className="sm-branch"><Icon name="branch" /><code>{session.workspaceBranch}</code></dd>
        </div>}
        {stoppedAt
          ? <div><dt>{session.endedAt ? "结束时间" : "挂起时间"}</dt><dd>{dateLabel(stoppedAt)}</dd></div>
          : <div><dt>终端连接</dt><dd>{session.attachedClients} 个客户端 · {session.windows} 个窗口</dd></div>}
        <div><dt>上次打开</dt><dd>{session.lastOpenedAt ? dateLabel(session.lastOpenedAt) : "未记录"}</dd></div>
        <div><dt>创建时间</dt><dd>{dateLabel(session.createdAt * 1000)}</dd></div>
        <div><dt>打开次数</dt><dd>{session.openCount} 次</dd></div>
      </dl>
      {status === "available" && <section className="sm-recent" aria-label="最近提交">
        <header><h3><Icon name="message" />最近提交</h3>
          {submission && <span className={"sm-delivery is-" + submission.status}>{deliveryLabels[submission.status]}</span>}
        </header>
        {submission ? <>
          <p>{submission.text || "无文字摘要"}</p>
          <time dateTime={submission.at}>{dateLabel(submission.at)}</time>
        </> : <span>{submissionHint}</span>}
      </section>}
    </div>
  </>;
}

export default function SessionManager() {
  const navigate = useNavigate();
  const location = useLocation();
  const mobilePreview = location.state?.sessionManagerPreview === true;
  const [width, setWidth] = useState(window.innerWidth);
  useLayoutEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const closePreview = () => { void navigate(-1); };
  useMobileBack(mobilePreview, closePreview, 1);
  const [inspector, setInspector] = useState<{ id: string; tab: InspectorTab; locationKey: string }>();
  const key = scopedStorageKey("session-manager-view");
  const [view, setView] = useState(() => readView(key));
  const listRef = useRef<HTMLDivElement>(null);
  const restoreScroll = useRef(true);
  const latestView = useRef(view);
  useLayoutEffect(() => { latestView.current = view; }, [view]);
  const { data, refresh } = useSessions();
  const { query, status, sort, selected, collapsed } = view;

  const attention = useAttention(data.sessions, data.activity, query, !!data.error);
  const { groups, counts } = useMemo(() =>
    buildSessionList(data.sessions, data.projects ?? [], status, query, sort, attention.keys),
  [data.sessions, data.projects, status, query, sort, attention.keys]);
  const needsMe = status === "attention";
  const pendingCount = counts.attention + attention.requests.length;
  const loadingAttention = attention.loading || (!data.activity && !data.missing.includes("activity") && !data.error);
  const attentionCount = loadingAttention || data.error ? "–" : attention.notice ? (pendingCount ? pendingCount + "+" : "–") : pendingCount;
  const countLabel = [
    attention.incomplete ? (counts.attention ? "至少 " + counts.attention + " 个会话" : "会话待办未知") : counts.attention + " 个会话",
    attention.noInbox ? "请求数未知" : attention.requests.length + " 条请求",
  ].join(" · ");
  function refreshAll() {
    refresh();
    void refreshWorkbenchInbox({ quiet: true });
  }
  const searching = !!query.trim();
  const folded = searching ? view.searchCollapsed : collapsed;
  const group = selected
    ? groups.find(g => g.sessions.some(session => sessionKey(session) === selected))
    : groups.find(g => !folded.includes(status + ":" + (g.project?.root ?? "")));
  const preview = selected ? group?.sessions.find(session => sessionKey(session) === selected) : group?.sessions[0];
  const activeTab = preview && !data.error && sessionDestination(preview)
    && inspector?.id === sessionKey(preview) && inspector.locationKey === location.key ? inspector.tab : undefined;
  const visible = (width > 760 || mobilePreview) && (width >= 1160 || !activeTab);
  const startInChat = !!selected || (!query.trim() && !needsMe);
  const closeInspector = () => setInspector(undefined);
  useLayoutEffect(() => {
    if (!inspector) return;
    if (!activeTab) { setInspector(undefined); return; }
    const media = window.matchMedia("(max-width: 760px)");
    const closeOnResize = () => setInspector(undefined);
    media.addEventListener("change", closeOnResize);
    return () => media.removeEventListener("change", closeOnResize);
  }, [activeTab, inspector]);

  useLayoutEffect(() => {
    if (!restoreScroll.current || !listRef.current || !data.loadedAt || (!data.projects && !data.missing.includes("projects"))
        || (needsMe && loadingAttention)) return;
    listRef.current.scrollTop = view.scrollTop;
    restoreScroll.current = false;
  }, [data, view.scrollTop, needsMe, loadingAttention]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const save = () => {
      const current = latestView.current;
      saveView(key, { ...current, scrollTop: !restoreScroll.current && list ? list.scrollTop : current.scrollTop });
    };
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [key]);

  function filter(patch: Partial<ListView>) {
    closeInspector();
    setView(previous => ({ ...previous, selected: null, scrollTop: 0, searchCollapsed: [], ...patch }));
    restoreScroll.current = false;
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  function show(session: Session) {
    setView(previous => ({ ...previous, selected: sessionKey(session) }));
    if (window.matchMedia("(max-width: 760px)").matches && !mobilePreview) {
      void navigate(location.pathname, { state: { sessionManagerPreview: true } });
    }
  }

  function open(session: Session) {
    const target = sessionDestination(session);
    if (!target || data.error || scopedStorageKey("session-manager-view") !== key) return;
    void navigate(target.to, { state: target.state, replace: mobilePreview });
  }

  const loaded = data.loadedAt !== null;
  const updated = data.loading ? "刷新中…" : data.loadedAt && !data.error
    ? new Date(data.loadedAt).toLocaleTimeString("zh-CN", { hour12: false }) + " 更新" : "";
  function emptyDetails() {
    if (data.error) return "会话资料暂不可用";
    if (!loaded || (needsMe && loadingAttention)) return "正在读取会话…";
    if (needsMe && attention.incomplete) return "当前无法核实全部会话待办，请刷新后重试。";
    if (needsMe && !groups.length && attention.requests.length) return "选择提问或审批，回到原任务或对话处理。";
    return selected ? "此会话已不在当前列表中，请重新选择。" : "选择会话查看概览";
  }

  const refreshButton = <button className="sm-refresh" type="button" onClick={refreshAll} disabled={data.loading}
    aria-label="刷新会话列表" title="刷新会话列表"><Icon name="refresh" /></button>;
  return <main aria-label="Session 管理" className={"session-manager" + (mobilePreview ? " is-preview" : "")}>
    {mobilePreview && !preview && <header className="sm-header">
      <button className="sm-back" type="button" aria-label="返回管理列表" onClick={closePreview}><Icon name="back" />返回列表</button>
      <span className="sm-updated" role="status">{updated}</span>
      {refreshButton}
    </header>}
    {data.error ? <div className="sm-error" role="alert">{data.error}{loaded && " 当前显示上次读取的列表。"}
      <button type="button" disabled={data.loading} onClick={refreshAll}>重试</button>
    </div> : data.missing.length > 0 && <div className="sm-error" role="status">{data.missing.map(item => supplementalLabels[item]).join("、")}暂时不可用</div>}
    <div className={"sm-layout" + (activeTab ? " has-inspector" : "")}>
      <section className="sm-sidebar" aria-label="Session 列表">
        <div className="sm-tools">
          <div className="sm-controls">
            <label className="sm-find"><Icon name="search" />
              <input type="search" aria-label="搜索项目、会话、目录或分支" title="搜索项目、会话、目录或分支" placeholder="搜索会话"
                value={query} onChange={event => filter({ query: event.currentTarget.value })} />
            </label>
            <label className="sm-sort" title={sort === "recent" ? "最近打开" : "常用优先"}><Icon name="sort" />
              <select aria-label="会话排序" value={sort} onChange={event => filter({ sort: event.currentTarget.value as SessionSort })}>
                <option value="recent">最近打开</option>
                <option value="frequent">常用优先</option>
              </select>
            </label>
            {refreshButton}
          </div>
          <div className="sm-filters" role="group" aria-label="会话状态">
            {(Object.keys(statusLabels) as SessionFilter[]).map(state =>
              <button type="button" key={state} aria-pressed={status === state} onClick={() => filter({ status: state })}>
                {statusLabels[state]}<span>{!loaded ? "–" : state === "attention" ? attentionCount : counts[state]}</span>
              </button>)}
          </div>
        </div>
        <div className="sm-list" ref={listRef} aria-busy={data.loading}>
          {!loaded && data.loading && <p className="sm-empty" role="status">正在读取会话…</p>}
          {loaded && <div className="sm-counts" role="status">
            <div>{needsMe ? loadingAttention ? "正在读取待办…" : countLabel
              : groups.length + " 个分组 · " + counts[status] + " 个会话"}</div>
            <span className="sm-updated">{updated}</span>
            {needsMe && !loadingAttention && attention.notice && <span className="sm-partial">{attention.notice}。仅显示已核实的待办。</span>}
          </div>}
          {loaded && needsMe && <RequestList requests={attention.requests} />}
          {loaded && !groups.length && (!needsMe || (!loadingAttention && !attention.requests.length && !attention.notice)) && <div className="sm-empty" role="status">
            <p>{query.trim() ? "当前分类没有匹配的会话" : needsMe ? "暂无需要处理的事项" : "暂无" + statusLabels[status] + "的会话"}</p>
            {query.trim() && <button type="button" onClick={() => filter({ query: "" })}>清空搜索</button>}
          </div>}
          {groups.map(({ project, sessions }) => {
            const root = status + ":" + (project?.root ?? "");
            const expanded = !folded.includes(root);
            return <section className="sm-group" key={root}>
              <button type="button" className="sm-folder" aria-expanded={expanded}
                onClick={() => {
                  const next = expanded ? [...folded, root] : folded.filter(item => item !== root);
                  setView(previous => ({ ...previous, [searching ? "searchCollapsed" : "collapsed"]: next }));
                }}>
                <Icon name="expand" /><Icon name="folder" />
                <span>{project?.name ?? "未归类"}</span><small>{sessions.length}</small>
              </button>
              {expanded && sessions.map(session => {
                const id = sessionKey(session);
                const issue = attention.issues.get(id);
                const description = session.workspaceBranch || session.cwd || session.id;
                return <div className={"sm-row" + (session === preview ? " is-selected" : "")} key={id}>
                  <button type="button" className="sm-pick" aria-pressed={session === preview} onClick={() => show(session)}>
                    <span className="sm-row-title">
                      <strong title={session.name}>{session.name}</strong>
                      {issue && <IssueBadge issue={issue} />}
                      <small title={session.lastOpenedAt ? "上次打开 " + dateLabel(session.lastOpenedAt) : "没有打开记录"}>
                        {sort === "frequent" ? session.openCount + " 次" : lastOpened(session.lastOpenedAt, data.loadedAt!)}
                      </small>
                    </span>
                    <span className="sm-detail-line" title={description}>
                      {session.workspaceBranch && <Icon name="branch" />}
                      <span className={session.workspaceBranch ? undefined : "sm-path"}><bdi dir="ltr">{description}</bdi></span>
                    </span>
                  </button>
                  {sessionDestination(session) && <button type="button" className="sm-direct"
                    title="在 Tmux 中打开" aria-label={"在 Tmux 中打开「" + session.name + "」"} disabled={!!data.error}
                    onClick={() => open(session)}><Icon name="arrow" /></button>}
                </div>;
              })}
            </section>;
          })}
        </div>
      </section>
      <section className="sm-details" aria-label="Session 详情" key={preview ? sessionKey(preview) + ":" + mobilePreview + ":" + startInChat : ""}>
        {preview ? <Overview visible={visible} startInChat={startInChat} session={preview} project={group?.project?.name ?? "未归类"}
          tab={activeTab} inspect={tab => tab === activeTab ? closeInspector() : setInspector({ id: sessionKey(preview), tab, locationKey: location.key })}
          back={mobilePreview && width <= 760 ? closePreview : undefined}
          list={{ refresh: refreshAll, busy: data.loading, updated }}
          account={resolveCodexHomeLabel(preview.codexHomeId, data.homes)}
          issue={attention.issues.get(sessionKey(preview))} refresh={refresh}
          submission={data.activity?.submissions.get(sessionKey(preview))}
          submissionHint={data.missing.includes("activity") ? "最近提交暂时不可用"
            : !data.activity ? "正在读取最近提交…" : data.activity.limited ? "当前后端仅提供最近 4 个会话摘要。" : "暂无提交记录。"}
          onOpen={() => open(preview)} stale={!!data.error} />
          : <div className="sm-empty">{emptyDetails()}</div>}
      </section>
      {preview && activeTab && <SessionInspector key={"inspector:" + sessionKey(preview)} session={preview} tab={activeTab} close={closeInspector} />}
    </div>
  </main>;
}
