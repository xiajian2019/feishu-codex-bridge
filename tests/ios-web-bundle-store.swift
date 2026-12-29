import CryptoKit
import Foundation

@main
struct WebBundleStoreChecks {
    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("bridge-ios-web-store-" + UUID().uuidString)
        let builtin = root.appendingPathComponent("builtin")
        try fm.createDirectory(at: builtin, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        let key = P256.Signing.PrivateKey()
        let shell = WebBundleShell(build: 100, publicKey: key.publicKey.derRepresentation.base64EncodedString())
        let store = BridgeWebBundleStore(root: root.appendingPathComponent("updates"), builtin: builtin, shell: shell, nativeBuild: 5)
        func release(_ build: Int, _ bytes: Data) throws -> WebBundleEnvelope {
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            let manifest: [String: Any] = ["schema": 1, "appId": "dev.feishu.codex.bridge", "build": build, "nativeApi": 1,
                "minIosBuild": 1, "minAndroidBuild": 1, "minBridgeProtocol": 1, "notes": "测试更新", "features": [],
                "files": [["path": "index.html", "size": bytes.count, "sha256": hash]]]
            let raw = try JSONSerialization.data(withJSONObject: manifest)
            return WebBundleEnvelope(manifest: raw.base64EncodedString(), signature: try key.signature(for: raw).derRepresentation.base64EncodedString())
        }
        let first = Data("<html>first</html>".utf8)
        let envelope = try release(101, first)
        let inspected = try store.inspect(envelope)
        precondition(inspected["available"] as? Bool == true)
        let invalid = WebBundleEnvelope(manifest: envelope.manifest, signature: Data(repeating: 0, count: 70).base64EncodedString())
        do { _ = try store.inspect(invalid); fatalError("invalid signature accepted") } catch { }
        let bad = try store.begin(envelope)
        try store.append(id: bad, bytes: Data(repeating: 0, count: first.count))
        do { try store.finish(bad); fatalError("invalid payload accepted") } catch { }
        precondition(store.status()["pending"] as? Int == 0)
        let download = try store.begin(envelope)
        try store.append(id: download, bytes: first)
        try store.finish(download)
        precondition(store.status()["pending"] as? Int == 101)
        let firstPage = try String(contentsOf: store.launch().appendingPathComponent("index.html"), encoding: .utf8)
        precondition(firstPage == "<html>first</html>")
        try store.ready(101)
        let second = Data("<html>second</html>".utf8)
        let trial = try store.begin(release(102, second))
        try store.append(id: trial, bytes: second)
        try store.finish(trial)
        let secondPage = try String(contentsOf: store.launch().appendingPathComponent("index.html"), encoding: .utf8)
        precondition(secondPage == "<html>second</html>")
        let restoredPage = try String(contentsOf: store.launch().appendingPathComponent("index.html"), encoding: .utf8)
        precondition(restoredPage == "<html>first</html>")
        precondition(store.status()["rejected"] as? Int == 102)
        try store.requestRollback()
        precondition(store.launch() == builtin)
        precondition(store.status()["current"] as? Int == 100)
        let unsafeRoot = root.appendingPathComponent("unsafe")
        let unsafeStore = BridgeWebBundleStore(root: unsafeRoot, builtin: builtin, shell: shell, nativeBuild: 5)
        let unsafeDownload = try unsafeStore.begin(envelope)
        try unsafeStore.append(id: unsafeDownload, bytes: first)
        try unsafeStore.finish(unsafeDownload)
        let link = unsafeRoot.appendingPathComponent("101/www/unexpected-link")
        try fm.createSymbolicLink(atPath: link.path, withDestinationPath: builtin.path)
        precondition(unsafeStore.launch() == builtin)
        precondition(unsafeStore.status()["rejected"] as? Int == 101)
        if CommandLine.arguments.count == 2 {
            let fixture = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
            let releaseRoot = fixture.appendingPathComponent("releases")
            let revision = try String(contentsOf: releaseRoot.appendingPathComponent("current"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
            let releaseRootRevision = releaseRoot.appendingPathComponent(revision)
            let envelope = try JSONDecoder().decode(WebBundleEnvelope.self, from: Data(contentsOf: releaseRootRevision.appendingPathComponent("release.json")))
            let payload = try Data(contentsOf: releaseRootRevision.appendingPathComponent("payload.bin"))
            let publicKey = try Data(contentsOf: fixture.appendingPathComponent("signing/public.der")).base64EncodedString()
            let realStore = BridgeWebBundleStore(root: root.appendingPathComponent("real"), builtin: builtin,
                shell: WebBundleShell(build: 100, publicKey: publicKey), nativeBuild: 5)
            let info = try realStore.inspect(envelope)
            let build = info["build"] as! Int
            precondition(info["available"] as? Bool == true)
            let id = try realStore.begin(envelope)
            var offset = 0
            while offset < payload.count {
                let end = min(offset + 256 * 1024, payload.count)
                try realStore.append(id: id, bytes: payload.subdata(in: offset..<end))
                offset = end
            }
            try realStore.finish(id)
            precondition(fm.fileExists(atPath: realStore.launch().appendingPathComponent("index.html").path))
            try realStore.ready(build)
            precondition(realStore.status()["current"] as? Int == build)
            try realStore.requestRollback()
            precondition(realStore.launch() == builtin)
            print("iOS accepted and rolled back the actual signed Web build")
        }
        print("iOS Web bundle verification and rollback passed")
    }
}
