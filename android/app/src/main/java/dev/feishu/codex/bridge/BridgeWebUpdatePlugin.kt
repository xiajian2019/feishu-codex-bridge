package dev.feishu.codex.bridge

import android.content.Context
import androidx.core.content.pm.PackageInfoCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.util.Base64
import org.json.JSONObject

object BridgeWebUpdates {
    private var instance: BridgeWebBundleStore? = null
    @JvmStatic @Synchronized fun store(ctx: Context): BridgeWebBundleStore {
        return instance ?: run {
            val shell = runCatching { ctx.assets.open("public/bridge-shell.json").bufferedReader().use { JSONObject(it.readText()) } }.getOrNull()
            val code = PackageInfoCompat.getLongVersionCode(ctx.packageManager.getPackageInfo(ctx.packageName, 0))
            BridgeWebBundleStore(File(ctx.noBackupFilesDir, "web-updates"), shell?.optLong("build") ?: 0L,
                shell?.optString("publicKey")?.takeIf { it.isNotEmpty() && it != "null" }, code).also { instance = it }
        }
    }
}

@CapacitorPlugin(name = "WebView")
class BridgeReadOnlyWebView : Plugin() {
    @PluginMethod fun getServerBasePath(call: PluginCall) = call.resolve(JSObject().put("path", bridge.serverBasePath))
    @PluginMethod fun setServerBasePath(call: PluginCall) = call.reject("页面目录由 App 验签后选择。")
    @PluginMethod fun setServerAssetPath(call: PluginCall) = call.reject("页面目录由 App 验签后选择。")
    @PluginMethod fun persistServerBasePath(call: PluginCall) = call.reject("页面目录由 App 验签后选择。")
}

@CapacitorPlugin(name = "BridgeWebUpdate")
class BridgeWebUpdatePlugin : Plugin() {
    private fun run(call: PluginCall, block: (BridgeWebBundleStore) -> JSONObject) {
        try { call.resolve(JSObject.fromJSONObject(block(BridgeWebUpdates.store(context)))) }
        catch (e: Exception) { call.reject(e.localizedMessage ?: "页面更新失败。") }
    }
    @PluginMethod fun status(call: PluginCall) = run(call) { it.status() }
    @PluginMethod fun inspect(call: PluginCall) = run(call) { it.inspect(call.data) }
    @PluginMethod fun begin(call: PluginCall) = run(call) { JSONObject().put("id", it.begin(call.data)) }
    @PluginMethod fun append(call: PluginCall) = run(call) {
        val data = requireNotNull(call.getString("bytes"))
        require(data.length <= 350000) { "下载分片过大。" }
        it.append(requireNotNull(call.getString("id")), Base64.getDecoder().decode(data)); JSONObject()
    }
    @PluginMethod fun finish(call: PluginCall) = run(call) { it.finish(requireNotNull(call.getString("id"))); it.status() }
    @PluginMethod fun abort(call: PluginCall) = run(call) { it.abort(requireNotNull(call.getString("id"))); JSONObject() }
    @PluginMethod fun ready(call: PluginCall) = run(call) { it.ready(call.data.getLong("build")); JSONObject() }
    @PluginMethod fun requestRollback(call: PluginCall) = run(call) { it.requestRollback(); it.status() }
    @PluginMethod fun apply(call: PluginCall) {
        activity.runOnUiThread {
            if ((activity as? MainActivity)?.applyPendingWebUpdate() == true) call.resolve()
            else call.reject("没有可启用的页面更新。")
        }
    }
}
