package dev.feishu.codex.bridge

import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BridgeWebBundleStoreTest {
    @Test fun signedBundleIsVerifiedAndFailedTrialsRestoreLastGoodPage() {
        val root = Files.createTempDirectory("bridge-web-store").toFile()
        try {
            val keys = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
            val store = BridgeWebBundleStore(root, 100, Base64.getEncoder().encodeToString(keys.public.encoded), 5)
            fun release(build: Long, bytes: ByteArray): JSONObject {
                val hash = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
                val manifest = JSONObject().put("schema", 1).put("appId", "dev.feishu.codex.bridge").put("build", build)
                    .put("nativeApi", 1).put("minIosBuild", 1).put("minAndroidBuild", 1).put("minBridgeProtocol", 1)
                    .put("notes", "测试更新").put("features", JSONArray())
                    .put("files", JSONArray().put(JSONObject().put("path", "index.html").put("size", bytes.size).put("sha256", hash)))
                val raw = manifest.toString().toByteArray()
                val signature = Signature.getInstance("SHA256withECDSA").run { initSign(keys.private); update(raw); sign() }
                return JSONObject().put("manifest", Base64.getEncoder().encodeToString(raw)).put("signature", Base64.getEncoder().encodeToString(signature))
            }
            val first = "<html>first</html>".toByteArray()
            val envelope = release(101, first)
            assertTrue(store.inspect(envelope).getBoolean("available"))
            val badSignature = JSONObject(envelope.toString()).put("signature", Base64.getEncoder().encodeToString(ByteArray(70)))
            assertTrue(runCatching { store.inspect(badSignature) }.isFailure)
            val bad = store.begin(envelope)
            store.append(bad, ByteArray(first.size))
            assertTrue(runCatching { store.finish(bad) }.isFailure)
            assertEquals(0L, store.status().getLong("pending"))
            val download = store.begin(envelope)
            store.append(download, first)
            store.finish(download)
            assertEquals(101L, store.status().getLong("pending"))
            assertEquals("<html>first</html>", store.launch()!!.resolve("index.html").readText())
            store.ready(101)
            assertEquals(101L, store.status().getLong("current"))
            val second = "<html>second</html>".toByteArray()
            val trial = store.begin(release(102, second))
            store.append(trial, second)
            store.finish(trial)
            assertEquals("<html>second</html>", store.launch()!!.resolve("index.html").readText())
            assertEquals("<html>first</html>", store.launch()!!.resolve("index.html").readText())
            assertEquals(102L, store.status().getLong("rejected"))
            store.requestRollback()
            assertNull(store.launch())
            assertEquals(100L, store.status().getLong("current"))
        } finally { root.deleteRecursively() }
    }

    @Test fun acceptsActualPublishedWebBundleWhenFixtureIsProvided() {
        val fixturePath = System.getenv("BRIDGE_WEB_TEST_ARTIFACT")
        org.junit.Assume.assumeTrue("optional published-bundle fixture not provided", !fixturePath.isNullOrBlank())
        val fixture = java.io.File(fixturePath!!)
        val releases = fixture.resolve("releases")
        val revision = releases.resolve("current").readText().trim()
        val envelope = JSONObject(releases.resolve("$revision/release.json").readText())
        val bytes = releases.resolve("$revision/payload.bin").readBytes()
        val key = Base64.getEncoder().encodeToString(fixture.resolve("signing/public.der").readBytes())
        val root = Files.createTempDirectory("bridge-web-real-bundle").toFile()
        try {
            val store = BridgeWebBundleStore(root, 100, key, 5)
            val info = store.inspect(envelope)
            assertTrue(info.getBoolean("available"))
            val build = info.getLong("build")
            val id = store.begin(envelope)
            for (offset in bytes.indices step 256 * 1024) {
                store.append(id, bytes.copyOfRange(offset, minOf(offset + 256 * 1024, bytes.size)))
            }
            store.finish(id)
            assertTrue(store.launch()!!.resolve("index.html").isFile)
            store.ready(build)
            assertEquals(build, store.status().getLong("current"))
            store.requestRollback()
            assertNull(store.launch())
        } finally { root.deleteRecursively() }
    }

}
