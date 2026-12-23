import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let rollbackAction = "dev.feishu.codex.bridge.rollback-web"
    private var pendingWebRollback = false

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        pendingWebRollback = connectionOptions.shortcutItem?.type == rollbackAction
        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = BridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        guard shortcutItem.type == rollbackAction, let host = window?.rootViewController as? BridgeViewController else {
            completionHandler(false); return
        }
        host.offerWebRollback()
        completionHandler(true)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        if pendingWebRollback {
            pendingWebRollback = false
            DispatchQueue.main.async { [weak self] in (self?.window?.rootViewController as? BridgeViewController)?.offerWebRollback() }
        }
#if BRIDGE_TUNNELKIT
        BridgeAutoVpnCoordinator.shared.applicationDidBecomeActive()
#endif
    }

    func sceneWillResignActive(_ scene: UIScene) {
#if BRIDGE_TUNNELKIT
        BridgeAutoVpnCoordinator.shared.applicationWillResignActive()
#endif
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
