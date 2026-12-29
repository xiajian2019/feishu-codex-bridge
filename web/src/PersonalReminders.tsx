import { useEffect, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_EVENT, scopedStorageKey } from "./local-draft-scope.js";
import { getMobileConnection, getMobileNotificationPermission, isMobileApp, sendMobileNotification } from "./mobile-runtime.js";
import { startForegroundPolling } from "./foreground-polling.js";

const changed = "bridge:personal-reminders";
function subscribe(handler: () => void) {
  const events = [changed, LOCAL_DRAFT_SCOPE_EVENT, "storage"];
  events.forEach(name => window.addEventListener(name, handler));
  return () => events.forEach(name => window.removeEventListener(name, handler));
}
function read() {
  const key = scopedStorageKey("personal-reminders");
  try { return key && localStorage.getItem(key) === "1" ? key : null; } catch { return null; }
}
export function ReminderOptIn() {
  const key = useSyncExternalStore(subscribe, read);
  const [error, setError] = useState("");
  async function toggle() {
    const storage = scopedStorageKey("personal-reminders");
    try {
      if (!storage) return;
      if (!key) {
        const permission = isMobileApp() ? await getMobileNotificationPermission(true) :
          typeof Notification === "undefined" ? "denied" : await Notification.requestPermission();
        if (storage !== scopedStorageKey("personal-reminders")) return;
        if (permission !== "granted") { setError("未获得通知权限，仍可在工作台查看提醒。"); return; }
      }
      localStorage.setItem(storage, key ? "0" : "1");
      setError(""); window.dispatchEvent(new Event(changed));
    } catch { setError("无法启用本机提醒。"); }
  }
  return <div><label className="pd-check"><input type="checkbox" checked={!!key} onChange={() => void toggle()} />
    本机前台通知 · 到期或跟进有新回复</label>
    <small>{error || "仅在 Bridge 前台检查，通知隐藏具体内容。"}</small></div>;
}

export function PersonalReminders() {
  const key = useSyncExternalStore(subscribe, read);
  const navigate = useNavigate();
  useEffect(() => {
    if (!key) return;
    const scope = getLocalDraftScope();
    if (!scope) return;
    return startForegroundPolling(async signal => {
      const res = await fetch("/api/personal/due", { signal, cache: "no-store" });
      if (!res.ok) return;
      const { due } = await res.json() as { due: { id: string; at: number }[] };
      if (signal.aborted || read() !== key || !due.length) return;
      const seen = new Set<string>(JSON.parse(localStorage.getItem(key + ":seen") || "[]"));
      const pending = due.filter(item => !seen.has(item.id));
      if (!pending.length) return;
      const title = "工作台 · 有新的跟进提醒";
      if (isMobileApp()) {
        const server = getMobileConnection()?.server;
        if (!server) return;
        const { mobileNotificationId } = await import("./mobile-notifications.js");
        if (signal.aborted || read() !== key || !await sendMobileNotification({
          id: mobileNotificationId(scope + pending[0].id), title, category: "action", server, scope, route: "/personal",
        })) return;
      } else {
        if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
        const notice = new Notification(title, { tag: "bridge-personal" });
        notice.onclick = () => {
          notice.close();
          if (getLocalDraftScope() !== scope || read() !== key) return;
          window.focus(); void navigate("/personal");
        };
      }
      if (read() === key) localStorage.setItem(key + ":seen", JSON.stringify(due.map(item => item.id)));
    }, 30_000);
  }, [key, navigate]);
  return null;
}
