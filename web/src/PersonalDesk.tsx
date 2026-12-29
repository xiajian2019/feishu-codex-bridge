import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, NavLink, Outlet } from "react-router";
import { bridgeFeatureUnavailable } from "./client-capabilities.js";
import { MOBILE_RESUME_EVENT } from "./mobile-runtime.js";
import { requestTmuxSessions } from "./tmux-session-request.js";
import type {
  PersonalAccount, PersonalAnswer, PersonalItem, PersonalPreview, PersonalRule, PersonalState, PersonalView, RuleDraft,
} from "../../src/personal-types.js";
import { getActionToken } from "./api.js";
import { readBridgeJson } from "./bridge-json.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_EVENT } from "./local-draft-scope.js";
import { useMobileBack } from "./use-mobile-back.js";
import { ReminderOptIn } from "./PersonalReminders.js";
import { SESSION_MANAGER_PATH, useSessionManagerEnabled } from "./session-manager/trial.js";
import "./personal.css";

const paths = {
  add: "M12 5v14M5 12h14", close: "M6 6l12 12M18 6L6 18", right: "m9 5 7 7-7 7",
  search: "M18 10a7 7 0 1 0-14 0 7 7 0 0 0 14 0m-2 5 5 6",
  sync: "M20 5v5h-5M4 19v-5h5M5 9a8 8 0 0 1 15 1M4 14a8 8 0 0 0 15 1",
  sliders: "M3 6h5m4 0h9M3 12h11m4 0h3M3 18h5m4 0h9M12 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M12 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  sparkle: "M10 3q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6",
  mail: "M3 5h18v14H3zM3 6l9 7 9-7", check: "M20 12a8 8 0 1 1-3-6M8 11l4 4 9-10",
  terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
  sessions: "M3 4h18v16H3zM10 4v16M6 9h1M6 13h1M13 9l3 3-3 3",
  share: "M9 5H4v15h15v-5M9 14c0-5 3-7 11-7m-4-4 4 4-4 4",
  apps: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  code: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16", send: "M12 20V4m-7 7 7-7 7 7",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" fill="none" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

const states = { open: "待我处理", waiting: "等对方", later: "稍后", info: "仅供参考", done: "已完成" };
const tabs = { today: "今日", ...states, all: "全部" };
const providers = { gmail: "Gmail", qq: "QQ 邮箱", exmail: "腾讯企业邮", local: "个人记录" };
const format = (at: number) => new Date(at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const inputDate = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
type Post = <T = object>(data: object, message?: string) => Promise<T | undefined>;
type Tools = { post: Post; busy: boolean; view: PersonalView };
function subscribe(fn: () => void) {
  window.addEventListener(LOCAL_DRAFT_SCOPE_EVENT, fn);
  return () => window.removeEventListener(LOCAL_DRAFT_SCOPE_EVENT, fn);
}

export function PersonalSections() {
  const showManager = useSessionManagerEnabled();
  return <>
    <nav className="page-main pd-sections" aria-label="工作台分区">
      <NavLink to="/personal" end><Icon name="terminal" />工作台概览</NavLink>
      {showManager && <NavLink to={SESSION_MANAGER_PATH} end className="pd-manager"><Icon name="sessions" />Session 管理（试用）</NavLink>}
      <NavLink to="/shared-space" end><Icon name="share" />共享空间</NavLink>
      <NavLink to="/system-management/apps" end><Icon name="apps" />App 管理</NavLink>
    </nav>
    <Outlet />
  </>;
}

type RecentSessions = {
  total: number;
  sessions: {
    id: string; name: string; createdAt: number;
    submission: { text: string; at: string; status: "sending" | "sent" | "confirmed" | "failed" | "unconfirmed" } | null;
  }[];
};
const delivery = { sending: "提交中", sent: "", confirmed: "", failed: "提交失败", unconfirmed: "送达未知" };

function RecentTmux({ refresh }: { refresh: number }) {
  const [recent, setRecent] = useState<RecentSessions>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const disabled = bridgeFeatureUnavailable("tmux");
  useEffect(() => {
    if (disabled) return;
    let controller: AbortController | undefined;
    const load = () => {
      if (document.hidden || controller) return;
      const request = controller = new AbortController();
      setBusy(true);
      void requestTmuxSessions("/tmux-dashboard/api/recent-sessions", { signal: request.signal })
        .then(({ rawResponse }) => {
          if (request.signal.aborted) return;
          const data = JSON.parse(rawResponse) as RecentSessions;
          if (!Array.isArray(data.sessions)) throw new Error();
          setRecent(data);
          setError("");
        })
        .catch(() => {
          if (!request.signal.aborted) {
            setRecent(undefined);
            setError("暂时无法读取 Tmux 会话，请刷新重试。");
          }
        })
        .finally(() => {
          if (controller === request) { controller = undefined; setBusy(false); }
        });
    };
    const stop = () => { controller?.abort(); controller = undefined; };
    const visibility = () => document.hidden ? stop() : load();
    load();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", load);
    window.addEventListener(MOBILE_RESUME_EVENT, load);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", load);
      window.removeEventListener(MOBILE_RESUME_EVENT, load);
    };
  }, [disabled, refresh]);

  return <section className="pd-card pd-tmux" aria-labelledby="pd-tmux-title" aria-busy={busy}>
    <header className="pd-between">
      <h2 id="pd-tmux-title"><Icon name="terminal" />Tmux {recent && <small>{recent.total} 个会话</small>}</h2>
      <div className="pd-line"><Link to="/tmux-dashboard/history">会话历史</Link><Link to="/tmux-dashboard">全部会话 <Icon name="right" /></Link></div>
    </header>
    {recent?.sessions.length ? <div className="pd-sessions">
      {recent.sessions.map(({ id, name, createdAt, submission }) =>
        <Link key={id + ":" + createdAt} className="pd-session" to={"/tmux-dashboard?session=" + encodeURIComponent(id)}
          state={{ personalSession: { id, createdAt } }}>
          <span className="pd-session-top"><strong>{name}</strong>
            {submission && <time dateTime={submission.at}>{format(Date.parse(submission.at))}</time>}<Icon name="right" /></span>
          <span className="pd-session-description">{submission && delivery[submission.status] && <b>{delivery[submission.status]} · </b>}
            {submission?.text || "暂无提交记录"}</span>
        </Link>)}
    </div> : <p role="status">{disabled || error || (busy || !recent ? "正在读取会话…" : "当前没有活跃会话，可前往 Tmux 新建会话。")}</p>}
  </section>;
}

export default function PersonalDesk() {
  const scope = useSyncExternalStore(subscribe, getLocalDraftScope);
  return scope ? <Desk key={scope} scope={scope} /> : <main className="page-main">正在核验设备…</main>;
}

function Desk({ scope }: { scope: string }) {
  const [view, setView] = useState<PersonalView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState("");
  const [tab, setTab] = useState<keyof typeof tabs>("today");
  const [search, setSearch] = useState("");
  const [panel, setPanel] = useState("");
  const [title, setTitle] = useState("");
  const [limit, setLimit] = useState(40);
  const [sessionRefresh, setSessionRefresh] = useState(0);
  const [tasksOpen, setTasksOpen] = useState(false);
  const sequence = useRef(0), working = useRef(false);
  const load = useCallback(async () => {
    const n = ++sequence.current;
    try {
      const res = await fetch(tasksOpen ? "/api/personal" : "/api/personal?includeTasks=0", { cache: "no-store" });
      const data = await readBridgeJson<PersonalView & { error?: string }>(res);
      if (scope !== getLocalDraftScope() || n !== sequence.current) return;
      if (!res.ok) { setView(undefined); throw new Error(data.error || "无法访问工作台。"); }
      setView(data);
    } catch (e) {
      if (n === sequence.current) setError(e instanceof Error ? e.message : "工作台连接失败。");
    }
  }, [scope, tasksOpen]);
  useEffect(() => {
    void load();
    const update = () => { if (document.visibilityState === "visible" && !working.current) void load(); };
    const timer = window.setInterval(update, 30_000);
    document.addEventListener("visibilitychange", update);
    return () => { sequence.current++; clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [load]);
  const open = (next: string) => { setPanel(next); setNotice(""); setError(""); };
  const post: Post = async <T,>(data: object, message?: string) => {
    if (working.current) return;
    working.current = true; setBusy(true); setError(""); setNotice("");
    sequence.current++;
    try {
      const token = await getActionToken();
      if (scope !== getLocalDraftScope()) return;
      const res = await fetch("/api/personal", { method: "POST", cache: "no-store", body: JSON.stringify(data),
        headers: { "Content-Type": "application/json", "X-Bridge-Action-Token": token } });
      const body = await readBridgeJson<T & { error?: string }>(res);
      if (scope !== getLocalDraftScope()) return;
      if (!res.ok) throw new Error(body?.error || "操作未完成。");
      if (message) setNotice(message);
      return body;
    } catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试。"); }
    finally {
      if (scope === getLocalDraftScope()) await load();
      working.current = false; setBusy(false);
    }
  };
  const selected = view?.items.find(i => i.id === panel);
  const settings = panel === "settings" || panel === "connect";
  useEffect(() => {
    if (view && panel && !settings && panel !== "new" && !selected) setPanel("");
    if (view && filter && filter !== "mail" && !view.accounts.some(a => a.id === filter)) setFilter("");
  }, [view, panel, settings, selected, filter]);
  const feedback = error || notice || busy ? <div className={"pd-status" + (error ? " bad" : "")} role="status">
    {error || (busy ? "正在处理…" : notice)}</div> : null;
  const tools = { post, busy, view: view! };
  const account = view?.accounts.find(a => filter === a.id);
  const items = (view?.items ?? []).filter(i => (!filter || filter === i.account || (filter === "mail" && i.messages.length)) &&
    [i.title, i.sender, i.note, i.summary, i.label, i.category, ...i.messages.map(m => m.subject)].join(" ").toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a,b) => Number(!!b.remind && b.remind <= Date.now()) - Number(!!a.remind && a.remind <= Date.now()) || b.updated - a.updated);
  const shown = items.filter(i => tab === "today" ? i.state === "open" || (i.state === "info" && i.updated > Date.now() - 86400000) :
    tab === "all" || i.state === tab);
  const actions = items.filter(i => i.state === "open").length;
  const waiting = items.filter(i => i.state === "waiting").length;
  const sources = view?.accounts ?? [];
  const pick = (value: string) => { setFilter(value); setLimit(40); setTab(value ? "all" : "today"); };
  const askSource = account ?? sources.find(a => a.home && a.owner && !a.paused && shown.some(i => i.account === a.id));
  const active = view?.accounts.find(a => a.id === selected?.account);
  const refresh = async () => {
    setSessionRefresh(n => n + 1);
    setError(""); setNotice("");
    const mail = sources.filter(a => a.provider !== "local" && !a.paused && a.owner && (!account || account.id === a.id));
    if (!mail.length) await load();
    for (const source of mail) await post({ op: "sync", account: source.id });
  };
  return <main className="page-main pd">
    <header className="pd-heading">
      <div><h1>工作台</h1><small>{new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" })}</small></div>
      <div className="pd-line">
        <button aria-label="刷新会话和工作台并同步邮箱" title="刷新会话和工作台并同步邮箱" disabled={busy} onClick={() => void refresh()}><Icon name="sync" /></button>
        <button disabled={!view} onClick={() => open("settings")}><Icon name="sliders" />设置</button>
        <button className="pd-primary" disabled={!view} onClick={() => open("new")}><Icon name="add" />新建跟进</button>
      </div>
    </header>
    <RecentTmux refresh={sessionRefresh} />
    {(!panel || !view) && feedback}
    {!view && !error && <p role="status">正在读取工作台…</p>}
    {view && <div className="pd-grid">
      <section className="pd-feed">
        <div className="pd-card pd-hero">
          <div className="pd-line"><Icon name="sparkle" /><strong>{actions ? "有 " + actions + " 件事待你处理" : "目前没有待处理事项"}</strong>
            {waiting > 0 && <button className="pd-link" onClick={() => setTab("waiting")}>{waiting} 件在等回复</button>}</div>
          {sources.filter(a => a.error || a.paused).map(a => <p key={a.id} className="pd-warn">{a.address} · {a.paused ? "同步已暂停" : a.error}</p>)}
          {sources.filter(a => a.brief && (!filter || a.id === filter || (filter === "mail" && a.provider !== "local"))).map(a =>
            <div key={a.id}><b>{a.address} · 简报</b><p>{a.brief}</p><Citations ids={a.citations} view={view} open={open} /></div>)}
          <Ask key={JSON.stringify([askSource?.id, filter, tab, askSource?.home, search])} {...tools} source={askSource}
            items={shown} open={open} />
        </div>
        <div className="pd-card pd-list">
          <div className="pd-controls">
            <select aria-label="按来源筛选" value={filter} onChange={e => pick(e.target.value)}>
              <option value="">全部来源</option><option value="mail">所有邮件</option>
              {sources.map(a => <option key={a.id} value={a.id}>{a.address}</option>)}
            </select>
            <label className="pd-search"><Icon name="search" /><input placeholder="搜索主题、发件人或标签" value={search}
              onChange={e => { setSearch(e.target.value); setTab("all"); setLimit(40); }} /></label>
          </div>
          <div className="pd-tabs">{(Object.keys(tabs) as (keyof typeof tabs)[]).map(key =>
            <button key={key} aria-pressed={key === tab} onClick={() => { setTab(key); setLimit(40); }}>{tabs[key]}</button>)}</div>
          {shown.slice(0,limit).map(i => <button className="pd-row" key={i.id} onClick={() => open(i.id)}>
            <span className={"pd-icon " + i.state}><Icon name={i.messages.length ? "mail" : "check"} /></span>
            <span className="pd-copy"><strong>{i.title}</strong>
              <small>{i.sender || "个人记录"}{i.messages.length > 1 && " · " + i.messages.length + " 封"}{i.note || i.summary ? " · " + (i.note || i.summary) : ""}</small>
              {(i.label || i.due || i.remind) && <span className="pd-meta">{i.label && <b>{i.label}</b>}{i.due && " 截止 " + i.due}
                {i.remind && (i.remind <= Date.now() ? " 提醒已到 " : " 提醒 ") + format(i.remind)}</span>}</span>
            <span className="pd-side"><span>{states[i.state]}</span><small>{format(i.updated)}</small></span>
          </button>)}
          {shown.length > limit && <button className="pd-link" onClick={() => setLimit(limit + 40)}>显示更多</button>}
          {!shown.length && <div className="pd-empty"><span className="pd-icon"><Icon name={sources.length ? "check" : "mail"} /></span>
            <strong>{sources.length ? "这里暂时没有事项" : "从一件要跟进的事开始"}</strong>
            <small>{sources.length ? "换个状态或来源看看。" : "记录待办，或连接邮箱，把多封往来整理成一件事。"}</small>
            <button onClick={() => open(sources.length ? "new" : "connect")}>{sources.length ? "新建跟进" : "连接邮箱"}<Icon name="right" /></button>
          </div>}
        </div>
      </section>
      <aside className="pd-rail">
        <section className="pd-card"><div className="pd-between"><h2>我的来源</h2>
          <button className="pd-link" onClick={() => open("connect")}><Icon name="add" />连接邮箱</button></div>
          {sources.map(a => <button className="pd-source" key={a.id} onClick={() => pick(a.id)}>
            <span className={"pd-dot" + (a.error || a.paused ? " off" : "")} />
            <span className="pd-copy"><strong>{a.address}</strong><small>{providers[a.provider]} · {a.paused ? "暂停" : a.provider === "local" ?
              "仅 Bridge" : a.lastSync ? format(a.lastSync) : "等待同步"}</small></span><Icon name="right" /></button>)}
          {!sources.length && <p>支持 Gmail、QQ 邮箱和腾讯企业邮。默认只读，保留原邮箱未读状态。</p>}
        </section>
        <details className="pd-card pd-tasks" open={tasksOpen} onToggle={e => setTasksOpen(e.currentTarget.open)}>
          <summary>任务面板</summary>
          <Link to="/tasks">查看全部任务 ↗</Link>
          {view.tasks.map(t => <Link className="pd-source" key={t.id} to={"/tasks/desk/" + encodeURIComponent(t.id)}>
            <Icon name="code" /><span className="pd-copy"><strong>{t.title}</strong><small>{t.project} · {({ FAILED: "失败", RUNNING: "运行中", WAITING_REVIEW: "待验收", BLOCKED_CONFIG: "配置阻塞" } as Record<string,string>)[t.state]}</small></span></Link>)}
          {!view.tasks.length && <p>暂无运行中或需关注的开发任务。</p>}
        </details>
      </aside>
    </div>}
    {view && (settings || selected || panel === "new") && <Drawer title={settings ? "工作台设置" : selected ? "跟进详情" : "新建跟进"} close={() => open("")}>
      {feedback}
      {settings ? <Settings {...tools} startConnect={panel === "connect"} initial={account?.id} /> :
       selected && active ? <Detail key={selected.id} {...tools} source={active} item={selected} open={open} /> :
       <form className="pd-stack" onSubmit={async e => {
         e.preventDefault(); const result = await post<{ id: string }>({ op: "create", title });
         if (result) { setTitle(""); setSearch(""); pick(""); open(result.id); }
       }}><label>跟进事项<input autoFocus required maxLength={240} placeholder="例如，周四前确认联调时间" value={title} onChange={e => setTitle(e.target.value)} /></label>
         <button disabled={busy || !title.trim()} className="pd-primary">创建并设置提醒</button></form>}
    </Drawer>}
  </main>;
}

function Drawer({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useMobileBack(true, close);
  useEffect(() => { const el = ref.current!; el.showModal(); return () => el.close(); }, []);
  return <dialog aria-label={title} className="pd-drawer" ref={ref} onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === ref.current) close(); }}>
    <div><header className="pd-between"><h2>{title}</h2><button aria-label="关闭" onClick={close}><Icon name="close" /></button></header>
      {children}</div></dialog>;
}

function Citations({ ids, view, open }: { ids: string[]; view: PersonalView; open: (id: string) => void }) {
  return <div className="pd-line">{view.items.filter(i => ids.includes(i.id)).map(i =>
    <button className="pd-link" key={i.id} onClick={() => open(i.id)}>↗ {i.title}</button>)}</div>;
}

function Ask({ source, post, busy, items, open, view }: Tools & { source?: PersonalAccount; items: PersonalItem[]; open(id: string): void }) {
  const [q, setQ] = useState("");
  const [answer, setAnswer] = useState<PersonalAnswer>();
  const ids = items.filter(i => i.account === source?.id).slice(0, 20).map(i => i.id);
  const enabled = !!source?.owner && !!source.home && !source.paused;
  async function analyze(mode: "ask" | "brief" | "classify") {
    if (!source) return;
    const value = await post<PersonalAnswer>({ op: "analyze", account: source.id, mode,
      items: ids.slice(0, mode === "classify" ? 8 : 20),
      question: mode !== "ask" ? "" : (answer ? "上次回答 " + answer.answer.slice(0, 1400) + "\n本次问题 " : "") + q });
    if (value && mode === "ask") { setQ(""); setAnswer(value); }
  }
  return <div className="pd-ask">
    <form onSubmit={e => { e.preventDefault(); if (enabled && q.trim() && ids.length) void analyze("ask"); }}>
      <input aria-label="问 Codex" placeholder={enabled ? (answer ? "继续追问…" : "问 Codex，哪些事需要我跟进？") :
        "在设置中为来源启用 Codex"} disabled={!enabled} maxLength={900} value={q} onChange={e => setQ(e.target.value)} />
      {enabled ? <button className="pd-primary" aria-label="提问" disabled={!q.trim() || !ids.length || busy}><Icon name="send" /></button> :
       <button type="button" className="pd-link" onClick={() => open("settings")}>设置</button>}
    </form>
    {enabled && <div className="pd-between"><small>{source.address} · 当前 {ids.length} 项</small>
      <button className="pd-link" disabled={busy || !ids.length} onClick={() => void analyze(items.length === 1 ? "classify" : "brief")}>
        {items.length === 1 ? "分析事项" : "生成简报"}</button></div>}
    {answer && enabled && <section><p>{answer.answer}</p><Citations ids={answer.citations} view={view} open={open} />
      <button className="pd-link" onClick={() => setAnswer(undefined)}>清除对话</button></section>}
  </div>;
}

function Detail(props: Tools & { item: PersonalItem; source: PersonalAccount; open(id: string): void }) {
  const { item, post, busy, source, open } = props;
  const [note, setNote] = useState(item.note);
  const [state, setState] = useState<PersonalState>(item.state);
  const [remind, setRemind] = useState(item.remind ? inputDate(item.remind) : "");
  const [message, setMessage] = useState<{ id: string; text: string }>();
  const [version, setVersion] = useState(item.revision);
  const previous = useRef(item);
  useEffect(() => {
    const old = previous.current;
    if (old.revision === item.revision) return;
    previous.current = item;
    if (version === old.revision && note === old.note && state === old.state &&
      remind === (old.remind ? inputDate(old.remind) : "")) {
      setVersion(item.revision); setNote(item.note); setState(item.state);
      setRemind(item.remind ? inputDate(item.remind) : "");
    }
    if (message && !item.messages.some(m => m.id === message.id)) setMessage(undefined);
  }, [item, version, note, state, remind, message]);
  const save = async (next: PersonalState) => {
    const ok = await post({ op: "update", item: item.id, account: item.account, note, state: next, revision: version,
      remind: remind && next !== "done" ? new Date(remind).getTime() : null });
    if (ok) open("");
  };
  return <div className="pd-stack">
    <div><small>{source.address} · {format(item.updated)}</small><h3>{item.title}</h3></div>
    {item.summary && <div className="pd-block"><b>{item.category} · Codex</b><p>{item.summary}</p>{item.due && <small>建议截止时间 {item.due}</small>}</div>}
    <div className="pd-line">{(Object.keys(states) as PersonalState[]).map(s => <button key={s} aria-pressed={s === state}
      onClick={() => setState(s)}>{states[s]}</button>)}</div>
    <label>备注<textarea placeholder="记录待办和下一步…" maxLength={1500} value={note} onChange={e => setNote(e.target.value)} /></label>
    <label>提醒时间<input type="datetime-local" value={remind} disabled={state === "done"} onChange={e => setRemind(e.target.value)} /></label>
    <div className="pd-line"><button onClick={() => { setRemind(inputDate(Date.now() + 3600000)); setState("later"); }}>一小时后</button>
      <button onClick={() => { const d = new Date(); d.setDate(d.getDate()+1); d.setHours(9,0); setRemind(inputDate(+d)); setState("later"); }}>明早九点</button>
      <button className="pd-link" onClick={() => setRemind("")}>清除提醒</button></div>
    <small>到时回到「待我处理」。提醒不会改变原邮箱状态。</small>
    {version !== item.revision && <div className="pd-warn">内容有更新，请核对后再保存。
      <button onClick={() => { setVersion(item.revision); setState(item.state); setNote(item.note); setRemind(item.remind ? inputDate(item.remind) : ""); }}>载入最新状态</button></div>}
    <div className="pd-line"><button className="pd-primary" disabled={busy || version !== item.revision} onClick={() => void save(state)}>保存跟进</button>
      {state !== "done" && <button disabled={busy || version !== item.revision} onClick={() => void save("done")}><Icon name="check" />完成</button>}</div>
    {item.messages.length > 0 && <section><h3>往来邮件 · {item.messages.length}</h3>
      {item.messages.map(m => <div key={m.id}>
        <button className="pd-source" aria-label={(message?.id === m.id ? "收起原文 " : "读原文 ") + m.subject} disabled={busy || source.paused} onClick={async () => {
          if (message?.id === m.id) { setMessage(undefined); return; }
          const result = await post<{ text: string }>({ op: "read", account: item.account, item: item.id, message: m.id });
          if (result) setMessage({ id: m.id, text: result.text });
        }}><span className="pd-copy"><strong>{m.subject || "（无主题）"}</strong><small>{m.sender} · {format(m.at)}</small></span>
          {message?.id === m.id ? "收起" : "读原文"}</button>
        {message?.id === m.id && <p className="pd-body">{message.text}</p>}
      </div>)}</section>}
    {source.owner && source.home && <Ask {...props} items={[item]} />}
  </div>;
}

function Settings({ view, post, busy, startConnect, initial }: Tools & { startConnect: boolean; initial?: string }) {
  const [code, setCode] = useState("");
  const [id, setId] = useState(initial || "");
  const account = view.accounts.find(a => a.id === id) ?? view.accounts[0];
  return <div className="pd-stack">
    <ReminderOptIn />
    <details open={startConnect || !account}><summary>连接邮箱</summary><div className="pd-stack">
      <p>在 Bridge 所在 Mac 的项目目录运行以下命令，选择 Gmail、QQ 邮箱或腾讯企业邮。</p>
      <code>bun run personal:connect</code>
      <small>Gmail 需提供已启用 Gmail API 的桌面 OAuth 客户端 JSON。QQ 和企业邮在终端输入专用授权码，凭据保存在 Mac 钥匙串。</small>
      <label>一次性连接码<input type="password" autoComplete="off" placeholder="输入终端生成的连接码" maxLength={32} value={code} onChange={e => setCode(e.target.value.trim())}/></label>
      <button className="pd-primary" disabled={busy || code.length !== 32} onClick={async () => {
        const result = await post<{ account: string }>({ op: "connect", code }, "已连接，正在同步最近 7 天的邮件。");
        setCode(""); if (result) { setId(result.account); await post({ op: "sync", account: result.account }); }
      }}>连接并只读同步</button>
      <small>请勿在网页输入邮箱密码。连接后默认关闭 Codex 分析。</small>
    </div></details>
    {account ? <>
      <label>当前来源<select value={account.id} onChange={e => setId(e.target.value)}>
        {view.accounts.map(a => <option key={a.id} value={a.id}>{a.address}</option>)}</select></label>
      {account.owner ? <AccountSettings key={account.id} view={view} post={post} busy={busy} a={account} /> :
        <p>此设备可以查看该来源并管理跟进。请在原设备调整授权。</p>}
    </> : <small>也可以先新建个人跟进，再为它授权 Codex。</small>}
  </div>;
}

function AccountSettings({ a, ...tools }: Tools & { a: PersonalAccount }) {
  const { view, busy, post } = tools;
  const [home, setHome] = useState(a.home);
  const [auto, setAuto] = useState(a.auto);
  const [daily, setDaily] = useState(a.daily);
  const [reserve, setReserve] = useState(a.reserve);
  const [consent, setConsent] = useState(false);
  const [memory, setMemory] = useState(a.memory);
  const account = a.id;
  return <>
    <div className="pd-block"><b>{providers[a.provider]}</b> {a.folders.join("、")}
      <p>{a.error || (a.paused ? "已暂停" : a.lastSync ? "上次同步 " + format(a.lastSync) : a.provider === "local" ? "本地跟进记录" : "等待首次同步")}</p>
      <div className="pd-line">
        {a.provider !== "local" && <button disabled={busy || a.paused} onClick={() => void post({ op:"sync", account })}>立即同步</button>}
        <button disabled={busy} onClick={() => void post({ op:"pause", account, paused: !a.paused })}>{a.paused ? "恢复" : "暂停后台处理"}</button>
      </div>
    </div>
    <details><summary>Codex 分析与额度 · {a.home ? a.model : "未启用"}</summary><div className="pd-stack">
      <label>ChatGPT 登录账号<select value={home} onChange={e => { setConsent(false); setHome(e.target.value); }}>
        <option value="">关闭分析</option>{view.homes.map(h => <option key={h.id} value={h.id}>{h.label}</option>)}</select></label>
      {home && <>
        <label className="pd-check"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />自动整理新邮件，每个工作日上午生成变化简报</label>
        <label>每日后台运行上限（所有来源合计）<input type="number" min={1} max={100} value={daily} onChange={e => setDaily(+e.target.value)} /></label>
        <label>至少保留的额度（%）<input type="number" min={0} max={100} value={reserve} onChange={e => setReserve(+e.target.value)} /></label>
        <small>首次启用或更换账号和模型时，将用一封模拟邮件验证 CLI，消耗一次 Codex 用量。</small>
        <small>最近核验剩余 {a.remaining == null ? "未知" : a.remaining + "%"}。额度不足会暂停分析，继续同步和提醒。</small>
        <label className="pd-check"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />允许通过本机 Codex CLI 将此来源的邮件片段、备注和偏好发送给 Codex 服务分析，已确认符合账号政策。</label>
      </>}
      <button disabled={busy || (!!home && !consent)} className="pd-primary" onClick={async () => {
        if (await post({ op:"agent", account, home, auto, reserve, daily, consent }, "Codex 设置已保存。")) setConsent(false);
      }}>保存 Codex 设置</button>
    </div></details>
    {a.provider !== "local" && <Rules {...tools} a={a} />}
    <details><summary>记忆与偏好</summary><div className="pd-stack"><label>仅用于当前来源<textarea value={memory} maxLength={1500}
      placeholder="例如，优先提醒我项目评审和发版通知" onChange={e => setMemory(e.target.value)} /></label>
      <button disabled={busy} onClick={() => void post({ op:"memory", account, memory }, "已更新记忆。")}>保存偏好</button></div></details>
    <details><summary>设备授权</summary><div className="pd-stack"><small>仅授权所选配对设备阅读与管理跟进。</small>
      {!view.devices.length && <p>暂无其他在线授权设备。</p>}
      {view.devices.map(d => <label key={d.id} className="pd-check"><input type="checkbox" disabled={busy}
        checked={a.grants.includes(d.id)} onChange={e => {
          const grant = e.target.checked;
          if (!grant || confirm("允许 " + d.label + " 阅读此来源并管理跟进？")) void post({ op:"access", account, device: d.id, grant });
        }}/>{d.label} · {d.id.slice(-6)}</label>)}</div></details>
    <details><summary>运行记录</summary>{a.logs.map((l,i) => <p key={i}>{format(l.at)}　{l.text} {l.tokens != null && " · " + l.tokens + " tokens"}</p>)}</details>
    <button className="danger" disabled={busy} onClick={() => {
      if (confirm("移除此来源、跟进记录和本机凭据？原邮箱及其原生规则不受影响。")) void post({op:"disconnect", account, confirm:true});
    }}>移除来源与本地数据</button>
  </>;
}

const empty: RuleDraft = { sender: "", subject: "", except: "", label: "", archive: false };

function Rules({ a, view, post, busy }: Tools & { a: PersonalAccount }) {
  const [draft, setDraft] = useState(empty);
  const [question, setQ] = useState("");
  const [preview, setPreview] = useState<PersonalPreview>();
  const [hint, setHint] = useState("");
  const [native, setNative] = useState("");
  const account = a.id;
  const change = (next: RuleDraft) => { setDraft(next); setPreview(undefined); };
  const sample = view.items.filter(i => i.account === a.id).flatMap(i => i.messages.slice(0, 1));
  return <details><summary>整理规则 · {a.rules.length}</summary><div className="pd-stack">
    <small>只在 Bridge 给最新一封匹配的往来打标签。原邮箱的自动处理需要在邮箱端另外启用。</small>
    {a.rules.map(r => <section className="pd-block" key={r.id}>
      <b>{r.label} · {r.enabled ? "本地已启用" : "已暂停"}</b>
      <p>{[r.sender, r.subject, r.except && "排除 " + r.except].filter(Boolean).join(" / ")}</p>
      <div className="pd-line"><button disabled={busy} onClick={() => void post({ op:"toggle", account, ruleId:r.id, enabled:!r.enabled })}>{r.enabled ? "暂停" : "恢复"}</button>
        <button onClick={() => setNative(r.id)}>邮箱端设置</button>
        <button disabled={busy} onClick={() => { if (confirm("移除本地规则？邮箱端的规则仍须单独停用。")) void post({op:"remove", account, ruleId:r.id}); }}>移除</button>
      </div>
      {native === r.id && <NativeRule rule={r} gmail={a.provider === "gmail"} />}
    </section>)}
    {a.home && <><label>请 Codex 起草条件<input placeholder="例如，给来自某地址的周刊加待读标签" value={question} onChange={e => setQ(e.target.value)} /></label>
      <button disabled={busy || !question.trim()} onClick={async () => {
        const result = await post<PersonalAnswer>({ op: "analyze", account, mode: "rule", items: [], question });
        if (result?.draft) { change(result.draft); setHint(result.answer); }
      }}>生成草案</button><small>{hint}</small></>}
    {([["sender", "发件邮箱（精确匹配）"], ["subject", "主题包含"], ["except", "主题排除"], ["label", "标签名称"]] as const)
      .map(([key,name]) => <label key={key}>{name}<input value={draft[key]} onChange={e => change({ ...draft, [key]: e.target.value })} /></label>)}
    <label className="pd-check"><input type="checkbox" checked={draft.archive} onChange={e => change({ ...draft, archive:e.target.checked })} />在邮箱端设置说明中加入归档操作</label>
    <button disabled={busy} onClick={async () => setPreview(await post<PersonalPreview>({ op:"preview", account, rule:draft }))}>试跑规则</button>
    {preview && <><b>命中 {preview.matches.length} 封 · 冲突 {preview.conflicts.length} 封</b>
      {sample.filter(m => preview.matches.includes(m.id) || preview.conflicts.includes(m.id)).slice(0, 8)
        .map(m => <small key={m.id}>{preview.conflicts.includes(m.id) ? "冲突" : "命中"} · {m.subject}</small>)}
      <button className="pd-primary" disabled={busy || !!preview.conflicts.length} onClick={async () => {
        if (await post({ op:"install", account, rule:draft, fingerprint:preview.fingerprint }, "本地规则已启用，原邮箱没有改动。")) change(empty);
      }}>确认启用本地标签</button></>}
  </div></details>;
}

function NativeRule({ rule, gmail }: { rule: PersonalRule; gmail: boolean }) {
  const exportable = gmail && !rule.except && !!rule.sender && /^[\w.+-]+@[\w.-]+$/.test(rule.sender) &&
    /^[\p{L}\p{N} ._]+$/u.test(rule.label) && /^[\p{L}\p{N} ._]*$/u.test(rule.subject);
  function download() {
    if (!exportable) return;
    const props = [["from",rule.sender], ["subject",rule.subject], ["label",rule.label], ["shouldArchive",rule.archive ? "true" : ""]];
    const xml = '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:apps="http://schemas.google.com/apps/2006">' +
      '<title>Mail Filters</title><entry><category term="filter"/><title>Mail Filter</title><content/>' +
      props.filter(([,v]) => v).map(([k,v]) => '<apps:property name="' + k + '" value="' + v + '"/>').join("") + "</entry></feed>";
    const url = URL.createObjectURL(new Blob([xml], { type:"application/xml" }));
    const el = document.createElement("a"); el.href = url; el.download = "bridge-filter.xml"; el.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  return <div><p>{gmail ? "在 Gmail 的过滤器设置中" : "在邮箱网页的收信规则中"}核对上方条件，添加标签「{rule.label}」
    {rule.archive && (gmail ? "并跳过收件箱" : "并移至已同步的归档目录")}。只处理新邮件，保留未读状态。</p>
    {exportable && <button onClick={download}>导出 Gmail 过滤器草稿</button>}
    <p>邮箱匹配语义可能不同。启用前在邮箱端核对命中范围及例外，条件无法表达时请勿启用。暂停或删除本地规则不会停用邮箱规则。</p></div>;
}
