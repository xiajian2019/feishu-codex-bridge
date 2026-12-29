import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { getJson } from "../api.js";
import { useMobileBack } from "../use-mobile-back.js";
import { Icon } from "./SessionIcon.js";
import { deliveryLabels, type Session, type Submission } from "./model.js";

const FilePreview = lazy(() => import("../TmuxFilePreview.js").then(module => ({ default: module.TmuxFilePreview })));
export const tools = { history: "操作历史", git: "Git 变更", files: "文件" };
export type InspectorTab = keyof typeof tools;

const operations = { task_submit: "提交任务", terminal_command: "终端输入", shortcut: "快捷键", control_sequence: "控制按键" };
interface HistoryData {
  total: number;
  items: Array<{ id: string; type: keyof typeof operations; at: string; status: Submission["status"]; text: string | null }>;
}
const gitStatus = { modified: "修改", added: "新增", deleted: "删除", renamed: "重命名", copied: "复制", untracked: "未跟踪" };
interface GitData {
  branch: string | null;
  files: Array<{ path: string; oldPath: string | null; status: keyof typeof gitStatus }>;
  patch: string;
  patchTruncated: boolean;
}
interface FileList {
  session: { id: string; createdAt: number };
  path: string;
  root: string;
  entries: Array<{ name: string; type: "directory" | "file" }>;
  truncated: boolean;
}

function useInspection<T>(session: Session, suffix: string) {
  const [response, setResponse] = useState<{ url: string; data?: T; error?: string }>();
  const url = "/tmux-dashboard/api/sessions/" + encodeURIComponent(session.id) + "/" + suffix;
  useEffect(() => {
    const controller = new AbortController();
    void getJson<T>(url, {
      signal: controller.signal, cache: "no-store", headers: { "X-Bridge-Session-Created-At": String(session.createdAt) },
    }).then(data => {
      if (!controller.signal.aborted) setResponse({ url, data });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResponse({ url, error: error instanceof Error ? error.message : "读取失败，请刷新。" });
    });
    return () => controller.abort();
  }, [url, session.createdAt]);
  return response?.url === url ? response : null;
}

function Feedback({ error }: { error?: string }) {
  return <p className={error ? "sm-error" : "sm-empty"} role={error ? "alert" : "status"}>{error || "正在读取…"}</p>;
}

function History({ session }: { session: Session }) {
  const result = useInspection<HistoryData>(session, "operation-summary");
  const data = result?.data;
  if (!data) return <Feedback error={result?.error} />;
  if (!data.items.length) return <p className="sm-empty">此会话暂无操作记录。</p>;
  return <>
    {data.total > data.items.length && <small>最近 {data.items.length} 条，共 {data.total} 条记录</small>}
    <ol>{data.items.map(item => <li key={item.id}>
      <small><time dateTime={item.at}>{new Date(item.at).toLocaleString("zh-CN")}</time> · {deliveryLabels[item.status]}</small>
      <p>{item.text || operations[item.type]}</p>
    </li>)}</ol>
  </>;
}

function GitChanges({ session }: { session: Session }) {
  const result = useInspection<GitData>(session, "git-changes");
  const data = result?.data;
  if (!data) return <Feedback error={result?.error} />;
  return <>
    <small>{data.branch ?? "分离的 HEAD"} · 工作区 {data.files.length} 个文件有变更</small>
    <ul>{data.files.map(file => <li className="sm-change" key={file.path}>
      <b>{gitStatus[file.status]}</b><code>{file.oldPath && file.oldPath + " → "}{file.path}</code>
    </li>)}</ul>
    {data.patch && <details>
      <summary>查看工作区差异</summary>
      <pre>{data.patch}</pre>
    </details>}
    {data.patchTruncated && <p>差异过长，当前仅显示部分内容。</p>}
  </>;
}

function Files({ session }: { session: Session }) {
  const [folder, setFolder] = useState<{ path: string; root?: string }>({ path: "" });
  const [preview, setPreview] = useState<{ path: string }>();
  const query = new URLSearchParams({ path: folder.path });
  if (folder.root) query.set("expectedRoot", folder.root);
  const result = useInspection<FileList>(session, "files?" + query);
  const data = result?.data;
  if (!data) return <Feedback error={result?.error} />;
  if (data.session.id !== session.id || data.session.createdAt !== session.createdAt || (folder.root && data.root !== folder.root)) {
    return <Feedback error="会话或目录已变化，请刷新后重新打开。" />;
  }
  return <>
    <small>{data.root}{data.path && "/" + data.path}</small>
    {data.path && <button type="button" onClick={() => setFolder({ path: data.path.split("/").slice(0, -1).join("/"), root: data.root })}>
      ↑ 上一级
    </button>}
    {!data.entries.length && <p className="sm-empty">当前目录为空。</p>}
    {data.entries.map(entry => {
      const path = data.path ? data.path + "/" + entry.name : entry.name;
      const directory = entry.type === "directory";
      return <button className="sm-file" type="button" key={entry.name} onClick={() => directory
        ? setFolder({ path, root: data.root }) : setPreview({ path })}>
        <span>{entry.name}</span><small>{directory ? "目录 ›" : "预览"}</small>
      </button>;
    })}
    {data.truncated && <p>当前仅展示部分目录项。</p>}
    {preview && <Suspense fallback={<Feedback />}><FilePreview sessionId={session.id} createdAt={session.createdAt}
      root={data.root} initial={preview} onClose={() => setPreview(undefined)} /></Suspense>}
  </>;
}

export function SessionInspector({ session, tab, close }: { session: Session; tab: InspectorTab; close: () => void }) {
  const [reload, setReload] = useState(0);
  const closeButton = useRef<HTMLButtonElement>(null);
  useMobileBack(true, close, 20);
  useEffect(() => { closeButton.current?.focus({ preventScroll: true }); }, [tab]);
  return <aside className="sm-inspector" aria-label={tools[tab]} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) close();
  }}>
    <header>
      <div><h3>{tools[tab]}</h3><small>{session.name}</small></div>
      <button type="button" className="sm-icon-button" aria-label="刷新" title={"刷新" + tools[tab]}
        onClick={() => setReload(n => n + 1)}><Icon name="refresh" /></button>
      <button type="button" className="sm-icon-button" ref={closeButton} aria-label="关闭"
        title={"关闭" + tools[tab]} onClick={close}><Icon name="close" /></button>
    </header>
    <div key={tab + reload} className="sm-inspect-content">
      {tab === "history" ? <History session={session} />
        : tab === "git" ? <GitChanges session={session} /> : <Files session={session} />}
    </div>
  </aside>;
}
