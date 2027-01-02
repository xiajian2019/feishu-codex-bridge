import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type ReactElement, type ReactNode, type SetStateAction } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link, NavLink, useLocation, useNavigate } from "react-router";
import { getBridgeOrigin, iosVoiceAvailable, isMobileApp, openMobileConnectionSettings, scanMobilePairingQr } from "./mobile-runtime.js";
import { parseComposerTransferQrPayload } from "./composer-transfer-link.js";
import { SESSION_MANAGER_PATH, sessionManagerEnabled } from "./session-manager/trial.js";


const PAGES = [
  { to: "/tmux-dashboard", label: "Tmux", end: false },
  { to: "/personal", label: "工作台", end: true },
  { to: "/demos", label: "Demo", end: true },
  { to: "/codex-history", label: "Codex 历史", end: true },
] as const;

const PERSONAL_TOOLS = [
  { to: "/shared-space", label: "共享空间" },
  { to: "/system-management/apps", label: "App 管理" },
] as const;

const SYSTEM_NAVIGATION_GROUPS = [
  {
    id: "personal",
    label: "工作台",
    column: "left",
    pages: PERSONAL_TOOLS,
  },
  {
    id: "operations",
    label: "运行与数据",
    column: "left",
    pages: [
      { to: "/system-management/health", label: "运行状态" },
      { to: "/system-management/host", label: "主机管理" },
      { to: "/system-management/backups", label: "数据备份" },
      { to: "/system-management/uploads", label: "上传下载" },
    ],
  },
  {
    id: "workspace",
    label: "项目与执行",
    column: "right",
    pages: [
      { to: "/tasks", label: "任务面板" },
      { to: "/system-management/projects", label: "项目管理" },
      { to: "/system-management/workspaces", label: "Git 工作区" },
      { to: "/system-management/automations", label: "自动化" },
      { to: "/system-management/machines", label: "执行机器" },
      { to: SESSION_MANAGER_PATH, label: "Session 管理（试用）" },
    ],
  },
  {
    id: "codex",
    label: "Codex 工具",
    column: "left",
    pages: [
      { to: "/system-management/shortcuts", label: "快捷键与技能" },
      { to: "/system-management/usage", label: "Codex 用量" },
      { to: "/system-management/jj", label: "JJ 工具" },
    ],
  },
  {
    id: "devices",
    label: "设备与连接",
    column: "right",
    pages: [
      { to: "/remote-desktop", label: "远程桌面" },
      { to: "/system-management/devices", label: "设备管理" },
    ],
  },
  {
    id: "preferences",
    label: "偏好设置",
    column: "left",
    pages: [
      { to: "/system-management/settings", label: "系统设置" },
      { to: "/system-management/voice", label: "语音词表" },
    ],
  },
] as const;

const MOBILE_SYSTEM_PAGES = [
  { to: "/system-management/app-tools", label: "扫码备用方式" },
  { to: "/mobile-inbox", label: "待处理" },
  { to: "/mobile-shares", label: "分享收件箱" },
  { to: "/nearby-transfer", label: "附近传文件" },
] as const;

type SystemNavigationState = {
  collapsed: boolean;
  setCollapsed: Dispatch<SetStateAction<boolean>>;
  toggle: () => void;
};

const SystemNavigationContext = createContext<SystemNavigationState | null>(null);

export function SystemNavigationProvider({ children }: { children: ReactNode }): ReactElement {
  const [collapsed, setCollapsed] = useState(false);
  const value = { collapsed, setCollapsed, toggle: () => setCollapsed((current) => !current) };
  return <SystemNavigationContext.Provider value={value}>{children}</SystemNavigationContext.Provider>;
}

export function useSystemNavigation(): SystemNavigationState {
  const state = useContext(SystemNavigationContext);
  if (!state) throw new Error("useSystemNavigation must be used inside SystemNavigationProvider.");
  return state;
}

import { useMobileBack } from "./use-mobile-back.js";

