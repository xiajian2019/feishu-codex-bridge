import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router";

import { App } from "./App.js";
import { SystemNavigationProvider, WebNavigation } from "./WebNavigation.js";
import { PersonalReminders } from "./PersonalReminders.js";
import { WorkbenchNotifications } from "./Workbench.js";
import { AuthGate, PairingAdmin } from "./auth.js";
import { readVConsoleVisible, VCONSOLE_VISIBILITY_CHANGE_EVENT } from "./app-settings.js";
import { ThemeProvider } from "./theme.js";
import { MobileConnectionBoundary } from "./mobile-entry.js";
import { BridgeConnectionStatus } from "./BridgeConnectionStatus.js";
import { BackendFeatureGate } from "./BackendFeatureGate.js";
import { RemoteDesktopHost } from "./RemoteDesktopHost.js";
import { TmuxDashboardHost } from "./TmuxDashboardHost.js";
import { SESSION_MANAGER_PATH, SessionManagerRoute } from "./session-manager/trial.js";
import { UploadManagerProvider } from "./upload-manager.js";
import "./styles.css";

const PersonalDesk = lazy(() => import("./PersonalDesk.js"));
const PersonalSections = lazy(() => import("./PersonalDesk.js").then(module => ({ default: module.PersonalSections })));
const SharedSpace = lazy(() => import("./SharedSpace.js").then((module) => ({ default: module.SharedSpace })));
const TmuxSessionFiles = lazy(() => import("./TmuxSessionFiles.js").then((module) => ({ default: module.TmuxSessionFiles })));
const TmuxSessionHistory = lazy(() => import("./TmuxSessionHistory.js").then((module) => ({ default: module.TmuxSessionHistory })));
const TmuxGitChanges = lazy(() => import("./TmuxGitChanges.js").then((module) => ({ default: module.TmuxGitChanges })));
const CodexHistory = lazy(() => import("./CodexHistory.js").then((module) => ({ default: module.CodexHistory })));
const ShortcutManagement = lazy(() => import("./ShortcutManagement.js").then((module) => ({ default: module.ShortcutManagement })));
const CodexUsage = lazy(() => import("./CodexUsage.js").then((module) => ({ default: module.CodexUsage })));
const ProjectManagement = lazy(() => import("./ProjectManagement.js").then((module) => ({ default: module.ProjectManagement })));
const TaskDetailPage = lazy(() => import("./TaskDetailPage.js").then((module) => ({ default: module.TaskDetailPage })));
const SystemHealth = lazy(() => import("./SystemHealth.js").then((module) => ({ default: module.SystemHealth })));
const HostManagement = lazy(() => import("./HostManagement.js").then((module) => ({ default: module.HostManagement })));
const SystemBackups = lazy(() => import("./SystemBackups.js").then((module) => ({ default: module.SystemBackups })));
const TaskWorkspaces = lazy(() => import("./TaskWorkspaces.js").then((module) => ({ default: module.TaskWorkspaces })));
const SystemSettings = lazy(() => import("./SystemSettings.js").then((module) => ({ default: module.SystemSettings })));
const IosVoiceManagement = lazy(() => import("./IosVoiceManagement.js").then((module) => ({ default: module.IosVoiceManagement })));
const Automations = lazy(() => import("./Automations.js").then((module) => ({ default: module.Automations })));
const ExecutionMachines = lazy(() => import("./ExecutionMachines.js").then((module) => ({ default: module.ExecutionMachines })));
const DemoCatalog = lazy(() => import("./DemoCatalog.js").then((module) => ({ default: module.DemoCatalog })));
const JjTools = lazy(() => import("./JjTools.js").then((module) => ({ default: module.JjTools })));
const UploadDownloads = lazy(() => import("./UploadDownloads.js").then((module) => ({ default: module.UploadDownloads })));
const TestFlight = lazy(() => import("./TestFlight.js").then((module) => ({ default: module.TestFlight })));
const AppManagement = lazy(() => import("./AppManagement.js").then((module) => ({ default: module.AppManagement })));
const MobileInboxPage = lazy(() => import("./MobileInboxPage.js").then((module) => ({ default: module.MobileInboxPage })));
const NearbyTransferPage = lazy(() => import("./NearbyTransferPage.js").then((module) => ({ default: module.NearbyTransferPage })));
const ComposerTransferUpload = lazy(() => import("./ComposerTransferUpload.js").then((module) => ({ default: module.ComposerTransferUpload })));
const MobileComposerTransferPage = lazy(() => import("./MobileComposerTransferPage.js").then((module) => ({ default: module.MobileComposerTransferPage })));
const MobileAppOnlyVpnPocPage = lazy(() => import("./MobileAppOnlyVpnPocPage.js"));

