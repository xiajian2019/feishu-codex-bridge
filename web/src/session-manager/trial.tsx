import { lazy, useSyncExternalStore } from "react";
import { Navigate } from "react-router";
import { BackendFeatureGate } from "../BackendFeatureGate.js";
import { scopedStorageKey } from "../local-draft-scope.js";

export const SESSION_MANAGER_PATH = "/system-management/sessions";
const SessionManager = lazy(() => import("./SessionManager.js"));
const change = "bridge:session-manager-trial";
const temporary = new Map<string | null, boolean>();

export function sessionManagerEnabled(): boolean {
  const key = scopedStorageKey("session-manager-enabled");
  if (temporary.has(key)) return temporary.get(key)!;
  try { return !key || localStorage.getItem(key) !== "0"; }
  catch { return true; }
}

function subscribe(listener: () => void) {
  window.addEventListener(change, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(change, listener);
    window.removeEventListener("storage", listener);
  };
}

function setEnabled(enabled: boolean) {
  const key = scopedStorageKey("session-manager-enabled");
  temporary.set(key, enabled);
  if (key) {
    try {
      localStorage.setItem(key, enabled ? "1" : "0");
      temporary.delete(key);
    } catch { /* Storage may be unavailable. Keep the switch usable in this tab. */ }
  }
  window.dispatchEvent(new Event(change));
}

export function useSessionManagerEnabled() {
  return useSyncExternalStore(subscribe, sessionManagerEnabled, sessionManagerEnabled);
}

export function SessionManagerToggle() {
  const enabled = useSessionManagerEnabled();
  return <label className="system-settings-row">
    <span>启用 Session 管理（试用）</span>
    <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.currentTarget.checked)} />
  </label>;
}

export function SessionManagerRoute() {
  const enabled = useSessionManagerEnabled();
  if (!enabled) return <Navigate to="/tmux-dashboard" replace />;
  return <BackendFeatureGate feature="tmux"><SessionManager /></BackendFeatureGate>;
}
