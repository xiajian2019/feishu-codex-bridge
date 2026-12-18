import CryptoKit
import Foundation

enum WebBundleError: LocalizedError {
    case invalid(String)
    var errorDescription: String? { switch self { case .invalid(let message): return message } }
}

struct WebBundleEnvelope: Codable {
    let manifest: String
    let signature: String
}

struct WebBundleManifest: Decodable {
    struct Asset: Decodable { let path: String; let size: Int; let sha256: String }
    let schema: Int, build: Int, nativeApi: Int, minIosBuild: Int, minAndroidBuild: Int, minBridgeProtocol: Int
    let appId: String, notes: String, features: [String], files: [Asset]
    var size: Int { files.reduce(0) { $0 + $1.size } }
}

private func webDigest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

// The shell reads this file from its signed application bundle, independently
// of the directory currently served by the WebView.
struct WebBundleShell: Decodable { let build: Int; let publicKey: String? }

final class BridgeWebBundleStore {
    private struct State: Codable {
        let binary: String
        var good = 0, previous = 0, pending = 0, trial = 0, highest = 0, rejected = 0
        var restorePrevious = false, restoredFrom = 0
    }
    private struct Download {
        let id: String, envelope: WebBundleEnvelope, manifest: WebBundleManifest, directory: URL, handle: FileHandle
        var written = 0
    }
    private let fm = FileManager.default
    private let root: URL, builtin: URL, shell: WebBundleShell, nativeBuild: Int
    private let key: P256.Signing.PublicKey?
    private var state: State
    private var download: Download?
    private(set) var running = 0
    var onTrial: Bool { running > 0 && state.trial == running }

    init(root: URL, builtin: URL, shell: WebBundleShell, nativeBuild: Int) {
        self.root = root; self.builtin = builtin; self.shell = shell; self.nativeBuild = nativeBuild
        key = shell.publicKey.flatMap { Data(base64Encoded: $0) }.flatMap { try? P256.Signing.PublicKey(derRepresentation: $0) }
        let binary = "\(nativeBuild)/\(shell.build)/\(shell.publicKey ?? "")"
        if let data = try? Data(contentsOf: root.appendingPathComponent("state.json")),
           let saved = try? JSONDecoder().decode(State.self, from: data), saved.binary == binary {
            state = saved
        } else { state = State(binary: binary, highest: shell.build) }
    }

