import { useCallback, useEffect, useRef, useState } from "react";
import { isAppForeground } from "../foreground-polling.js";
import { getLocalDraftScope } from "../local-draft-scope.js";
import { normalizeCodexHomeOptions, type TmuxCodexHomeOption } from "../tmux-codex-account.js";
import { requestTmuxSessions } from "../tmux-session-request.js";
import { parseProjects, parseSessions, type Project, type Session } from "./model.js";
import { parseActivity, type ActivityFeed } from "./attention.js";

export const supplementalLabels = { projects: "项目分组", activity: "会话动态", homes: "账号名称" };
type Supplement = keyof typeof supplementalLabels;

interface Snapshot {
  sessions: Session[];
  projects: Project[] | null;
  homes: TmuxCodexHomeOption[];
  activity: ActivityFeed | null;
  loadedAt: number | null;
  loading: boolean;
  error?: string;
  missing: Supplement[];
}

const initial: Snapshot = {
  sessions: [], projects: null, homes: [], activity: null, loadedAt: null, loading: true, missing: [],
};

export function useSessions() {
  const [data, setData] = useState(initial);
  const active = useRef<AbortController | null>(null);
  const scope = getLocalDraftScope();

  const refresh = useCallback(() => {
    if (!isAppForeground() || scope !== getLocalDraftScope()) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const current = () => !signal.aborted && scope === getLocalDraftScope();
    setData(previous => ({ ...previous, loading: true, missing: [] }));

    let limited = false;
    const fetcher: typeof fetch = async (url, init) => {
      let response = await fetch(url, init);
      if (current() && response.status === 404 && url === "/tmux-dashboard/api/session-activity") {
        // Older hosts can still supply their four recent previews, never a full count.
        limited = true;
        response = await fetch("/tmux-dashboard/api/recent-sessions", init);
      }
      if (current() && (response.status === 401 || response.status === 403)) {
        controller.abort();
        setData({ ...initial, loading: false, error: "当前设备无权访问，请检查配对状态。" });
      }
      return response;
    };

    async function read(path: string, field: string): Promise<unknown[]> {
      const { rawResponse } = await requestTmuxSessions("/tmux-dashboard/api/" + path, { signal, fetcher });
      const rows = JSON.parse(rawResponse)?.[field];
      if (!Array.isArray(rows)) throw new Error("返回数据格式异常。");
      return rows;
    }

    // A slow advisory endpoint must never hold up the main list.
    void read("sessions?includeHomes=0", "sessions").then(parseSessions).then(sessions => {
      if (current()) setData(previous => ({ ...previous, sessions, loadedAt: Date.now(), loading: false, error: undefined }));
    }).catch(() => {
      if (current()) setData(previous => ({ ...previous, loading: false, error: "无法读取会话列表，请刷新重试。" }));
    });

    function supplement<K extends Supplement>(key: K, request: Promise<Snapshot[K]>) {
      void request.then(value => {
        if (current()) setData(previous => ({ ...previous, [key]: value }));
      }).catch(() => {
        if (current()) setData(previous => ({
          ...previous, [key]: initial[key], missing: [...previous.missing, key],
        }));
      });
    }
    supplement("projects", read("projects", "projects").then(parseProjects));
    supplement("activity", read("session-activity", "sessions").then(rows => parseActivity(rows, limited)));
    supplement("homes", read("codex-homes", "codexHomes").then(normalizeCodexHomeOptions));
  }, [scope]);

  useEffect(() => {
    const pause = () => active.current?.abort();
    const visibility = () => isAppForeground() ? refresh() : pause();
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    const offline = () => {
      pause();
      setData(previous => ({ ...previous, loading: false, error: "网络已断开，恢复连接后将重新读取。" }));
    };
    refresh();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("bridge:mobile-resume", refresh);
    window.addEventListener("pageshow", pageShow);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", offline);
    return () => {
      pause();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("bridge:mobile-resume", refresh);
      window.removeEventListener("pageshow", pageShow);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", offline);
    };
  }, [refresh]);
  return { data, refresh };
}