export function WebNavigation(): ReactElement {
  const { collapsed, toggle } = useSystemNavigation();
  const location = useLocation();
  const navigate = useNavigate();
  const scanPending = useRef(false);
  const mounted = useRef(false);
  const locationKey = useRef(location.key);
  locationKey.current = location.key;
  const inPersonal = location.pathname === SESSION_MANAGER_PATH || PERSONAL_TOOLS.some(({ to }) => location.pathname === to || location.pathname.startsWith(to + "/"));
  const standaloneToolRoute = location.pathname === "/system-management/app-tools" || location.pathname === "/composer-transfer";
  const systemActive = !standaloneToolRoute && !inPersonal && (location.pathname.startsWith("/system-management") || location.pathname === "/pair-admin"
    || location.pathname === "/remote-desktop" || location.pathname === "/tasks" || location.pathname.startsWith("/tasks/")
    || (isMobileApp() && ["/mobile-inbox", "/mobile-shares", "/nearby-transfer"].includes(location.pathname)));
  const [systemOpen, setSystemOpen] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  useMobileBack(systemOpen, () => setSystemOpen(false), 1000);
  const [popoverPosition, setPopoverPosition] = useState<{ top: number; left: number } | null>(null);
  const systemTriggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const activePopover = systemOpen ? "system" : null;

  useEffect(() => {
    mounted.current = true;
    let current = true;
    void iosVoiceAvailable().then((available) => { if (current) setVoiceAvailable(available); }).catch(() => {});
    return () => { current = false; mounted.current = false; };
  }, []);

  useEffect(() => {
    const closeForMobileEnvironment = (): void => setSystemOpen(false);
    window.addEventListener("bridge:mobile-environment-open", closeForMobileEnvironment);
    return () => window.removeEventListener("bridge:mobile-environment-open", closeForMobileEnvironment);
  }, []);

  useEffect(() => {
    setSystemOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (collapsed) setSystemOpen(false);
  }, [collapsed]);

  useLayoutEffect(() => {
    if (!activePopover) {
      setPopoverPosition(null);
      return;
    }
    const trigger = systemTriggerRef.current;
    if (!trigger) return;
    const popoverWidth = Math.min(440, window.innerWidth - 24);
    const estimatedPopoverHeight = window.innerWidth <= 480 ? 420 : 360;
    const updatePosition = (): void => {
      const rect = trigger.getBoundingClientRect();
      const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
      const belowTop = rect.bottom + 6;
      const top = belowTop + estimatedPopoverHeight <= window.innerHeight - 12
        ? belowTop
        : Math.max(12, rect.top - estimatedPopoverHeight - 6);
      const nextPosition = {
        top: Math.round(top),
        left: Math.round(Math.max(12, Math.min(rect.left, maxLeft))),
      };
      setPopoverPosition((current) => current && current.top === nextPosition.top && current.left === nextPosition.left ? current : nextPosition);
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [activePopover]);

  useEffect(() => {
    if (!activePopover) return;
    const closeOnOutsidePointer = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (systemTriggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setSystemOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setSystemOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer, true);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer, true);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [activePopover]);

  const closePopovers = (): void => {
    setSystemOpen(false);
  };

  const scanComposerQr = async (): Promise<void> => {
    if (scanPending.current) return;
    scanPending.current = true;
    const scanLocation = locationKey.current;
    const bridgeOrigin = getBridgeOrigin();
    closePopovers();
    try {
      // If the optional Web camera is open, release it before starting native capture.
      flushSync(() => window.dispatchEvent(new Event("bridge:prepare-native-composer-scan")));
      const value = await scanMobilePairingQr("扫描 Composer 手机同步二维码");
      if (!mounted.current || locationKey.current !== scanLocation || getBridgeOrigin() !== bridgeOrigin || !value) return;
      const payload = parseComposerTransferQrPayload(value, bridgeOrigin);
      if (payload.mode === "peerjs") {
        navigate(`/composer-transfer?mode=peerjs&peer=${encodeURIComponent(payload.peerId)}&token=${encodeURIComponent(payload.token)}`);
      } else {
        navigate(`/composer-transfer?code=${encodeURIComponent(payload.code)}`);
      }
    } catch (cause) {
      if (!mounted.current || locationKey.current !== scanLocation || getBridgeOrigin() !== bridgeOrigin) return;
      navigate("/system-management/app-tools", { state: {
        composerScanError: cause instanceof Error ? cause.message : "原生扫码失败，请重试或使用其他方式。",
      } });
    } finally {
      scanPending.current = false;
    }
  };

  const systemPopover = activePopover === "system" && popoverPosition
    ? createPortal(
      <div
        id="system-navigation-submenu"
        ref={popoverRef}
        className="web-navigation-submenu-popover"
        role="menu"
        aria-label="系统管理"
        style={{ top: popoverPosition.top, left: popoverPosition.left, maxHeight: `calc(100dvh - ${popoverPosition.top + 12}px)` }}
      >
        <div className="web-navigation-submenu-heading" role="presentation">
          <strong>系统管理</strong>
          <span>按使用场景整理</span>
        </div>
        <div className="web-navigation-submenu-columns" role="presentation">
          {(["left", "right"] as const).map((column) => (
            <div key={column} className="web-navigation-submenu-column" role="presentation">
              {SYSTEM_NAVIGATION_GROUPS.filter((group) => group.column === column).map((group) => (
                <section key={group.id} className="web-navigation-submenu-group" role="group" aria-labelledby={`system-navigation-group-${group.id}`}>
                  <h2 id={`system-navigation-group-${group.id}`}>{group.label}</h2>
                  <div className="web-navigation-submenu-group-items">
                    {group.pages.map((page) => (page.to === SESSION_MANAGER_PATH && !sessionManagerEnabled()) || (page.to === "/system-management/voice" && !voiceAvailable) ? null : (
                      <NavLink
                        key={page.to}
                        to={page.to}
                        role="menuitem"
                        className={({ isActive }) => isActive ? "is-active" : undefined}
                        onClick={closePopovers}
                      >{page.label}</NavLink>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          ))}
        </div>
        {isMobileApp() ? <>
          <section className="web-navigation-submenu-group is-mobile" role="group" aria-labelledby="system-navigation-group-mobile">
            <h2 id="system-navigation-group-mobile">App 与连接</h2>
            <div className="web-navigation-submenu-group-items">
              <button
                className="web-navigation-submenu-action"
                type="button"
                role="menuitem"
                onClick={() => {
                  closePopovers();
                  openMobileConnectionSettings();
                }}
              >连接管理</button>
              <button className="web-navigation-submenu-action" type="button" role="menuitem" onClick={() => void scanComposerQr()}>扫一扫</button>
              {MOBILE_SYSTEM_PAGES.map((page) => (
                <NavLink key={page.to} to={page.to} role="menuitem" className={({ isActive }) => isActive ? "is-active" : undefined} onClick={closePopovers}>{page.label}</NavLink>
              ))}
            </div>
          </section>
        </> : null}
      </div>,
      document.body,
    )
    : null;

  return (
    <div className={`system-navigation-shell${collapsed ? " is-collapsed" : ""}`}>
      <nav className="web-navigation" aria-label="系统页面">
        <button
          className="web-navigation-toggle"
          type="button"
          onClick={() => {
            closePopovers();
            toggle();
          }}
          aria-label={collapsed ? "展开顶部菜单" : "收起顶部菜单"}
          aria-expanded={!collapsed}
          aria-controls="web-navigation-menu"
          title={collapsed ? "展开顶部菜单" : "收起顶部菜单"}
        ><span aria-hidden="true">☰</span></button>
        <div id="web-navigation-menu" className="web-navigation-menu" hidden={collapsed}>
          {PAGES.map((page) => page.to === "/personal" && inPersonal ? (
            <Link key={page.to} to={page.to} aria-current="page" onClick={closePopovers}>{page.label}</Link>
          ) : (
            <NavLink key={page.to} to={page.to} end={page.end} onClick={closePopovers}>
              {page.label}
            </NavLink>
          ))}
          <div className={`web-navigation-group${systemOpen ? " is-open" : ""}${systemActive ? " is-current" : ""}`}>
            <button
              ref={systemTriggerRef}
              className="web-navigation-group-trigger"
              type="button"
              aria-expanded={systemOpen}
              aria-haspopup="menu"
              aria-controls="system-navigation-submenu"
              onClick={() => {
                setSystemOpen((current) => !current);
              }}
            >系统管理 <span className="menu-chevron" aria-hidden="true" /></button>
          </div>
        </div>
      </nav>
      {systemPopover}
    </div>
  );
}
