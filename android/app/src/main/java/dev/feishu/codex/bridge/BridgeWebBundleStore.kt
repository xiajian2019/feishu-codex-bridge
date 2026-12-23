package dev.feishu.codex.bridge

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import java.util.UUID
import org.json.JSONObject

/** Called on the Capacitor plugin thread and the activity lifecycle thread. */
class BridgeWebBundleStore(private val root: File, private val builtin: Long, key: String?, private val nativeBuild: Long) {
    private val publicKey = key?.let { runCatching {
        KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.getDecoder().decode(it)))
    }.getOrNull() }
    private val binary = "$nativeBuild/$builtin/$key"
    private val stateFile = File(root, "state.json")
    private var state = runCatching { JSONObject(stateFile.readText()).takeIf { it.optString("binary") == binary } }.getOrNull()
        ?: JSONObject().put("binary", binary).put("highest", builtin)
    private var running = 0L
    private var launched = false
    private data class Asset(val path: String, val size: Int, val hash: String)
    private data class Manifest(val build: Long, val assets: List<Asset>, val size: Int, val info: JSONObject)
    private data class Download(val id: String, val envelope: JSONObject, val manifest: Manifest, val dir: File, val output: FileOutputStream, var written: Int = 0)
    private var download: Download? = null

    private fun save(next: JSONObject) {
        Files.createDirectories(root.toPath())
        val tmp = File(root, ".state.tmp")
        FileOutputStream(tmp).use { it.write(next.toString().toByteArray()); it.fd.sync() }
        Files.move(tmp.toPath(), stateFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        state = next
    }
    private fun next() = JSONObject(state.toString())
    private fun hex(data: ByteArray) = data.joinToString("") { "%02x".format(it) }
    private fun decode(e: JSONObject): Manifest {
        val raw64 = e.getString("manifest")
        val sig64 = e.getString("signature")
        require(raw64.length <= 350000 && sig64.length <= 128) { "页面清单过大。" }
        val raw = Base64.getDecoder().decode(raw64)
        require(raw.size <= 262144 && Signature.getInstance("SHA256withECDSA").run {
            initVerify(requireNotNull(publicKey) { "此安装包未配置页面签名公钥。" })
            update(raw); verify(Base64.getDecoder().decode(sig64))
        }) { "页面签名验证失败。" }
        val m = JSONObject(String(raw, Charsets.UTF_8))
        require(m.getInt("schema") == 1 && m.getString("appId") == "dev.feishu.codex.bridge" &&
            m.getInt("nativeApi") == 1 && m.getInt("minIosBuild") > 0 &&
            m.getLong("minAndroidBuild") in 1..nativeBuild) { "此页面需要更新版本的 App。" }
        val build = m.getLong("build")
        val files = m.getJSONArray("files")
        require(build in 1..9_007_199_254_740_991L && m.getInt("minBridgeProtocol") > 0 && m.getString("notes").length <= 2048 &&
            m.getJSONArray("features").length() <= 100 && files.length() <= 2048) { "页面清单无效。" }
        var size = 0
        val seen = mutableSetOf<String>()
        val assets = (0 until files.length()).map { i ->
            val f = files.getJSONObject(i)
            val path = f.getString("path")
            val bytes = f.getLong("size")
            val hash = f.getString("sha256")
            require(path.length <= 240 && (path == "index.html" || assetPattern.matches(path)) && seen.add(path.lowercase()) &&
                bytes in 0L..(64L * 1024 * 1024 - size) && hashPattern.matches(hash)) { "页面文件清单无效。" }
            size += bytes.toInt()
            Asset(path, bytes.toInt(), hash)
        }
        require("index.html" in seen) { "页面缺少入口文件。" }
        val revision = hex(MessageDigest.getInstance("SHA-256").digest(raw))
        val info = JSONObject().put("revision", revision).put("size", size).put("build", build).put("notes", m.getString("notes"))
            .put("minBridgeProtocol", m.getInt("minBridgeProtocol")).put("features", m.getJSONArray("features"))
        return Manifest(build, assets, size, info)
    }
    @Synchronized fun inspect(e: JSONObject): JSONObject = decode(e).let {
        it.info.put("available", it.build > maxOf(builtin, state.optLong("highest")))
    }
    @Synchronized fun status(): JSONObject {
        val target = (if (onTrial()) state.optLong("good") else state.optLong("previous")).takeIf { it > 0L } ?: builtin
        val restoring = state.optBoolean("restorePrevious")
        val s = JSONObject().put("enabled", publicKey != null).put("builtin", builtin).put("current", if (running == 0L) builtin else running)
            .put("pending", if (restoring) target else state.optLong("pending")).put("rejected", state.optLong("rejected"))
            .put("rollbackTarget", if (running == 0L) 0L else target).put("rollbackPending", restoring).put("restoredFrom", state.optLong("restoredFrom"))
        if (running != 0L) runCatching {
            val info = readRelease(running).info
            s.put("minBridgeProtocol", info.getInt("minBridgeProtocol")).put("features", info.getJSONArray("features"))
        }
        return s
    }
    @Synchronized fun begin(e: JSONObject): String {
        val m = decode(e)
        require(download == null && !onTrial() && !state.optBoolean("restorePrevious") && m.build > maxOf(builtin, state.optLong("highest"))) { "此版本已处理或有更新正在进行。" }
        val id = UUID.randomUUID().toString()
        val dir = File(root, "stage-$id")
        Files.createDirectories(dir.toPath())
        download = Download(id, e, m, dir, FileOutputStream(File(dir, "payload.bin")))
        return id
    }
    @Synchronized fun append(id: String, bytes: ByteArray) {
        val d = requireNotNull(download)
        require(d.id == id && bytes.size in 1..262144 && bytes.size <= d.manifest.size - d.written) { "页面下载长度无效。" }
        d.output.write(bytes); d.written += bytes.size
    }
    @Synchronized fun abort(id: String) {
        val d = download ?: return
        if (d.id == id) {
            runCatching { d.output.close() }; d.dir.deleteRecursively(); download = null
        }
    }
    @Synchronized fun finish(id: String) {
        val d = requireNotNull(download)
        require(d.id == id) { "下载已失效。" }
        try {
            require(d.written == d.manifest.size) { "页面包下载不完整。" }
            d.output.close()
            val payload = File(d.dir, "payload.bin")
            val buffer = ByteArray(65536)
            payload.inputStream().buffered().use { input ->
                for (a in d.manifest.assets) {
                    val file = File(File(d.dir, "www"), a.path)
                    Files.createDirectories(file.parentFile!!.toPath())
                    val hash = MessageDigest.getInstance("SHA-256")
                    file.outputStream().use { writer ->
                        var left = a.size
                        while (left > 0) {
                            val n = input.read(buffer, 0, minOf(left, buffer.size))
                            require(n > 0) { "页面文件不完整。" }
                            hash.update(buffer, 0, n); writer.write(buffer, 0, n); left -= n
                        }
                    }
                    require(hex(hash.digest()) == a.hash) { "页面文件摘要不匹配。" }
                }
            }
            Files.delete(payload.toPath())
            File(d.dir, "release.json").writeText(d.envelope.toString())
            val target = File(root, d.manifest.build.toString())
            if (target.exists()) target.deleteRecursively()
            Files.move(d.dir.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE)
            save(next().put("pending", d.manifest.build).put("highest", d.manifest.build))
            clean()
        } finally { abort(id) }
    }
    private fun readRelease(build: Long) = decode(JSONObject(File(File(root, build.toString()), "release.json").readText()))
    private fun checkedRoot(build: Long): File? {
        if (build == 0L) return null // built-in assets
        val m = readRelease(build)
        require(m.build == build && build > builtin)
        val www = File(File(root, build.toString()), "www")
        require(www.canonicalFile == File(root.canonicalFile, "$build/www"))
        val expected = m.assets.associateBy { it.path }
        val seen = mutableSetOf<String>()
        for (file in www.walkTopDown()) {
            require(!Files.isSymbolicLink(file.toPath()))
            if (file.isDirectory) continue
            val path = file.relativeTo(www).invariantSeparatorsPath
            val asset = requireNotNull(expected[path])
            require(file.isFile && file.length() == asset.size.toLong())
            val hash = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { stream ->
                val buf = ByteArray(65536)
                while (true) { val n = stream.read(buf); if (n < 0) break; hash.update(buf, 0, n) }
            }
            require(hex(hash.digest()) == asset.hash)
            seen.add(path)
        }
        require(seen == expected.keys)
        return www
    }
    private fun clean() {
        val keep = listOf(state.optLong("good"), state.optLong("previous"), state.optLong("pending"), state.optLong("trial"), running)
        root.listFiles()?.forEach {
            if ((it.name.toLongOrNull()?.let { b -> b !in keep } == true) || (it.name.startsWith("stage-") && it != download?.dir)) it.deleteRecursively()
        }
    }
    @Synchronized fun onTrial() = running != 0L && running == state.optLong("trial")
    @Synchronized fun initialRoot(): File? {
        if (!launched) { launched = true; return launch() }
        return if (running == 0L) null else File(root, "$running/www")
    }
    @Synchronized fun requestRollback() {
        require(running > 0 && download == null) { "当前没有可回退的页面，或下载尚未完成。" }
        save(next().put("restorePrevious", true).put("pending", 0L))
    }
    @Synchronized fun launch(): File? {
        val next = next()
        if (next.optBoolean("restorePrevious")) {
            next.put("restoredFrom", next.optLong("trial").takeIf { it > 0 } ?: next.optLong("good"))
            if (next.optLong("trial") == 0L) next.put("good", next.optLong("previous")).put("previous", 0L)
            next.put("trial", 0L).put("rejected", 0L).put("pending", 0L).put("restorePrevious", false)
        }
        val trial = next.optLong("trial")
        if (trial != 0L) next.put("rejected", trial).put("trial", 0L)
        val candidate = next.optLong("pending")
        next.put("pending", 0L)
        if (candidate != 0L) {
            val dir = runCatching { checkedRoot(candidate) }.getOrNull()
            if (dir != null) {
                if (runCatching { save(next.put("trial", candidate)) }.isFailure) { running = 0; return null }
                running = candidate; clean(); return dir
            }
            next.put("rejected", candidate)
        }
        var good = next.optLong("good")
        val dir = runCatching { checkedRoot(good) }.getOrElse {
            next.put("rejected", good); good = next.optLong("previous"); next.put("previous", 0)
            runCatching { checkedRoot(good) }.getOrElse { good = 0; null }
        }
        if (runCatching { save(next.put("good", good)) }.isFailure) { running = 0; return null }
        running = good; clean(); return dir
    }
    @Synchronized fun ready(build: Long) {
        if (!onTrial() || build != running || state.optBoolean("restorePrevious")) return
        save(next().put("previous", state.optLong("good")).put("good", running).put("trial", 0).put("rejected", 0).put("restoredFrom", 0))
        clean()
    }

    companion object {
        private val assetPattern = Regex("(assets|open-source-licenses)/[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*")
        private val hashPattern = Regex("[0-9a-f]{64}")
    }
}
