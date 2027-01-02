import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useMobileBack } from "../use-mobile-back.js";
import { ProjectTodoDialog } from "../ProjectTodos.js";
import { Icon, type IconName } from "./SessionIcon.js";
import { tools, type InspectorTab } from "./SessionInspector.js";
import { sessionDestination, sessionStatus, statusLabels, type Session } from "./model.js";

const modes = { chat: "对话", terminal: "终端", overview: "概览" };
export type SessionMode = keyof typeof modes;

interface Action {
  label: string;
  icon: IconName;
  run: () => void;
  disabled?: boolean;
  expanded?: boolean;
  title?: string;
}

export interface ReaderControls {
  status: string;
  tone: string;
  context: string;
  pane?: string;
  refresh: Action;
  primary?: Action;
  details?: Action;
  more: Action[];
  thread?: { title: string; to: string; manual: boolean };
}

export interface SessionToolbarProps {
  session: Session;
  project: string;
  mode: SessionMode;
  changeMode: (mode: SessionMode) => void;
  onOpen: () => void;
  back?: () => void;
  stale: boolean;
  inspect: (tab: InspectorTab) => void;
  tab?: InspectorTab;
  list: { refresh: () => void; busy: boolean; updated: string };
}

// Measure the detail pane itself: the inspector can occupy part of a wide window.
function useToolbarWidth() {
  const ref = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current!;
    const measure = () => setWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

function MoreActions({ items, reader, session, updated }: {
  items: Action[]; reader?: ReaderControls; session: Session; updated?: string;
}) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useMobileBack(open, close, 15, { restoreFocus: false });
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!host.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  return <div ref={host} className="sm-more" onKeyDown={event => {
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <button type="button" className="sm-icon-button" aria-label="更多会话操作" title="更多会话操作"
      ref={trigger} aria-controls={open ? id : undefined} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name="more" />
    </button>
    {open && <div className="sm-overflow" id={id} role="group" aria-label="会话操作">
      <div className="sm-overflow-info">
        <strong>{session.name}</strong>
        {reader?.context && <small>{reader.context}</small>}
        {reader?.thread && <small>{reader.thread.manual && "手选记录仅供查阅 · "}{reader.thread.title}</small>}
        {updated && <small>会话列表 · {updated}</small>}
      </div>
      {items.map(item => <button key={item.label} type="button" disabled={item.disabled} title={item.title}
        aria-expanded={item.expanded} onClick={() => { close(); item.run(); }}>
        <Icon name={item.icon} />{item.label}
      </button>)}
      {reader?.thread && <Link to={reader.thread.to} onClick={close}><Icon name="open" />历史详情</Link>}
    </div>}
  </div>;
}

type Toolbar = SessionToolbarProps & { reader?: ReaderControls };

export function toolbarItems({ session, stale, list, inspect, tab, onOpen, onTodos, back, reader }: Toolbar & { onTodos: () => void }, width: number) {
  const active = !stale && !!sessionDestination(session);
  const refreshList: Action = { icon: "refresh", label: "刷新会话列表", run: list.refresh, disabled: list.busy };
  const inspector = (key: InspectorTab, icon: IconName): Action => ({
    icon, label: tools[key], run: () => inspect(key), expanded: tab === key,
  });
  // Keep live controls first. Only the actions that fit are rendered inline.
  const actions: Action[] = active ? [
    ...(reader?.primary ? [reader.primary] : []),
    reader?.refresh ?? { ...refreshList, label: back ? refreshList.label : "刷新概览" },
    { icon: "open", label: "在 Tmux 中打开", run: onOpen },
    { icon: "todo", label: "项目待办", run: onTodos },
    inspector("files", "folder"), inspector("git", "branch"),
    ...(reader?.details ? [reader.details] : []),
  ] : [];
  const slots = width >= 720 ? 5 : width >= 580 ? 4 : width >= 460 ? 2 : width >= 360 ? 1 : 0;
  const more: Action[] = [
    ...actions.slice(slots),
    ...(reader?.more ?? []),
    ...(active ? [inspector("history", "history")] : []),
    ...(back && (!active || reader) ? [refreshList] : []),
  ];
  return { active, inline: actions.slice(0, slots), more };
}

export function SessionToolbar(props: Toolbar) {
  const { session, project, mode, changeMode, back, stale, list, reader } = props;
  const { ref, width } = useToolbarWidth();
  const [todosOpen, setTodosOpen] = useState(false);
  const { active, inline, more } = toolbarItems({ ...props, onTodos: () => setTodosOpen(true) }, width);
  const name = project === session.name ? session.name : project + " / " + session.name;
  const status = reader?.status ?? (stale ? "列表待刷新" : session.uncertain ? "恢复结果未知" : statusLabels[sessionStatus(session)]);
  const context = [reader?.context, project !== session.name ? project : "", session.workspaceBranch || (!reader && session.cwd)]
    .filter(Boolean).join(" · ");

  return <header className="sm-toolbar" ref={ref}>
    <div className="sm-identity">
      {back && <button type="button" className="sm-icon-button" aria-label="返回管理列表" title="返回管理列表" onClick={back}>
        <Icon name="back" />
      </button>}
      <div className="sm-toolbar-title">
        <h2 title={name}>{session.name}</h2>
        <div className="sm-toolbar-meta" title={[status, context, reader?.thread?.title].filter(Boolean).join(" · ")}>
          <span className={"sc-status is-" + (reader?.tone ?? "static")} role="status">{status}</span>
          {context && <span className="sm-context">{width < 510 && reader?.pane ? reader.pane : context}</span>}
        </div>
      </div>
    </div>
    {active && <div className="sm-mode-switch" role="group" aria-label="会话视图">
      {(Object.keys(modes) as SessionMode[]).map(key =>
        <button type="button" key={key} aria-label={modes[key]} title={modes[key]} aria-pressed={mode === key}
          onClick={() => changeMode(key)}>
          {width < 510 ? <Icon name={key === "chat" ? "message" : key} /> : modes[key]}
        </button>)}
    </div>}
    <div className="sm-quick-actions">
      {inline.map(item => <button key={item.label} type="button" className="sm-icon-button"
        aria-label={item.label} title={item.title ?? item.label} aria-expanded={item.expanded}
        disabled={item.disabled} onClick={item.run}><Icon name={item.icon} /></button>)}
      {!!more.length && <MoreActions key={mode} items={more} reader={reader} session={session} updated={back ? list.updated : undefined} />}
    </div>
    {active && todosOpen && <ProjectTodoDialog key={session.id + ":" + session.createdAt}
      session={session} onClose={() => setTodosOpen(false)} />}
  </header>;
}
