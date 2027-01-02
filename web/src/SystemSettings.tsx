import { useCallback, useEffect, useState, type ReactElement } from "react";

import { readVConsoleVisible, writeVConsoleVisible, readMobileShakeEnabled } from "./app-settings.js";
import { readBridgeNetworkSettings, saveBridgeNetworkSettings } from "./bridge-global-config.js";
import { applyConfiguredBridgeOrigin, isMobileApp, setMobileShakeEnabled } from "./mobile-runtime.js";
import { useTheme, type ThemeMode } from "./theme.js";
import { SessionManagerToggle } from "./session-manager/trial.js";
import { fetchWorkbenchSettings, updateWorkbenchSettings, type WorkbenchNotificationSettings } from "./workbench-api.js";
import "./workbench.css";
import { readMobileNotificationPreferences, updateMobileNotificationPreferences, type MobileNotificationPreferences } from "./mobile-notifications.js";
import { getMobileNotificationPermission } from "./mobile-runtime.js";
import { IOSOtaPanel, isIphoneOtaSurface } from "./IOSOtaPanel.js";
import { CrashDiagnosticsPanel } from "./CrashDiagnosticsPanel.js";
import { SystemWebUpdate } from "./SystemWebUpdate.js";
import {
  getNativeSshDefaultProfile,
  getNativeSshPlatform,
  listNativeSshOptions,
  setNativeSshDefaultProfile,
  type SshProfileOption,
} from "./ssh-connectbot-native.js";

