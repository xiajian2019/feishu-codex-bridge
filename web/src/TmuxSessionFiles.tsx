import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useNavigate, useParams } from "react-router";
import { getActionToken, getJson } from "./api.js";
import { useSystemNavigation } from "./WebNavigation.js";
import { downloadBridgeFile, isMobileApp } from "./mobile-runtime.js";
import { copyTextToClipboard, formatFileSize, responseError, sessionFilesUrl } from "./tmux-file-api.js";
import { TmuxFilePreview, FileForwardDialog, SessionFileActionIcon, type ForwardTarget } from "./TmuxFilePreview.js";
import { selectionAction, type PreviewTarget } from "./tmux-preview-path.js";
import { normalizeSessionPathInput, sessionPathName, sessionPathParent } from "./tmux-session-path.js";
import { useMobileBack } from "./use-mobile-back.js";

const FULL_DATE_FORMATTER = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const COMPACT_DATE_FORMATTER = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });

interface SessionFileEntry {
  name: string;
  type: "directory" | "file";
  size: number;
  modifiedAt: number;
}

interface SessionFileListing {
  session: { id: string; name: string; createdAt?: number };
  root: string;
  path: string;
  entries: SessionFileEntry[];
  truncated?: boolean;
}

type SessionFileToolbarAction = "back" | "refresh" | "upload";

function SessionFileToolbarIcon({ action }: { action: SessionFileToolbarAction }): ReactElement {
  if (action === "back") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 5-7 7 7 7M8 12h12" /></svg>;
  }
  if (action === "refresh") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v4h-4M4 17v-4h4" /><path d="M5.5 10a7 7 0 0 1 12-2L20 11M4 13l2.5 3a7 7 0 0 0 12-2" /></svg>;
  }
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4m0 0L8 8m4-4 4 4M4 16.5v3h16v-3" /></svg>;
}

function fileRelativePath(currentPath: string, name: string): string {
  return currentPath ? `${currentPath}/${name}` : name;
}

function lastPathPart(value: string): string {
  return value.split(/[\\/]+/).filter(Boolean).slice(-1)[0] ?? "";
}

function fuzzyFileNameMatch(fileName: string, query: string): boolean {
  const normalizedName = fileName.normalize("NFKC").toLocaleLowerCase();
  const normalizedQuery = query.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, "");
  if (!normalizedQuery || normalizedName.includes(normalizedQuery)) return true;
  let queryIndex = 0;
  const queryCharacters = Array.from(normalizedQuery);
  for (const character of Array.from(normalizedName)) {
    if (character === queryCharacters[queryIndex]) queryIndex += 1;
    if (queryIndex === queryCharacters.length) return true;
  }
  return false;
}

function formatModifiedAt(value: number): string {
  return FULL_DATE_FORMATTER.format(new Date(value));
}

function formatCompactModifiedAt(value: number): string {
  return COMPACT_DATE_FORMATTER.format(new Date(value));
}