    private func save(_ next: State) throws {
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        var url = root
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        try JSONEncoder().encode(next).write(to: root.appendingPathComponent("state.json"), options: .atomic)
        state = next
    }
    private func release(_ build: Int) -> URL { root.appendingPathComponent(String(build), isDirectory: true) }
    private func readEnvelope(_ dir: URL) throws -> WebBundleEnvelope {
        try JSONDecoder().decode(WebBundleEnvelope.self, from: Data(contentsOf: dir.appendingPathComponent("release.json")))
    }
    private func decode(_ e: WebBundleEnvelope) throws -> (WebBundleManifest, String) {
        guard let key else { throw WebBundleError.invalid("此安装包未配置页面签名公钥。") }
        guard e.manifest.utf8.count <= 350_000, e.signature.utf8.count <= 128, let raw = Data(base64Encoded: e.manifest),
              raw.count <= 262_144, let sig = Data(base64Encoded: e.signature),
              let signature = try? P256.Signing.ECDSASignature(derRepresentation: sig), key.isValidSignature(signature, for: raw)
        else { throw WebBundleError.invalid("页面签名验证失败。") }
        let m = try JSONDecoder().decode(WebBundleManifest.self, from: raw)
        guard m.schema == 1, m.appId == "dev.feishu.codex.bridge", m.nativeApi == 1,
              m.minIosBuild > 0, m.minAndroidBuild > 0, nativeBuild >= m.minIosBuild
        else { throw WebBundleError.invalid("此页面需要更新版本的 App。") }
        guard m.build > 0, m.build <= 9_007_199_254_740_991, m.minBridgeProtocol > 0,
              m.notes.utf8.count <= 8192, m.features.count <= 100, m.files.count <= 2048 else { throw WebBundleError.invalid("页面清单无效。") }
        var paths = Set<String>(), size = 0
        for asset in m.files {
            guard asset.path.utf8.count <= 240, asset.path == "index.html" || asset.path.range(of: #"^(assets|open-source-licenses)/[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\z"#, options: .regularExpression) != nil,
                  paths.insert(asset.path.lowercased()).inserted, asset.size >= 0, asset.size <= 64 * 1024 * 1024 - size,
                  asset.sha256.range(of: #"^[0-9a-f]{64}\z"#, options: .regularExpression) != nil else { throw WebBundleError.invalid("页面文件清单无效。") }
            size += asset.size
        }
        guard paths.contains("index.html") else { throw WebBundleError.invalid("页面缺少入口文件。") }
        return (m, webDigest(raw))
    }

    func inspect(_ envelope: WebBundleEnvelope) throws -> [String: Any] {
        let (m, revision) = try decode(envelope)
        return ["build": m.build, "revision": revision, "size": m.size, "notes": m.notes, "minBridgeProtocol": m.minBridgeProtocol,
                "features": m.features, "available": m.build > max(state.highest, shell.build)]
    }
    private var restoreTarget: Int { onTrial ? state.good : state.previous }
    private var restoreBuild: Int { restoreTarget == 0 ? shell.build : restoreTarget }
    func status() -> [String: Any] {
        var result: [String: Any] = ["enabled": key != nil, "builtin": shell.build, "current": running == 0 ? shell.build : running,
                                     "pending": state.restorePrevious ? restoreBuild : state.pending, "rejected": state.rejected,
                                     "rollbackTarget": running == 0 ? 0 : restoreBuild, "rollbackPending": state.restorePrevious, "restoredFrom": state.restoredFrom]
        if running > 0, let envelope = try? readEnvelope(release(running)), let (m, _) = try? decode(envelope) {
            result["minBridgeProtocol"] = m.minBridgeProtocol; result["features"] = m.features
        }
        return result
    }

    func begin(_ envelope: WebBundleEnvelope) throws -> String {
        let (m, _) = try decode(envelope)
        guard download == nil, !onTrial, !state.restorePrevious, m.build > max(state.highest, shell.build) else { throw WebBundleError.invalid("此版本已处理或有更新正在进行。") }
        let id = UUID().uuidString, dir = root.appendingPathComponent("stage-" + id)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let path = dir.appendingPathComponent("payload.bin")
        do {
            try Data().write(to: path)
            download = Download(id: id, envelope: envelope, manifest: m, directory: dir, handle: try FileHandle(forWritingTo: path))
        } catch { try? fm.removeItem(at: dir); throw error }
        return id
    }
    func append(id: String, bytes: Data) throws {
        guard let d = download, d.id == id, !bytes.isEmpty, bytes.count <= 256 * 1024,
              bytes.count <= d.manifest.size - d.written else { throw WebBundleError.invalid("页面下载长度无效。") }
        try d.handle.write(contentsOf: bytes)
        download?.written += bytes.count
    }
    func abort(_ id: String) {
        guard let d = download, d.id == id else { return }
        try? d.handle.close(); try? fm.removeItem(at: d.directory); download = nil
    }
    func finish(_ id: String) throws {
        guard let d = download, d.id == id else { throw WebBundleError.invalid("下载已失效。") }
        defer { abort(id) }
        guard d.written == d.manifest.size else { throw WebBundleError.invalid("页面包下载不完整。") }
        try d.handle.close()
        let payload = d.directory.appendingPathComponent("payload.bin")
        let reader = try FileHandle(forReadingFrom: payload)
        defer { try? reader.close() }
        let www = d.directory.appendingPathComponent("www")
        for asset in d.manifest.files {
            let file = www.appendingPathComponent(asset.path)
            try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard fm.createFile(atPath: file.path, contents: nil) else { throw WebBundleError.invalid("页面文件写入失败。") }
            let writer = try FileHandle(forWritingTo: file)
            defer { try? writer.close() }
            var hash = SHA256(), remaining = asset.size
            while remaining > 0 {
                guard let part = try reader.read(upToCount: min(remaining, 256 * 1024)), !part.isEmpty else { throw WebBundleError.invalid("页面文件不完整。") }
                hash.update(data: part); try writer.write(contentsOf: part); remaining -= part.count
            }
            guard hash.finalize().map({ String(format: "%02x", $0) }).joined() == asset.sha256 else { throw WebBundleError.invalid("页面文件摘要不匹配。") }
        }
        try fm.removeItem(at: payload)
        try JSONEncoder().encode(d.envelope).write(to: d.directory.appendingPathComponent("release.json"), options: .atomic)
        let target = release(d.manifest.build)
        if fm.fileExists(atPath: target.path) { try fm.removeItem(at: target) } // orphan from an interrupted commit
        try fm.moveItem(at: d.directory, to: target)
        var next = state; next.pending = d.manifest.build; next.highest = next.pending
        try save(next)
        clean()
    }

    private func checkedRoot(_ build: Int) throws -> URL {
        if build == 0 { return builtin }
        let dir = release(build)
        let (m, _) = try decode(readEnvelope(dir))
        guard m.build == build, m.build > shell.build else { throw WebBundleError.invalid("本地页面版本不匹配。") }
        let www = dir.appendingPathComponent("www")
        let expected = Set(m.files.map(\.path))
        let base = www.resolvingSymlinksInPath().standardizedFileURL
        guard base.path == root.resolvingSymlinksInPath().appendingPathComponent("\(build)/www").standardizedFileURL.path,
              let entries = fm.enumerator(atPath: base.path) else { throw WebBundleError.invalid("页面目录无效。") }
        for case let relative as String in entries {
            let file = base.appendingPathComponent(relative)
            let info = try file.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
            guard info.isSymbolicLink != true, info.isDirectory == true || expected.contains(relative) else { throw WebBundleError.invalid("发现未签名的页面文件。") }
        }
        for file in m.files {
            let url = base.appendingPathComponent(file.path)
            guard try url.resourceValues(forKeys: [.fileSizeKey]).fileSize == file.size,
                  webDigest(try Data(contentsOf: url, options: .mappedIfSafe)) == file.sha256 else { throw WebBundleError.invalid("本地页面校验失败。") }
        }
        return base
    }
    private func clean() {
        let keep = Set([state.good, state.previous, state.pending, state.trial, running].map(String.init))
        for file in (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] {
            let name = file.lastPathComponent
            if (Int(name) != nil && !keep.contains(name)) || (name.hasPrefix("stage-") && file != download?.directory) {
                try? fm.removeItem(at: file)
            }
        }
    }
    // Save the trial marker before serving a byte. An interrupted trial is never retried automatically.
    func requestRollback() throws {
        guard running != 0, download == nil else { throw WebBundleError.invalid("当前没有可回退的页面，或下载尚未完成。") }
        var next = state; next.restorePrevious = true; next.pending = 0
        try save(next)
    }
    func launch() -> URL {
        var next = state
        if next.restorePrevious {
            next.restoredFrom = next.trial == 0 ? next.good : next.trial
            if next.trial == 0 { next.good = next.previous; next.previous = 0 }
            next.trial = 0; next.rejected = 0; next.pending = 0; next.restorePrevious = false
        }
        if next.trial != 0 { next.rejected = next.trial; next.trial = 0 }
        if next.pending != 0 {
            let candidate = next.pending; next.pending = 0
            if let dir = try? checkedRoot(candidate) {
                next.trial = candidate
                do { try save(next); running = candidate; clean(); return dir } catch { running = 0; return builtin }
            }
            next.rejected = candidate
        }
        var dir: URL
        if let good = try? checkedRoot(next.good) { dir = good }
        else {
            next.rejected = next.good; next.good = next.previous; next.previous = 0
            if let previous = try? checkedRoot(next.good) { dir = previous }
            else { next.good = 0; dir = builtin }
        }
        do { try save(next); running = next.good; clean(); return dir } catch { running = 0; return builtin }
    }
    func ready(_ build: Int) throws {
        guard onTrial, build == running, !state.restorePrevious else { return }
        var next = state; next.previous = next.good; next.good = build; next.trial = 0; next.rejected = 0; next.restoredFrom = 0
        try save(next); clean()
    }
}