export function SystemSettings(): ReactElement {
  const { mode, setMode } = useTheme();
  const [vConsoleVisible, setVConsoleVisible] = useState(readVConsoleVisible);
  const [notifications, setNotifications] = useState<WorkbenchNotificationSettings | null>(null);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  const [notificationLoading, setNotificationLoading] = useState(true);
  const [notificationSaving, setNotificationSaving] = useState<string | null>(null);
  const [notificationRevision, setNotificationRevision] = useState(0);
  const [shakeEnabled, setShakeEnabled] = useState(readMobileShakeEnabled);
  const [shakeBusy, setShakeBusy] = useState(false);
  const [shakeError, setShakeError] = useState("");
  const [useHttps, setUseHttps] = useState(() => readBridgeNetworkSettings().useHttps);
  const [httpsBusy, setHttpsBusy] = useState(false);
  const [httpsError, setHttpsError] = useState("");
  const [nativePreferences, setNativePreferences] = useState<MobileNotificationPreferences>(readMobileNotificationPreferences);
  const [nativePermission, setNativePermission] = useState("读取中");
  const [nativeBusy, setNativeBusy] = useState(false);
  const [nativeError, setNativeError] = useState("");
  const iosSshSettingsAvailable = isMobileApp() && getNativeSshPlatform() === "ios";
  const [sshProfiles, setSshProfiles] = useState<SshProfileOption[]>([]);
  const [defaultSshProfileId, setDefaultSshProfileId] = useState<string | null>(null);
  const [sshSettingsLoading, setSshSettingsLoading] = useState(false);
  const [sshSettingsSaving, setSshSettingsSaving] = useState(false);
  const [sshSettingsError, setSshSettingsError] = useState("");
  useEffect(() => {
    if (isMobileApp()) void getMobileNotificationPermission().then(setNativePermission).catch(() => setNativePermission("暂不可读"));
  }, []);
  useEffect(() => {
    if (!iosSshSettingsAvailable) return;
    let active = true;
    setSshSettingsLoading(true);
    setSshSettingsError("");
    void Promise.all([listNativeSshOptions(), getNativeSshDefaultProfile()]).then(([options, profileId]) => {
      if (!active) return;
      setSshProfiles(options.profiles.filter((profile) => profile.keyId));
      setDefaultSshProfileId(profileId);
    }).catch((cause: unknown) => {
      if (active) setSshSettingsError(cause instanceof Error ? cause.message : "无法读取默认 SSH 主机设置。");
    }).finally(() => { if (active) setSshSettingsLoading(false); });
    return () => { active = false; };
  }, [iosSshSettingsAvailable]);
  const updateNative = (patch: Partial<Omit<MobileNotificationPreferences, "enabledAt">>): void => {
    if (nativeBusy) return;
    setNativeBusy(true); setNativeError("");
    void updateMobileNotificationPreferences(patch).then(setNativePreferences).then(() => getMobileNotificationPermission()).then(setNativePermission)
      .catch((cause: unknown) => setNativeError(cause instanceof Error ? cause.message : "原生通知设置失败。" )).finally(() => setNativeBusy(false));
  };

  const updateHttps = (enabled: boolean): void => {
    if (httpsBusy) return;
    setHttpsBusy(true); setHttpsError("");
    const current = readBridgeNetworkSettings();
    try {
      saveBridgeNetworkSettings({ ...current, useHttps: enabled });
      void applyConfiguredBridgeOrigin().then(() => {
        setUseHttps(enabled);
      }).catch((cause: unknown) => {
        setUseHttps(enabled);
        setHttpsError(cause instanceof Error ? `HTTPS 配置已保存，但当前连接尚未切换：${cause.message}` : "HTTPS 配置已保存，但当前连接尚未切换。请重新打开 App 后重试。");
      }).finally(() => setHttpsBusy(false));
    } catch (cause) {
      setHttpsError(cause instanceof Error ? cause.message : "HTTPS 配置保存失败。");
      setHttpsBusy(false);
    }
  };

  const updateDefaultSshProfile = (profileId: string): void => {
    if (sshSettingsSaving) return;
    setSshSettingsSaving(true);
    setSshSettingsError("");
    void setNativeSshDefaultProfile(profileId || null).then(setDefaultSshProfileId)
      .catch((cause: unknown) => setSshSettingsError(cause instanceof Error ? cause.message : "默认 SSH 主机保存失败。"))
      .finally(() => setSshSettingsSaving(false));
  };

  const loadNotifications = useCallback(async (): Promise<void> => {
    setNotificationLoading(true);
    setNotificationError(null);
    try {
      const result = await fetchWorkbenchSettings();
      setNotifications(result.settings.notifications);
    } catch (error) {
      setNotificationError(error instanceof Error ? error.message : String(error));
    } finally {
      setNotificationLoading(false);
    }
  }, []);

  useEffect(() => { void loadNotifications(); }, [loadNotifications, notificationRevision]);

  const updateNotification = async (key: keyof WorkbenchNotificationSettings, checked: boolean): Promise<void> => {
    if (notificationSaving || !notifications) return;
    if (key === "browser" && checked) {
      if (typeof Notification === "undefined") {
        setNotificationError("此浏览器不支持系统通知。");
        return;
      }
      if (Notification.permission !== "granted") {
        let permission: NotificationPermission;
        try { permission = await Notification.requestPermission(); }
        catch (error) {
          setNotificationError(error instanceof Error ? error.message : "无法请求浏览器通知权限。");
          return;
        }
        if (permission !== "granted") {
          setNotificationError(permission === "denied" ? "浏览器已拒绝通知权限，请在浏览器设置中开启后重试。" : "未授予浏览器通知权限。偏好未更改。");
          return;
        }
      }
    }
    setNotificationSaving(key);
    setNotificationError(null);
    try {
      const result = await updateWorkbenchSettings({ [key]: checked });
      setNotifications(result.settings.notifications);
    } catch (error) {
      setNotificationError(error instanceof Error ? error.message : String(error));
    } finally {
      setNotificationSaving(null);
    }
  };

  return (
    <main className="page-main system-settings-page">
      <h1>系统设置</h1>
      <SystemWebUpdate />
      <section className="system-settings-panel" aria-label="界面设置">
        {isMobileApp() ? <>
          <label className="system-settings-row"><span>大幅摇晃两下切换环境</span><input type="checkbox" checked={shakeEnabled} disabled={shakeBusy} onChange={(event) => {
            const enabled = event.target.checked;
            setShakeBusy(true); setShakeError("");
            void setMobileShakeEnabled(enabled).then(() => setShakeEnabled(enabled)).catch((cause: unknown) => {
              setShakeError(cause instanceof Error ? cause.message : "无法更改摇一摇设置。");
            }).finally(() => setShakeBusy(false));
          }} /></label>
          {shakeError ? <p className="workbench-page-error" role="alert">{shakeError}</p> : null}
          <label className="system-settings-row" htmlFor="system-settings-use-https">
            <span>使用 HTTPS 连接 Bridge</span>
            <input id="system-settings-use-https" type="checkbox" checked={useHttps} disabled={httpsBusy} onChange={(event) => updateHttps(event.currentTarget.checked)} />
          </label>
          <p className="workbench-settings-note">默认使用 HTTP；开启后会将局域网 Bridge 地址同步为 HTTPS，HTTPS 证书必须已在手机上受信任。</p>
          {httpsError ? <p className="workbench-page-error" role="alert">{httpsError}</p> : null}
        </> : null}
        {iosSshSettingsAvailable ? <>
          <label className="system-settings-row" htmlFor="system-settings-default-ssh-profile">
            <span>默认 SSH 主机</span>
            <select
              id="system-settings-default-ssh-profile"
              value={defaultSshProfileId ?? ""}
              disabled={sshSettingsLoading || sshSettingsSaving || sshProfiles.length === 0}
              onChange={(event) => updateDefaultSshProfile(event.currentTarget.value)}
            >
              <option value="">自动选择第一个可用主机</option>
              {sshProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.label} · {profile.username}@{profile.host}:{profile.port}</option>)}
            </select>
          </label>
          <p className="workbench-settings-note">Siri 的“打开远程终端”会使用此主机；SSH 私钥仍只保存在 iPhone 原生密钥库中。</p>
          {sshSettingsLoading ? <p className="workbench-muted">正在读取 SSH 主机…</p> : null}
          {!sshSettingsLoading && sshProfiles.length === 0 ? <p className="workbench-settings-note">尚未保存带私钥的 SSH 主机，请先进入“SSH / Mac”完成配置。</p> : null}
          {sshSettingsError ? <p className="workbench-page-error" role="alert">{sshSettingsError}</p> : null}
        </> : null}
        <label className="system-settings-row" htmlFor="system-settings-theme-mode">
          <span>主题颜色</span>
          <select
            id="system-settings-theme-mode"
            value={mode}
            onChange={(event) => setMode(event.target.value as ThemeMode)}
          >
            <option value="system">跟随系统</option>
            <option value="dark">深色</option>
            <option value="light">浅色</option>
          </select>
        </label>
        <SessionManagerToggle />
        {import.meta.env.DEV ? (
          <label className="system-settings-row" htmlFor="system-settings-vconsole-visible">
            <span>显示 VConsole</span>
            <input
              id="system-settings-vconsole-visible"
              type="checkbox"
              checked={vConsoleVisible}
              onChange={(event) => {
                const visible = event.currentTarget.checked;
                setVConsoleVisible(visible);
                writeVConsoleVisible(visible);
              }}
            />
          </label>
        ) : null}
      </section>
      {isMobileApp() ? <section className="system-settings-notifications" aria-label="本机原生通知">
        <h2>本机原生通知与恢复</h2><p className="workbench-settings-note">设置只作用当前环境和当前设备。系统权限：{nativePermission}。前台检测到新事件后发原生通知；后台即时推送尚未配置，不承诺退出 App 后获知新事件。</p>
        <NotificationPreferenceRow title="启用本机原生通知" description="仅提示有新动态；点击后验证环境和设备并打开关联页面。" checked={nativePreferences.enabled} disabled={nativeBusy} onChange={(enabled) => updateNative({ enabled })} />
        {([ ["completion", "完成通知"], ["failure", "失败通知"], ["action", "待处理通知"] ] as const).map(([key, title]) => <NotificationPreferenceRow key={key} title={title} description="在当前设备接收此类事件；站内记录不受本开关影响。" checked={nativePreferences[key]} disabled={nativeBusy} onChange={(enabled) => updateNative({ [key]: enabled })} />)}
        <NotificationPreferenceRow title="恢复上次工作页面" description="按环境和设备恢复；通知、分享及显式打开目标优先，不恢复执行操作。" checked={nativePreferences.restoreLocation} disabled={nativeBusy} onChange={(restoreLocation) => updateNative({ restoreLocation })} />
        {nativeError ? <p className="workbench-page-error" role="alert">{nativeError}</p> : null}
      </section> : null}
      {isIphoneOtaSurface() ? <IOSOtaPanel /> : null}
      <CrashDiagnosticsPanel />
      <section className="system-settings-notifications" aria-label="通知偏好">
        <header className="workbench-page-header">
          <div><h2>通知偏好</h2><p className="workbench-settings-note">{isMobileApp() ? "以下事件类别由后端保存；本机原生通知另由上方设备设置控制。待处理中心始终可查看已有记录。" : "站内通知保留在任务面板；浏览器通知在页面打开时检查新通知，并需要浏览器授权。"}</p></div>
          <button type="button" onClick={() => setNotificationRevision((value) => value + 1)} disabled={notificationLoading}>刷新</button>
        </header>
        {notificationError ? <div className="workbench-page-error" role="alert">{notificationError}<button type="button" onClick={() => setNotificationRevision((value) => value + 1)}>重试</button></div> : null}
        <section className="system-settings-panel" aria-label="任务通知开关">
          {notificationLoading && !notifications ? <p className="workbench-muted">正在读取通知偏好…</p> : null}
          {notifications ? <>
            <NotificationPreferenceRow title="任务完成" description="任务执行完成时显示站内通知。" checked={notifications.completion} disabled={notificationSaving !== null} onChange={(checked) => void updateNotification("completion", checked)} />
            <NotificationPreferenceRow title="任务失败" description="任务执行失败时显示站内通知。" checked={notifications.failure} disabled={notificationSaving !== null} onChange={(checked) => void updateNotification("failure", checked)} />
            <NotificationPreferenceRow title="等待处理" description="有问题或审批需要处理时显示站内通知。" checked={notifications.action} disabled={notificationSaving !== null} onChange={(checked) => void updateNotification("action", checked)} />
            <NotificationPreferenceRow title={isMobileApp() ? "Web 通知兼容偏好（原有）" : "浏览器系统通知"} description={isMobileApp() ? "此项不控制 App 原生通知；原生权限与开关见上方本机设置。" : typeof Notification === "undefined" ? "此浏览器不支持系统通知。" : `浏览器权限：${Notification.permission}`} checked={notifications.browser} disabled={notificationSaving !== null || typeof Notification === "undefined"} onChange={(checked) => void updateNotification("browser", checked)} />
          </> : !notificationLoading && !notificationError ? <p className="workbench-muted">通知偏好暂不可用。</p> : null}
        </section>
      </section>
    </main>
  );
}

function NotificationPreferenceRow({ title, description, checked, disabled, onChange }: {
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}): ReactElement {
  return <div className="workbench-settings-row">
    <label><span>{title}</span><small>{description}</small></label>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} aria-label={title} />
  </div>;
}
