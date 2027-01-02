import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppWebUpdateContext, AppWebUpdateDialog, publishedWebRelease, webReleaseActions } from "../web/src/AppWebUpdateDialog.js";
import type { MobileAppView, MobileWebBuildStatus } from "../web/src/api.js";
import type { useMobileWebUpdate } from "../web/src/MobileWebUpdate.js";

const release = { build: 102, revision: "b".repeat(64), size: 1572864, notes: "修复手机页面" };
const submitted = { appId: "bjump", startedAt: "2026-12-29T11:00:00Z", previousRevision: "a".repeat(64), notes: release.notes };
const view = (web: Partial<MobileWebBuildStatus> = {}): MobileAppView => ({
  app: { id: submitted.appId, name: "bjump", enabled: true, ios: null, android: null, created_at: "", updated_at: "" },
  ios: null, android: null,
  web: { state: "succeeded", startedAt: submitted.startedAt, available: true, sourcePath: "/fixture", latest: release, ...web },
});

describe("App management Web release prompt", () => {
  test("only a new successful publication of the submitted job can open the prompt", () => {
    expect(publishedWebRelease([view()], null)).toBeNull();
    expect(publishedWebRelease([view()], { ...submitted, appId: "other" })).toBeNull();
    expect(publishedWebRelease([view({ startedAt: "another job" })], submitted)).toBeNull();
    expect(publishedWebRelease([view({ startedAt: undefined })], { ...submitted, startedAt: undefined })).toBeNull();
    for (const state of ["idle", "running", "failed"] as const) {
      expect(publishedWebRelease([view({ state })], submitted)).toBeNull();
    }
    expect(publishedWebRelease([view({ latest: null })], submitted)).toBeNull();
    expect(publishedWebRelease([view({ latest: { ...release, revision: submitted.previousRevision } })], submitted)).toBeNull();
    expect(publishedWebRelease([view({ latest: { ...release, notes: "另一次发布" } })], submitted)).toBeNull();
    expect(publishedWebRelease([view()], submitted)).toEqual(release);
    expect(publishedWebRelease([view()], { ...submitted, previousRevision: undefined })).toEqual(release);
  });

  const status = { enabled: true, current: 101, builtin: 100, pending: 0, rejected: 0, rollbackPending: false, rollbackTarget: 100, restoredFrom: 0 };
  const candidate = { ...release, server: "https://bridge.fixture", envelope: { manifest: "", signature: "" },
    available: true, features: [], minBridgeProtocol: 1 };
  const dialog = <AppWebUpdateDialog release={release} onClose={() => {}} />;
  const noop = async () => {};
  const baseUpdate = { status, candidate, busy: false, message: "", error: "", check: noop, download: noop, apply: noop, rollback: noop };
  const render = (props: Partial<ReturnType<typeof useMobileWebUpdate>>, canApply = true, autoDownload = false) => {
    const update = { ...baseUpdate, ...props };
    return renderToStaticMarkup(<AppWebUpdateContext.Provider value={{ update, canApply }}>
      {autoDownload ? <AppWebUpdateDialog release={release} autoDownload onClose={() => {}} /> : dialog}
    </AppWebUpdateContext.Provider>);
  };

  test("only the settings shortcut automatically downloads a matching, available build", () => {
    const next = (props: Partial<ReturnType<typeof useMobileWebUpdate>>) =>
      webReleaseActions(release, { ...baseUpdate, ...props }, true).automatic;
    expect(next({ candidate: null })).toBe("check");
    expect(next({ candidate: { ...candidate, revision: "previous" } })).toBe("check");
    expect(next({ candidate: { ...candidate, build: 103 } })).toBe("check");
    expect(next({ candidate: { ...candidate, available: false } })).toBe("check");
    expect(next({})).toBe("download");
    expect(next({ busy: true })).toBeNull();
    expect(next({ status: null })).toBeNull();
    expect(next({ status: { ...status, enabled: false } })).toBeNull();
    expect(next({ status: { ...status, rollbackPending: true } })).toBeNull();
    expect(next({ status: { ...status, current: release.build } })).toBeNull();
    expect(next({ status: { ...status, pending: release.build } })).toBeNull();
    expect(next({ status: { ...status, pending: release.build + 1 } })).toBeNull();
    expect(webReleaseActions(release, baseUpdate, false).automatic).toBeNull();
    expect(webReleaseActions(release, undefined, true).automatic).toBeNull();
  });

  test("the settings dialog shows progress, retry and verified activation in separate stages", () => {
    const downloading = render({ busy: true, message: "正在下载 42%" }, true, true);
    expect(downloading).toContain("正在下载 42%");
    expect(downloading).not.toContain("重试下载");
    expect(downloading).not.toContain("现在启用");
    expect(downloading).toMatch(/disabled=""[^>]*>稍后/);
    const failed = render({ error: "校验失败" }, true, true);
    expect(failed).toContain("校验失败");
    expect(failed).toContain("重试下载");
    const ready = render({ status: { ...status, pending: release.build }, candidate: null }, true, true);
    expect(ready).toContain("现在启用");
    expect(ready).toContain("下次启动时启用");
  });

  test("offers a matching download and never activates an unrelated pending version", () => {
    const html = render({ status: { ...status, pending: 101 } });
    expect(html).toContain("1.5 MiB");
    expect(html).toContain(release.notes);
    expect(html).toContain("下载页面更新");
    expect(html).toContain("稍后");
    expect(html).not.toContain("现在启用");
    expect(render({ candidate: { ...candidate, revision: "stale" } })).not.toContain("下载页面更新");
    expect(render({ candidate: { ...candidate, build: 103 } })).not.toContain("下载页面更新");
    expect(render({ status: { ...status, current: 103 } })).not.toContain("下载页面更新");
    expect(render({ candidate: null, error: "网络不可用" })).toContain("检查页面更新");
    expect(render({ busy: true, message: "正在下载 50%" })).toContain("正在下载 50%");
  });

  test("only a verified, matching pending build offers immediate or deferred activation", () => {
    const pending = { status: { ...status, pending: release.build }, candidate: null };
    expect(render(pending)).toContain("下次启动时启用");
    expect(render(pending)).toContain("现在启用");
    expect(render(pending)).not.toContain("下载页面更新");
    expect(render(pending, false)).toMatch(/disabled=""[^>]*>现在启用/);
    expect(render({ status: { ...pending.status, rollbackPending: true } })).not.toContain("现在启用");
    expect(render({ status: { ...pending.status, enabled: false } })).not.toContain("现在启用");
  });

  test("browsers and older Apps get instructions without native actions", () => {
    const browser = renderToStaticMarkup(dialog);
    expect(browser).toContain("请在手机 App");
    expect(render({ status: null })).toContain("支持页面更新的 App 版本");
    for (const html of [browser, render({ status: null }), render({ status: { ...status, enabled: false } })]) {
      expect(html).not.toContain("下载页面更新");
      expect(html).not.toContain("现在启用");
    }
  });
});