function LegacyDirectTasksRedirect() {
  const location = useLocation();
  const oldParams = new URLSearchParams(location.search);
  const params = new URLSearchParams({ source: "direct" });
  if (oldParams.get("q")) params.set("q", oldParams.get("q")!);
  if (oldParams.get("status")) params.set("state", oldParams.get("status")!);
  if (oldParams.get("offset")) params.set("offset", oldParams.get("offset")!);
  const taskId = oldParams.get("task");
  if (taskId) return <Navigate to={`/tasks/direct/${encodeURIComponent(taskId)}`} state={{ returnTo: `/tasks?${params.toString()}` }} replace />;
  return <Navigate to={`/tasks?${params.toString()}`} replace />;
}

function DefaultRoute() {
  const location = useLocation();
  if (location.search || location.state) {
    return <Navigate to={`/tasks${location.search}${location.hash}`} state={location.state} replace />;
  }
  return <Navigate to="/tmux-dashboard" replace />;
}

function disableBrowserPullToRefresh(): void {
  let startY: number | null = null;
  let startTarget: EventTarget | null = null;

  const onTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      startY = null;
      startTarget = null;
      return;
    }
    startY = event.touches[0]?.clientY ?? null;
    startTarget = event.target;
  };

  const hasContentAbove = (target: EventTarget | null): boolean => {
    let element = target instanceof Element ? target : null;
    while (element) {
      const style = window.getComputedStyle(element);
      const scrollable = /auto|scroll|overlay/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 1;
      if (scrollable && element.scrollTop > 0) return true;
      element = element.parentElement;
    }
    return window.scrollY > 0
      || document.documentElement.scrollTop > 0
      || document.body.scrollTop > 0;
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (startY === null || event.touches.length !== 1 || !event.cancelable) return;
    const currentY = event.touches[0]?.clientY;
    if (currentY === undefined || currentY - startY < 4) return;
    const target = startTarget instanceof Element ? startTarget : null;
    if (target?.closest("input, textarea, select, [contenteditable='true'], .vc-switch")) return;
    if (!hasContentAbove(startTarget)) event.preventDefault();
  };

  const clearTouch = (): void => {
    startY = null;
    startTarget = null;
  };

  document.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
  document.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
  document.addEventListener("touchend", clearTouch, { passive: true, capture: true });
  document.addEventListener("touchcancel", clearTouch, { passive: true, capture: true });
}

type VConsoleVisibilityControl = {
  showSwitch: () => void;
  hideSwitch: () => void;
  show: () => void;
  hide: () => void;
  setSwitchPosition: (right: number, bottom: number) => void;
};

type MobileVConsole = Pick<VConsoleVisibilityControl, "hide" | "setSwitchPosition">;

