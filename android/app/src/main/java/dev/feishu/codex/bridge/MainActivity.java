package dev.feishu.codex.bridge;

import android.os.Bundle;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

public class MainActivity extends BridgeConnectBotSshActivity {
    private BridgeAutoVpnController autoVpn;
    private BridgeWebBundleStore webUpdates;
    private boolean foreground;
    private final android.os.Handler webTimer = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable webRollback = () -> {
        if (foreground && bridge != null && webUpdates.onTrial()) serveWebRoot(webUpdates.launch());
    };

    private void serveWebRoot(java.io.File root) {
        if (root == null) bridge.setServerAssetPath("public");
        else bridge.setServerBasePath(root.getAbsolutePath());
    }

    @Override
    public void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        if (!"dev.feishu.codex.bridge.ROLLBACK_WEB".equals(intent.getAction()) || webUpdates == null) return;
        long target = webUpdates.status().optLong("rollbackTarget");
        android.app.AlertDialog.Builder dialog = new android.app.AlertDialog.Builder(this).setTitle("回退 Web 资源包");
        if (target > 0) {
            dialog.setMessage("回退到手机上保存的页面版本 " + target + " 并重新打开页面？")
                .setPositiveButton("回退", (d, which) -> {
                    try {
                        webUpdates.requestRollback();
                        applyPendingWebUpdate();
                    } catch (Exception e) {
                        android.widget.Toast.makeText(this, e.getLocalizedMessage(), android.widget.Toast.LENGTH_LONG).show();
                    }
                }).setNegativeButton("取消", null);
        } else dialog.setMessage("当前已使用安装包内置页面。").setPositiveButton("关闭", null);
        dialog.show();
    }

    private void armWebWatchdog() {
        webTimer.removeCallbacks(webRollback);
        if (foreground && webUpdates.onTrial()) webTimer.postDelayed(webRollback, 30_000);
    }

    public boolean applyPendingWebUpdate() {
        if (!foreground || bridge == null || webUpdates.status().optLong("pending") == 0) return false;
        serveWebRoot(webUpdates.launch());
        armWebWatchdog();
        return true;
    }
    private final Runnable sshVpnRecovery = () -> {
        if (autoVpn != null) autoVpn.requestSshRecovery();
    };
    @Override
    protected boolean isEmbeddedSshHost() {
        return true;
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        if (savedInstanceState != null && savedInstanceState.getBoolean("bridgeShareDurable", false)) {
            getIntent().putExtra("bridgeShareCaptured", true);
            getIntent().putExtra("bridgeShareDurable", true);
        }
        webUpdates = BridgeWebUpdates.store(this);
        java.io.File root = webUpdates.initialRoot();
        bridgeBuilder.setServerPath(root == null
            ? new com.getcapacitor.ServerPath(com.getcapacitor.ServerPath.PathType.ASSET_PATH, "public")
            : new com.getcapacitor.ServerPath(com.getcapacitor.ServerPath.PathType.BASE_PATH, root.getAbsolutePath()));
        registerPlugin(BridgeReadOnlyWebView.class);
        registerPlugin(BridgeWebUpdatePlugin.class);
        registerPlugin(BridgeCredentialsPlugin.class);
        registerPlugin(BridgeUpdaterPlugin.class);
        registerPlugin(BridgeShareInboxPlugin.class);
        registerPlugin(BridgeNativeThemePlugin.class);
        registerPlugin(BridgeRemoteDesktopPlugin.class);
        registerPlugin(BridgeNearbyTransferPlugin.class);
        registerPlugin(BridgeComposerDataPlugin.class);
        registerPlugin(BridgeConnectBotSSHPlugin.class);
        registerPlugin(BridgeMotionPlugin.class);
        registerPlugin(BridgeAutoVpnPlugin.class);
        super.onCreate(savedInstanceState);
        autoVpn = new BridgeAutoVpnController(this, () -> {
            if (bridge != null) {
                bridge.getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('bridge:mobile-vpn-reachable'));" +
                    "window.dispatchEvent(new Event('bridge:mobile-resume'));" +
                    "window.dispatchEvent(new Event('online'));", null);
            }
        }, () -> {
            if (bridge != null) {
                bridge.getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('bridge:mobile-vpn-target-unreachable'))", null);
            }
        });
        BridgeAutoVpnRecoverySignal.INSTANCE.attach(sshVpnRecovery);
    }

    void requestAutoVpn(BridgeVpnTarget target) {
        if (autoVpn != null) autoVpn.request(target);
    }

    void configureAutoVpn(java.util.List<String> bypassWifiSsids) {
        if (autoVpn != null) autoVpn.configure(bypassWifiSsids);
    }

    java.util.concurrent.CompletableFuture<String> checkAutoVpn(java.util.List<String> bypassWifiSsids) {
        if (autoVpn != null) return autoVpn.checkManually(bypassWifiSsids);
        java.util.concurrent.CompletableFuture<String> unavailable = new java.util.concurrent.CompletableFuture<>();
        unavailable.completeExceptionally(new IllegalStateException("VPN 控制器不可用，请重新打开 App。"));
        return unavailable;
    }

    void requestCurrentWifi(PluginCall call) {
        if (autoVpn == null) {
            call.resolve(new JSObject().put("ssid", ""));
            return;
        }
        autoVpn.readCurrentWifiSsid().whenComplete((ssid, error) -> runOnUiThread(() -> {
            if (error != null) {
                call.reject("无法读取当前 Wi-Fi。", "WIFI_READ_FAILED");
                return;
            }
            call.resolve(new JSObject().put("ssid", ssid == null ? "" : ssid));
        }));
    }

    @Override
    public void onResume() {
        super.onResume();
        foreground = true;
        armWebWatchdog();
        if (autoVpn != null) autoVpn.onResume();
    }

    @Override
    public void onPause() {
        foreground = false;
        webTimer.removeCallbacks(webRollback);
        if (autoVpn != null) autoVpn.onPause();
        super.onPause();
    }

    @Override
    public void onDestroy() {
        BridgeAutoVpnRecoverySignal.INSTANCE.detach(sshVpnRecovery);
        if (autoVpn != null) autoVpn.close();
        super.onDestroy();
    }

    @Override
    public void onSaveInstanceState(Bundle outState) {
        outState.putBoolean("bridgeShareDurable", getIntent().getBooleanExtra("bridgeShareDurable", false));
        super.onSaveInstanceState(outState);
    }
}
