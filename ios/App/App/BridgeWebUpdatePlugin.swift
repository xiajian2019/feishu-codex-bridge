import Capacitor
import Foundation
import UIKit

final class BridgeWebUpdates {
    static let shared = BridgeWebUpdates()
    let queue = DispatchQueue(label: "bridge.web-updates")
    let store: BridgeWebBundleStore
    private init() {
        let builtin = Bundle.main.bundleURL.appendingPathComponent("public")
        let shell = (try? JSONDecoder().decode(WebBundleShell.self, from: Data(contentsOf: builtin.appendingPathComponent("bridge-shell.json"))))
            ?? WebBundleShell(build: 0, publicKey: nil)
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        store = BridgeWebBundleStore(root: base.appendingPathComponent("BridgeWebUpdates"), builtin: builtin, shell: shell,
                                     nativeBuild: Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0)
    }
}

// Capacitor also resolves unregistered iOS plugin IDs by ObjC class name.
// Reserve both names so that only the host can select a local root.
final class BridgeReadOnlyWebView: CAPPlugin, CAPBridgedPlugin {
    let identifier = "BridgeReadOnlyWebView"
    let jsName: String
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "getServerBasePath", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "setServerAssetPath", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "setServerBasePath", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "persistServerBasePath", returnType: CAPPluginReturnPromise)]
    init(name: String) { jsName = name; super.init() }
    @objc func getServerBasePath(_ call: CAPPluginCall) { call.resolve(["path": bridge?.config.appLocation.path ?? ""]) }
    @objc func setServerAssetPath(_ call: CAPPluginCall) { call.reject("页面目录由 App 验签后选择。") }
    @objc func setServerBasePath(_ call: CAPPluginCall) { call.reject("页面目录由 App 验签后选择。") }
    @objc func persistServerBasePath(_ call: CAPPluginCall) { call.reject("页面目录由 App 验签后选择。") }
}

@objc(BridgeWebUpdatePlugin)
final class BridgeWebUpdatePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "BridgeWebUpdatePlugin", jsName = "BridgeWebUpdate"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "inspect", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "begin", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "append", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "finish", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "abort", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "ready", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "apply", returnType: CAPPluginReturnPromise),
                                            CAPPluginMethod(name: "requestRollback", returnType: CAPPluginReturnPromise)]
    private let updates = BridgeWebUpdates.shared
    private func run(_ call: CAPPluginCall, _ block: @escaping (BridgeWebBundleStore) throws -> [String: Any]) {
        updates.queue.async {
            do { call.resolve(try block(self.updates.store)) }
            catch { call.reject(error.localizedDescription) }
        }
    }
    private func envelope(_ call: CAPPluginCall) -> WebBundleEnvelope {
        WebBundleEnvelope(manifest: call.getString("manifest") ?? "", signature: call.getString("signature") ?? "")
    }
    @objc func status(_ call: CAPPluginCall) { run(call) { $0.status() } }
    @objc func inspect(_ call: CAPPluginCall) { run(call) { try $0.inspect(self.envelope(call)) } }
    @objc func begin(_ call: CAPPluginCall) { run(call) { ["id": try $0.begin(self.envelope(call))] } }
    @objc func append(_ call: CAPPluginCall) {
        run(call) { store in
            guard let encoded = call.getString("bytes"), encoded.utf8.count <= 350_000, let data = Data(base64Encoded: encoded) else { throw WebBundleError.invalid("下载分片无效。") }
            try store.append(id: call.getString("id") ?? "", bytes: data); return [:]
        }
    }
    @objc func finish(_ call: CAPPluginCall) { run(call) { try $0.finish(call.getString("id") ?? ""); return $0.status() } }
    @objc func abort(_ call: CAPPluginCall) { run(call) { $0.abort(call.getString("id") ?? ""); return [:] } }
    @objc func ready(_ call: CAPPluginCall) { run(call) { try $0.ready(call.getInt("build") ?? 0); return [:] } }
    @objc func requestRollback(_ call: CAPPluginCall) { run(call) { try $0.requestRollback(); return $0.status() } }
    @objc func apply(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let host = self?.bridge?.viewController as? BridgeViewController,
                  UIApplication.shared.applicationState == .active, host.applyPendingWebUpdate() else { call.reject("没有可启用的页面更新。"); return }
            call.resolve()
        }
    }
}