function makeVConsoleSwitchMovable(vConsole: MobileVConsole): void {
  const attach = (): boolean => {
    const switchElement = document.querySelector<HTMLElement>(".vc-switch");
    if (!switchElement || switchElement.dataset.dashboardMovable === "true") return Boolean(switchElement);
    switchElement.dataset.dashboardMovable = "true";
    switchElement.style.touchAction = "none";
    vConsole.hide();
    vConsole.setSwitchPosition(16, Math.max(90, window.innerHeight - 110));

    let dragging = false;
    let moved = false;
    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    const onPointerDown = (event: PointerEvent): void => {
      dragging = true;
      moved = false;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      switchElement.setPointerCapture?.(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent): void => {
      if (!dragging || event.pointerId !== pointerId) return;
      const distance = Math.hypot(event.clientX - startX, event.clientY - startY);
      if (distance < 5) return;
      moved = true;
      event.preventDefault();
      const rect = switchElement.getBoundingClientRect();
      const right = Math.max(8, window.innerWidth - event.clientX - rect.width / 2);
      const bottom = Math.max(8, window.innerHeight - event.clientY - rect.height / 2);
      vConsole.setSwitchPosition(right, bottom);
    };
    const finishPointer = (event: PointerEvent): void => {
      if (event.pointerId !== pointerId) return;
      dragging = false;
      pointerId = -1;
    };
    const ignoreClickAfterDrag = (event: MouseEvent): void => {
      if (!moved) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      moved = false;
    };
    switchElement.addEventListener("pointerdown", onPointerDown);
    switchElement.addEventListener("pointermove", onPointerMove, { passive: false });
    switchElement.addEventListener("pointerup", finishPointer);
    switchElement.addEventListener("pointercancel", finishPointer);
    switchElement.addEventListener("click", ignoreClickAfterDrag, true);
    return true;
  };

  if (!attach()) window.setTimeout(attach, 100);
}

async function mountApp(): Promise<void> {
  disableBrowserPullToRefresh();
  let vConsoleControl: VConsoleVisibilityControl | null = null;
  const syncVConsoleVisibility = (): void => {
    if (!vConsoleControl) return;
    vConsoleControl.hide();
    if (!readVConsoleVisible()) {
      vConsoleControl.hideSwitch();
      return;
    }
    vConsoleControl.showSwitch();
    if (window.matchMedia("(max-width: 760px)").matches && window.location.pathname.startsWith("/tmux-dashboard")) {
      makeVConsoleSwitchMovable(vConsoleControl);
    }
  };
  window.addEventListener(VCONSOLE_VISIBILITY_CHANGE_EVENT, syncVConsoleVisibility);
  if (import.meta.env.DEV) {
    try {
      const { default: VConsole } = await import("vconsole");
      const vConsole = VConsole.instance ?? new VConsole({ theme: "dark", network: { maxNetworkNumber: 200 } });
      vConsoleControl = vConsole;
      syncVConsoleVisibility();
      const { installKeyboardLogExport } = await import("./vconsole-keyboard-export.js");
      await installKeyboardLogExport(vConsole, VConsole);
      if (window.matchMedia("(max-width: 760px)").matches) {
        if (window.location.pathname.startsWith("/tmux-dashboard")) {
          makeVConsoleSwitchMovable(vConsole);
        } else {
          vConsole.setSwitchPosition(16, 190);
        }
      }
      syncVConsoleVisibility();
    } catch (error) {
      console.warn("Could not load vConsole.", error);
    }
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <ThemeProvider>
        <BrowserRouter>
          <MobileConnectionBoundary><AuthGate>
            <UploadManagerProvider>
              <SystemNavigationProvider>
                <BridgeConnectionStatus />
                <WebNavigation />
                <WorkbenchNotifications />
                <PersonalReminders />
                <RemoteDesktopHost />
                <TmuxDashboardHost />
                <Suspense fallback={<div className="route-loading">页面加载中…</div>}>
                  <Routes>
                  <Route path="/" element={<DefaultRoute />} />
                  <Route element={<PersonalSections />}>
                    <Route path="/personal" element={<PersonalDesk />} />
                    <Route path={SESSION_MANAGER_PATH} element={<SessionManagerRoute />} />
                    <Route path="/shared-space" element={<BackendFeatureGate feature="shared-space"><SharedSpace /></BackendFeatureGate>} />
                    <Route path="/system-management/apps" element={<BackendFeatureGate feature="mobile-app-management"><AppManagement /></BackendFeatureGate>} />
                  </Route>
                  <Route path="/tasks" element={<App />} />
                  <Route path="/requirements" element={<Navigate to="/tmux-dashboard" replace />} />
                  <Route path="/mobile-inbox" element={<MobileInboxPage />} />
                  <Route path="/nearby-transfer" element={<NearbyTransferPage />} />
                  <Route path="/composer-transfer" element={<ComposerTransferUpload />} />
                  <Route path="/system-management/app-tools" element={<MobileComposerTransferPage />} />
                  <Route path="/tasks/:source/:taskId" element={<TaskDetailPage />} />
                  <Route path="/direct-tasks" element={<LegacyDirectTasksRedirect />} />
                  <Route path="/codex-history" element={<BackendFeatureGate feature="codex-history"><CodexHistory /></BackendFeatureGate>} />
                  <Route path="/codex-history/:homeId/:threadId" element={<BackendFeatureGate feature="codex-history"><CodexHistory /></BackendFeatureGate>} />
                  <Route path="/demos" element={<DemoCatalog />} />
                  <Route path="/remote-desktop" element={null} />
                  <Route path="/link-tools" element={<Navigate to="/system-management/uploads?tab=download" replace />} />
                  <Route path="/system-management/jj" element={<JjTools />} />
                  <Route path="/system-management/uploads" element={<UploadDownloads />} />
                  <Route path="/system-management/testflight" element={<BackendFeatureGate feature="mobile-ios-testflight"><TestFlight /></BackendFeatureGate>} />
                  <Route path="/tmux-dashboard/history" element={<BackendFeatureGate feature="tmux"><TmuxSessionHistory /></BackendFeatureGate>} />
                  <Route path="/tmux-dashboard/git-changes/:sessionId" element={<BackendFeatureGate feature="tmux"><TmuxGitChanges /></BackendFeatureGate>} />
                  <Route path="/tmux-dashboard/files/:sessionId" element={<BackendFeatureGate feature="tmux"><TmuxSessionFiles /></BackendFeatureGate>} />
                  <Route path="/tmux-dashboard/*" element={null} />
                  <Route path="/system-management" element={<Navigate to="/system-management/devices" replace />} />
                  <Route path="/system-management/devices" element={<PairingAdmin />} />
                  <Route path="/system-management/projects" element={<ProjectManagement />} />
                  <Route path="/system-management/shortcuts" element={<ShortcutManagement />} />
                  <Route path="/system-management/usage" element={<CodexUsage />} />
                  <Route path="/system-management/health" element={<SystemHealth />} />
                  <Route path="/system-management/host" element={<HostManagement />} />
                  <Route path="/system-management/host-processes" element={<Navigate to="/system-management/host" replace />} />
                  <Route path="/system-management/backups" element={<BackendFeatureGate feature="backups"><SystemBackups /></BackendFeatureGate>} />
                  <Route path="/system-management/workspaces" element={<TaskWorkspaces />} />
                  <Route path="/system-management/settings" element={<SystemSettings />} />
                  <Route path="/system-management/voice" element={<IosVoiceManagement />} />
                  <Route path="/system-management/app-only-vpn-poc" element={<MobileAppOnlyVpnPocPage />} />
                  <Route path="/system-management/automations" element={<Automations />} />
                  <Route path="/system-management/machines" element={<ExecutionMachines />} />
                  <Route path="/pair-admin" element={<Navigate to="/system-management/devices" replace />} />
                  <Route path="*" element={<Navigate to="/tmux-dashboard" replace />} />
                  </Routes>
                </Suspense>
              </SystemNavigationProvider>
            </UploadManagerProvider>
          </AuthGate></MobileConnectionBoundary>
        </BrowserRouter>
      </ThemeProvider>
    </StrictMode>,
  );
}

void mountApp();