export function TmuxSessionFiles(): ReactElement {
  const navigate = useNavigate();
  const { collapsed: navigationCollapsed } = useSystemNavigation();
  const { sessionId = "" } = useParams<{ sessionId: string }>();
  const [currentPath, setCurrentPath] = useState("");
  const [listing, setListing] = useState<SessionFileListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [pathNavigationBusy, setPathNavigationBusy] = useState(false);
  const pathRequest = useRef<AbortController | null>(null);
  const jumpListing = useRef<SessionFileListing | null>(null);
  const [filenameQuery, setFilenameQuery] = useState("");
  const [forwardTarget, setForwardTarget] = useState<ForwardTarget | null>(null);
  const closeForward = useCallback(() => setForwardTarget(null), []);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  useMobileBack(true, () => {
    if (currentPath) setCurrentPath(sessionPathParent(currentPath));
    else navigate(`/tmux-dashboard?session=${encodeURIComponent(sessionId)}`);
  }, 0, { escape: false, restoreFocus: false });

  useEffect(() => {
    setPreview(null);
    setForwardTarget(null);
    setListing(null);
  }, [sessionId]);

  useEffect(() => () => pathRequest.current?.abort(), [sessionId, currentPath]);

  useEffect(() => {
    const ready = jumpListing.current;
    jumpListing.current = null;
    if (ready?.session.id === sessionId && ready.path === currentPath) {
      setListing(ready);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void getJson<SessionFileListing>(sessionFilesUrl(sessionId, "list", currentPath), { signal: controller.signal })
      .then(setListing)
      .catch((requestError: unknown) => {
        if (!controller.signal.aborted) {
          setError(requestError instanceof Error ? requestError.message : "Could not read this directory.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [currentPath, refreshKey, sessionId]);

  const inputTarget = selectionAction(filenameQuery);
  const absoluteInput = filenameQuery.trim().startsWith("/") || (inputTarget?.type === "file" && inputTarget.target.path.startsWith("/"));
  const breadcrumbSegments = useMemo(() => currentPath.split("/").filter(Boolean), [currentPath]);
  const visibleEntries = useMemo(() => {
    const entries = listing?.entries ?? [];
    const query = filenameQuery.trim();
    return query && !absoluteInput ? entries.filter((entry) => fuzzyFileNameMatch(entry.name, query)) : entries;
  }, [filenameQuery, listing, absoluteInput]);
  const currentDirectoryName = currentPath.split("/").filter(Boolean).slice(-1)[0]
    || lastPathPart(listing?.root ?? "")
    || listing?.session.name
    || "Session files";
  const currentDirectoryPath = listing
    ? currentPath
      ? `${listing.root.replace(/[\\/]+$/, "")}/${currentPath}`
      : listing.root
    : "读取 session 工作目录…";

  const goBackToSession = (): void => {
    navigate(`/tmux-dashboard?session=${encodeURIComponent(sessionId)}`);
  };

  const openForwardDialog = (path: string, name: string): void => {
    setError("");
    setNotice("");
    if (!listing?.root) {
      setError("Session 目录不可用，请刷新后重试。");
      return;
    }
    const url = sessionFilesUrl(sessionId, "download", path) + "&expectedRoot=" + encodeURIComponent(listing.root);
    setForwardTarget({ path, name, downloadUrl: url });
  };

  const copyFileName = async (relativePath: string): Promise<void> => {
    setError("");
    setNotice("");
    try {
      await copyTextToClipboard(relativePath);
      setNotice(`已复制文件名：${relativePath}`);
    } catch (copyError) {
      setError(copyError instanceof Error ? copyError.message : "复制文件失败。");
    }
  };

  const shareFile = async (relativePath: string, name: string): Promise<void> => {
    setError("");
    setNotice("");
    try {
      await downloadBridgeFile(sessionFilesUrl(sessionId, "download", relativePath), name);
      if (!isMobileApp()) setNotice(`已开始下载：${name}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "文件下载失败。");
    }
  };

  const uploadFiles = useCallback(async (files: FileList | File[]): Promise<void> => {
    const selectedFiles = Array.from(files);
    if (selectedFiles.length === 0) return;
    setError("");
    setNotice("");
    setUploading(`准备上传 ${selectedFiles.length} 个文件…`);
    let uploadedCount = 0;
    try {
      const token = await getActionToken();
      for (let index = 0; index < selectedFiles.length; index += 1) {
        const file = selectedFiles[index]!;
        setUploading(`上传中 ${index + 1}/${selectedFiles.length}：${file.name}`);
        const response = await fetch(sessionFilesUrl(sessionId, "upload", currentPath), {
          method: "POST",
          headers: {
            "Content-Type": file.type || "application/octet-stream",
            "X-File-Name": encodeURIComponent(file.name),
            "X-Bridge-Action-Token": token,
          },
          body: file,
        });
        if (!response.ok) throw new Error(await responseError(response));
        uploadedCount += 1;
      }
      setNotice(`已上传 ${uploadedCount} 个文件。`);
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "Upload failed.");
      if (uploadedCount > 0) setNotice(`已上传 ${uploadedCount} 个文件，其余文件未完成。`);
    } finally {
      setUploading("");
      if (uploadedCount > 0) setRefreshKey((value) => value + 1);
      if (uploadInputRef.current) uploadInputRef.current.value = "";
    }
  }, [currentPath, sessionId]);

  const openPreview = (entry: SessionFileEntry): void => {
    setError("");
    setNotice("");
    setPreview({ path: fileRelativePath(currentPath, entry.name) });
  };

  const previewInput = (): void => {
    const path = filenameQuery.trim();
    if (!path || inputTarget?.type === "link" || path.endsWith("/") || path.split("/").includes("..")) {
      setError("请输入单个文件的路径，不能包含上级目录或网址。");
      return;
    }
    setError("");
    setNotice("");
    setPreview(inputTarget?.type === "file" ? inputTarget.target : { path });
  };

  const navigateToPath = (path: string): void => {
    setFilenameQuery("");
    setCurrentPath(path);
  };

  const navigateFromPathInput = async (): Promise<void> => {
    if (absoluteInput || (inputTarget?.type === "file" && inputTarget.target.lineNumber)) return previewInput();
    const normalized = normalizeSessionPathInput(inputTarget?.type === "file" ? inputTarget.target.path : filenameQuery);
    if (!normalized) {
      setError("请输入 Session 相对路径或可预览的完整文件路径。");
      return;
    }
    const controller = new AbortController();
    pathRequest.current?.abort();
    pathRequest.current = controller;
    setPathNavigationBusy(true);
    setError("");
    setNotice("");
    const readDirectory = (path: string) => {
      const url = sessionFilesUrl(sessionId, "list", path);
      return getJson<SessionFileListing>(listing ? url + "&expectedRoot=" + encodeURIComponent(listing.root) : url, {
        signal: controller.signal,
        headers: listing?.session.createdAt === undefined ? {} : { "X-Bridge-Session-Created-At": String(listing.session.createdAt) },
      });
    };
    const jump = (directory: SessionFileListing) => {
      if (currentPath !== directory.path) jumpListing.current = directory;
      else setListing(directory);
      navigateToPath(directory.path);
    };
    let truncated = false;
    try {
      // One parent lookup identifies the target and supplies the list behind a file preview.
      const parentPath = sessionPathParent(normalized.path);
      const name = sessionPathName(normalized.path);
      if (!normalized.hasTrailingSlash) {
        const known = listing?.path === parentPath && listing.entries.some(entry => entry.name === name);
        const parent = known ? listing : await readDirectory(parentPath);
        if (controller.signal.aborted) return;
        const entry = parent.entries.find(candidate => candidate.name === name);
        if (entry?.type === "file") {
          jump(parent);
          setPreview({ path: normalized.path });
          return;
        }
        if (entry?.type === "directory") {
          navigateToPath(normalized.path);
          return;
        }
        truncated = parent.truncated === true;
      }
      const directory = await readDirectory(normalized.path);
      if (!controller.signal.aborted) jump(directory);
    } catch {
      if (controller.signal.aborted) return;
      // A truncated listing can omit either a directory or a file. Only try
      // the file reader after preserving direct directory navigation.
      if (truncated && inputTarget?.type === "file") return previewInput();
      setError("找不到这个相对路径，请确认文件或文件夹名称及访问权限。");
    } finally {
      if (pathRequest.current === controller) {
        pathRequest.current = null;
        setPathNavigationBusy(false);
      }
    }
  };

  const openEntry = (entry: SessionFileEntry): void => {
    setError("");
    setNotice("");
    if (entry.type === "directory") {
      navigateToPath(fileRelativePath(currentPath, entry.name));
      return;
    }
    openPreview(entry);
  };

  const refresh = (): void => setRefreshKey((value) => value + 1);

  return (
    <main className={`tmux-files-page${navigationCollapsed ? " is-navigation-collapsed" : ""}`}>
      <header className="tmux-files-header">
        <button className="tmux-files-back" type="button" onClick={goBackToSession} aria-label="返回 Session" title="返回 Session">
          <SessionFileToolbarIcon action="back" />
        </button>
        <div className="tmux-files-title">
          <h1>{currentDirectoryName}</h1>
          <p title={currentDirectoryPath}>{currentDirectoryPath}</p>
        </div>
        {breadcrumbSegments.length > 0 ? (
          <nav className="tmux-files-path" aria-label="文件路径">
            <button className="tmux-files-root" type="button" onClick={() => navigateToPath("")} aria-label="返回 Session 根目录" title={listing?.root ? `Session 根目录：${listing.root}` : "Session 根目录"}>
              <span>Session </span>根目录
            </button>
            <div className="tmux-files-crumbs">
              {breadcrumbSegments.map((segment, index) => {
                const path = breadcrumbSegments.slice(0, index + 1).join("/");
                return (
                  <span className="tmux-files-crumb" key={path}>
                    <span aria-hidden="true">/</span>
                    <button type="button" onClick={() => navigateToPath(path)} aria-current={index === breadcrumbSegments.length - 1 ? "page" : undefined}>{segment}</button>
                  </span>
                );
              })}
            </div>
          </nav>
        ) : null}
        <div className="tmux-files-actions">
          <button type="button" onClick={refresh} disabled={loading || Boolean(uploading)} aria-label="刷新目录" title="刷新目录">
            <SessionFileToolbarIcon action="refresh" />
          </button>
          <button className="is-upload" type="button" onClick={() => uploadInputRef.current?.click()} disabled={loading || Boolean(uploading) || !listing} aria-label={uploading ? "上传中" : "上传文件"} title={uploading ? "上传中" : "上传文件"}>
            <SessionFileToolbarIcon action="upload" />
          </button>
          <input ref={uploadInputRef} type="file" multiple hidden onChange={(event) => void uploadFiles(event.currentTarget.files ?? [])} />
        </div>
      </header>

      <section className="tmux-files-body" aria-label="Session 文件管理器">
        <div className="tmux-files-search">
          <span aria-hidden="true">⌕</span>
          <input
            type="search"
            value={filenameQuery}
            onChange={(event) => setFilenameQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void navigateFromPathInput();
              }
            }}
            placeholder="搜索文件名或粘贴文件路径"
            aria-label="检索文件名、跳转相对路径或预览完整路径"
            disabled={pathNavigationBusy}
          />
          {filenameQuery && !absoluteInput ? <span className="tmux-files-search-count">{visibleEntries.length} 项</span> : null}
          {filenameQuery.trim() ? (
            <button className="tmux-files-open-path" type="button" disabled={pathNavigationBusy || loading || !listing}
              onClick={previewInput}>预览文件</button>
          ) : null}
        </div>

        {error ? <div className="tmux-files-message is-error" role="alert">{error}</div> : null}
        {notice ? <div className="tmux-files-message" role="status">{notice}</div> : null}
        {uploading ? <div className="tmux-files-upload-status" role="status">{uploading}</div> : null}

        <div className="tmux-files-list" aria-live="polite">
          <div className="tmux-files-list-heading"><span>名称</span><span>大小</span><span>修改时间</span><span>操作</span></div>
          {loading ? <p className="tmux-files-empty">正在读取目录…</p> : null}
          {!loading && !error && visibleEntries.length === 0 ? (
            <p className="tmux-files-empty">{filenameQuery.trim() ? "没有匹配的文件。" : "这个目录为空。"}</p>
          ) : null}
          {!loading && visibleEntries.map((entry) => (
            <div className={`tmux-files-row${entry.type === "file" ? " has-actions" : ""}`} key={entry.name}>
              <div className="tmux-files-row-content">
                <div className={`tmux-files-name${entry.type === "directory" ? " is-directory" : ""}`}>
                  <span aria-hidden="true">{entry.type === "directory" ? "▰" : "▤"}</span><span>{entry.name}</span>
                </div>
                <span className="tmux-files-size">{entry.type === "directory" ? "—" : formatFileSize(entry.size)}</span>
                <span className="tmux-files-date">
                  <span className="tmux-files-date-full">{formatModifiedAt(entry.modifiedAt)}</span>
                  <span className="tmux-files-date-compact">{formatCompactModifiedAt(entry.modifiedAt)}</span>
                </span>
              </div>
              <button
                className="tmux-files-row-open"
                type="button"
                aria-label={entry.type === "directory" ? `打开文件夹 ${entry.name}` : `预览文件 ${entry.name}`}
                onClick={() => openEntry(entry)}
              />
              <div className="tmux-files-row-actions">
                {entry.type === "file" ? (
                  <button type="button" aria-label={`查看 ${entry.name}`} title="查看" onClick={() => void openPreview(entry)}>
                    <SessionFileActionIcon action="view" />
                  </button>
                ) : null}
                {entry.type === "file" ? (
                  <a
                    href={sessionFilesUrl(sessionId, "download", fileRelativePath(currentPath, entry.name))}
                    download={entry.name}
                    aria-label={`下载 ${entry.name}`}
                    title="下载"
                    onClick={(event) => {
                      if (!isMobileApp()) return;
                      event.preventDefault();
                      void shareFile(fileRelativePath(currentPath, entry.name), entry.name);
                    }}
                  >
                    <SessionFileActionIcon action="download" />
                  </a>
                ) : null}
                {entry.type === "file" ? (
                  <button
                    type="button"
                    aria-label={`复制 ${entry.name}`}
                    title="复制文件名"
                    onClick={() => void copyFileName(fileRelativePath(currentPath, entry.name))}
                  >
                    <SessionFileActionIcon action="copy" />
                  </button>
                ) : null}
                {entry.type === "file" ? (
                  <button
                    type="button"
                    aria-label={`转发 ${entry.name}`}
                    title="转发文件"
                    onClick={() => openForwardDialog(fileRelativePath(currentPath, entry.name), entry.name)}
                  >
                    <SessionFileActionIcon action="forward" />
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
        <p className="tmux-files-footnote">上传会写入当前目录；{isMobileApp() ? "Android 下载会保存到系统 Downloads，iOS 下载会打开保存/分享面板。" : "下载位置由浏览器的下载设置决定。"}列表复制文件名，预览复制内容；转发可选择 Session 聊天框或其他 App。浏览和上传限于 Session 工作目录，可按完整路径只读预览 /private/tmp 和 /tmp 下的文件。</p>
      </section>

      {preview && listing && listing.session.id === sessionId ? (
        <TmuxFilePreview sessionId={sessionId} createdAt={listing.session.createdAt} root={listing.root}
          initial={preview} onClose={() => setPreview(null)} />
      ) : null}
      {forwardTarget ? <FileForwardDialog sessionId={sessionId} target={forwardTarget} onClose={closeForward} /> : null}
    </main>
  );
}
