import Foundation
import Network
import NetworkExtension

#if canImport(TunnelKitOpenVPN)
import TunnelKitOpenVPN
import TunnelKit
#endif

enum BridgeAutoVpnError: LocalizedError {
    case currentWifiUnavailable
    case invalidManualWifi
    case invalidProfile
    case unsupportedProfileDirective(String)
    case invalidProvider
    case credentialsRequired
    case tunnelKitUnavailable
    case managerSaveFailed
    case tunnelStartFailed

    var code: String {
        switch self {
        case .currentWifiUnavailable:
            return "WIFI_SSID_UNAVAILABLE"
        case .invalidManualWifi:
            return "INVALID_WIFI_SSID"
        case .invalidProfile:
            return "INVALID_VPN_PROFILE"
        case .unsupportedProfileDirective:
            return "UNSUPPORTED_VPN_DIRECTIVE"
        case .invalidProvider:
            return "INVALID_VPN_PROVIDER"
        case .credentialsRequired:
            return "VPN_CREDENTIALS_REQUIRED"
        case .tunnelKitUnavailable:
            return "TUNNELKIT_UNAVAILABLE"
        case .managerSaveFailed:
            return "VPN_MANAGER_SAVE_FAILED"
        case .tunnelStartFailed:
            return "VPN_START_FAILED"
        }
    }

    var errorDescription: String? {
        switch self {
        case .currentWifiUnavailable:
            return "iOS 当前无法可靠读取 Wi-Fi SSID。请在 checkAndConnect 或 requestRecovery 中传入已确认的 wifiSsid。"
        case .invalidManualWifi:
            return "手动提供的 Wi-Fi SSID 为空或无效。"
        case .invalidProfile:
            return "无法解析 OpenVPN 配置，请确认导入的是受支持的 .ovpn 文件。"
        case .unsupportedProfileDirective(let directive):
            return "内置 VPN 不支持此配置中的安全或路由指令（\(directive)）。请使用外部 OpenVPN 客户端，或向 VPN 管理员确认可用配置。"
        case .invalidProvider:
            return "请选择有效的 VPN 连接方式。"
        case .credentialsRequired:
            return "此 OpenVPN 配置需要用户名和密码，请重新导入配置并同时提供凭据。"
        case .tunnelKitUnavailable:
            return "当前 iOS 构建未包含 TunnelKit OpenVPN 模块或 Packet Tunnel 目标。"
        case .managerSaveFailed:
            return "无法保存 Bridge 自己的 VPN 配置，请检查 Network Extension entitlement 和签名。"
        case .tunnelStartFailed:
            return "无法发起 VPN 连接，请检查系统 VPN 授权、配置与当前网络。"
        }
    }
}

protocol BridgeCurrentWifiProviding {
    func fetchSSID(completion: @escaping (Result<String, Error>) -> Void)
}

@available(iOS 14.0, *)
final class BridgeCurrentWifiProvider: BridgeCurrentWifiProviding {
    func fetchSSID(completion: @escaping (Result<String, Error>) -> Void) {
        NEHotspotNetwork.fetchCurrent { network in
            guard let ssid = network?.ssid.trimmingCharacters(in: .whitespacesAndNewlines),
                  !ssid.isEmpty else {
                completion(.failure(BridgeAutoVpnError.currentWifiUnavailable))
                return
            }
            completion(.success(ssid))
        }
    }
}

@MainActor
final class BridgeAutoVpnCoordinator {
    static let shared = BridgeAutoVpnCoordinator()

    static let defaultPacketTunnelBundleIdentifier = "dev.feishu.codex.bridge.packet-tunnel"
    static let packetTunnelBundleIdentifierInfoKey = "BridgePacketTunnelBundleIdentifier"
    static let didConnectNotification = Notification.Name("BridgeAutoVpnDidConnect")

    private let profileStore: BridgeVpnProfileStore
    private let wifiProvider: BridgeCurrentWifiProviding
    private var managerMutationLocked = false
    private var managerMutationWaiters: [CheckedContinuation<Void, Never>] = []
    private var connectionCheckLocked = false
    private var connectionCheckWaiters: [CheckedContinuation<Void, Never>] = []
    private var isForeground = false
    private var foregroundGeneration = 0
    private var pathMonitor: NWPathMonitor?
    private var statusObserver: NSObjectProtocol?
    private var monitoredManager: NETunnelProviderManager?
    private var periodicCheck: Task<Void, Never>?
    private var scheduledCheck: Task<Void, Never>?
    private var lastAutomaticCheckAt: Date?
    private var lastStartRequestAt: Date?
    private var lastAutomaticError: String?
    private let automaticRetryInterval: TimeInterval = 30

    init(
        profileStore: BridgeVpnProfileStore = BridgeVpnProfileStore(),
        wifiProvider: BridgeCurrentWifiProviding = BridgeCurrentWifiProvider()
    ) {
        self.profileStore = profileStore
        self.wifiProvider = wifiProvider
    }

    var packetTunnelBundleIdentifier: String {
        guard let value = Bundle.main.object(forInfoDictionaryKey: Self.packetTunnelBundleIdentifierInfoKey) as? String,
              Self.isValidBundleIdentifier(value) else {
            return Self.defaultPacketTunnelBundleIdentifier
        }
        return value
    }

    func applicationDidBecomeActive() {
        guard !isForeground else { return }
        isForeground = true
        foregroundGeneration += 1

        // A scene becomes active both on cold launch and on returning from the
        // background. Watch only Bridge's own tunnel while the scene is active.
        statusObserver = NotificationCenter.default.addObserver(
            forName: .NEVPNStatusDidChange, object: nil, queue: .main
        ) { [weak self] notification in
            guard let connection = notification.object as? NEVPNConnection,
                  let configuration = connection.manager.protocolConfiguration as? NETunnelProviderProtocol else { return }
            let identifier = configuration.providerBundleIdentifier
            let status = connection.status
            Task { @MainActor [weak self] in
                guard let self, self.isForeground, identifier == self.packetTunnelBundleIdentifier,
                      self.profileStore.provider() == .tunnelkit else { return }
                if status == .connected {
                    NotificationCenter.default.post(name: Self.didConnectNotification, object: nil)
                } else if status == .disconnected || status == .invalid {
                    self.scheduleAutomaticCheck(reason: "disconnected")
                }
            }
        }

        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor [weak self] in
                self?.scheduleAutomaticCheck(reason: "networkChanged")
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.feishu.codex.bridge.vpn-path"))
        pathMonitor = monitor

        periodicCheck = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                guard !Task.isCancelled, let self, self.isForeground else { return }
                self.scheduleAutomaticCheck(reason: "periodic")
            }
        }
        scheduleAutomaticCheck(reason: "foreground")
    }

    func applicationWillResignActive() {
        isForeground = false
        foregroundGeneration += 1
        pathMonitor?.cancel()
        pathMonitor = nil
        if let statusObserver { NotificationCenter.default.removeObserver(statusObserver) }
        statusObserver = nil
        monitoredManager = nil
        periodicCheck?.cancel()
        periodicCheck = nil
        scheduledCheck?.cancel()
        scheduledCheck = nil
    }

    private func scheduleAutomaticCheck(reason: String) {
        guard isForeground, scheduledCheck == nil,
              profileStore.provider() == .tunnelkit, profileStore.hasProfile else { return }
        let delay = BridgeAutoVpnPolicy.retryDelay(
            lastAttempt: lastAutomaticCheckAt, now: Date(), minimumInterval: automaticRetryInterval
        )
        let generation = foregroundGeneration
        scheduledCheck = Task { @MainActor [weak self] in
            if delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
            guard !Task.isCancelled, let self else { return }
            defer {
                if self.foregroundGeneration == generation { self.scheduledCheck = nil }
            }
            guard self.isForeground, self.foregroundGeneration == generation,
                  self.profileStore.provider() == .tunnelkit else { return }
            self.lastAutomaticCheckAt = Date()
            do {
                _ = try await self.checkAndConnect(manualWifiSsid: nil, reason: reason)
                guard !Task.isCancelled, self.foregroundGeneration == generation else { return }
                self.lastAutomaticError = nil
            } catch {
                guard !Task.isCancelled, self.foregroundGeneration == generation else { return }
                // Do not expose arbitrary framework errors: they can contain
                // connection data. Known errors have a safe, localized message.
                self.lastAutomaticError = (error as? BridgeAutoVpnError)?.errorDescription
                    ?? (error as? BridgeVpnProfileStoreError)?.errorDescription
                    ?? "自动 VPN 检查失败，请在网络设置中手动重试。"
            }
        }
    }

    func configure(bypassWifiSsids: [String], provider value: String? = nil) async throws -> [String: Any] {
        await acquireConnectionCheck()
        defer { releaseConnectionCheck() }
        let provider: BridgeVpnProvider
        if let value {
            guard let selected = BridgeVpnProvider(rawValue: value) else { throw BridgeAutoVpnError.invalidProvider }
            provider = selected
        } else {
            // Older AppVpn frontends did not send a provider.
            provider = profileStore.provider(fallback: .tunnelkit)
        }
        let normalized = try profileStore.saveBypassWifiSsids(bypassWifiSsids)
        try profileStore.saveProvider(provider)

        // Only update Bridge's own VPN manager. Switching to the external app
        // disables On Demand without explicitly stopping an active connection.
#if canImport(TunnelKitOpenVPN)
        if provider == .tunnelkit, profileStore.hasProfile {
            _ = try await update()
            scheduleAutomaticCheck(reason: "settingsChanged")
        } else if provider == .external {
            try await disableOnDemandForExternalProvider()
        }
#endif
        return [
            "accepted": true,
            "configured": profileStore.hasProfile,
            "provider": provider.rawValue,
            "bypassWifiSsids": normalized,
            "packetTunnelBundleIdentifier": packetTunnelBundleIdentifier,
        ]
    }

#if canImport(TunnelKitOpenVPN)
    private func parseProfile(at url: URL) throws -> OpenVPN.ConfigurationParser.Result {
        let contents: String
        do {
            contents = try String(contentsOf: url, encoding: .utf8)
        } catch {
            throw BridgeAutoVpnError.invalidProfile
        }
        if let directive = BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: contents) {
            throw BridgeAutoVpnError.unsupportedProfileDirective(directive)
        }
        do {
            return try OpenVPN.ConfigurationParser.parsed(fromContents: contents, originalURL: url)
        } catch {
            // Parser errors may include private profile lines and endpoints.
            throw BridgeAutoVpnError.invalidProfile
        }
    }

    func profileRequiresCredentials(at url: URL) throws -> Bool {
        try parseProfile(at: url).configuration.authUserPass == true
    }

    func importProfile(
        at url: URL,
        username: String?,
        password: String?,
        title: String?
    ) async throws -> [String: Any] {
        guard url.isFileURL else {
            throw BridgeVpnProfileStoreError.invalidStoredProfile
        }

        let parsed = try parseProfile(at: url)
        guard !(parsed.configuration.remotes?.isEmpty ?? true) else {
            throw BridgeAutoVpnError.invalidProfile
        }
        if parsed.configuration.authUserPass == true && (username == nil || password == nil) {
            throw BridgeAutoVpnError.credentialsRequired
        }
        await acquireConnectionCheck()
        defer { releaseConnectionCheck() }
        let fallbackTitle = url.deletingPathExtension().lastPathComponent
        let profileTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? title!
            : fallbackTitle
        let metadata = try profileStore.save(
            configuration: parsed.configuration,
            title: profileTitle,
            username: username,
            password: password
        )

        // A newly imported profile is a deliberate retry, so an authentication
        // failure from the old profile must not block it.
        if let appGroup = profileStore.groupIdentifier {
            OpenVPN.ProviderConfiguration(metadata.title, appGroup: appGroup, configuration: parsed.configuration)
                ._appexSetLastError(nil)
        }
        // This changes only Bridge's own manager and never explicitly stops a
        // currently connected tunnel.
        _ = try await update()
        scheduleAutomaticCheck(reason: "profileImported")

        return [
            "accepted": true,
            "configured": true,
            "title": metadata.title,
            "importedAt": ISO8601DateFormatter().string(from: metadata.importedAt),
            "requiresUsernamePassword": metadata.requiresUsernamePassword,
            "credentialsStored": metadata.credentialsStored,
        ]
    }
#else
    func importProfile(
        at _: URL,
        username _: String?,
        password _: String?,
        title _: String?
    ) async throws -> [String: Any] {
        throw BridgeAutoVpnError.tunnelKitUnavailable
    }
#endif

    func checkAndConnect(manualWifiSsid: String?, reason: String) async throws -> [String: Any] {
        await acquireConnectionCheck()
        defer { releaseConnectionCheck() }
        guard profileStore.provider() == .tunnelkit else {
            var result = try await status()
            result["accepted"] = false
            result["decision"] = "externalSelected"
            result["reason"] = reason
            return result
        }
        guard profileStore.hasProfile else {
            var result = try await status()
            result["accepted"] = false
            result["message"] = "尚未导入 OpenVPN 配置。"
            result["decision"] = "notConfigured"
            result["reason"] = reason
            return result
        }

#if canImport(TunnelKitOpenVPN)
        guard let appGroup = profileStore.groupIdentifier, !appGroup.isEmpty else {
            throw BridgeVpnProfileStoreError.appGroupUnavailable
        }
        // Install the system's SSID-aware rules before deciding whether a
        // host-side start is safe. Do not rewrite preferences on every retry.
        let existingManager = try await matchingManager()
        guard profileStore.provider() == .tunnelkit else {
            var result = try await status()
            result["accepted"] = false
            result["decision"] = "externalSelected"
            result["reason"] = reason
            return result
        }
        let manager: NETunnelProviderManager
        if let existingManager, existingManager.isEnabled, existingManager.isOnDemandEnabled,
           matchesOnDemandRules(existingManager) {
            manager = existingManager
        } else {
            manager = try await update()
        }
        guard profileStore.provider() == .tunnelkit else {
            var result = try await status()
            result["accepted"] = false
            result["decision"] = "externalSelected"
            result["reason"] = reason
            return result
        }
        let bypass = profileStore.bypassWifiSsids()
        let ssid = (manualWifiSsid != nil || !bypass.isEmpty) ? try await resolvedSSID(manualWifiSsid) : nil
        guard profileStore.provider() == .tunnelkit else {
            var result = try await status()
            result["accepted"] = false
            result["decision"] = "externalSelected"
            result["reason"] = reason
            return result
        }
        switch BridgeAutoVpnPolicy.networkDecision(bypassSsids: profileStore.bypassWifiSsids(), currentSsid: ssid) {
        case .bypassed:
            var result = try await status()
            result["accepted"] = true
            result["message"] = "当前 Wi‑Fi 在免 VPN 列表中，已跳过自动连接。"
            result["decision"] = "bypassed"
            result["wifiSsidKnown"] = true
            result["wifiSsidIsBypassed"] = true
            result["reason"] = reason
            return result
        case .deferToOnDemand:
            var result = try await status()
            result["accepted"] = false
            result["message"] = "当前 Wi‑Fi 名称不可读取，已交由系统按免 VPN 网络规则自动连接。"
            result["decision"] = "manualWifiConfirmationRequired"
            result["requiresManualWifiConfirmation"] = true
            result["reason"] = reason
            return result
        case .connect:
            break
        }

        // A foreground check may have been cancelled while awaiting system
        // preferences or SSID. Do not start a tunnel after its scene resigned.
        if Task.isCancelled { throw CancellationError() }
        let existingStatus = manager.connection.status
        var startRequested = false
        switch existingStatus {
        case .disconnected, .invalid:
            if reason != "manualCheck", UserDefaults(suiteName: appGroup)?.openVPNLastError == .authentication {
                var result = try await status()
                result["accepted"] = false
                result["message"] = "VPN 认证失败，请检查凭据并手动重试。"
                result["decision"] = "authenticationFailed"
                result["reason"] = reason
                return result
            }
            // A second caller may load a stale manager before iOS publishes
            // the connecting notification. Avoid issuing duplicate starts.
            if let lastStartRequestAt, Date().timeIntervalSince(lastStartRequestAt) < 5 { break }
            do {
                try manager.connection.startVPNTunnel()
                lastStartRequestAt = Date()
                startRequested = true
            } catch {
                throw BridgeAutoVpnError.tunnelStartFailed
            }
        case .connected, .connecting, .reasserting, .disconnecting:
            break
        @unknown default:
            break
        }

        var result = try await status()
        // status() reloads preferences; continue observing the actual manager
        // that issued the connection request until the next check.
        if isForeground { monitoredManager = manager }
        result["accepted"] = true
        if startRequested {
            result["message"] = "已发起 VPN 连接，连接结果由系统状态确认。"
            result["decision"] = "connectRequested"
        } else if existingStatus == .disconnecting {
            result["message"] = "VPN 正在断开，断开后会重新检查。"
            result["decision"] = "disconnecting"
        } else if existingStatus == .disconnected || existingStatus == .invalid {
            result["message"] = "VPN 连接请求正在处理中。"
            result["decision"] = "connectRequested"
        } else {
            result["message"] = existingStatus == .connected ? "VPN 已连接。" : "VPN 正在连接。"
            result["decision"] = "alreadyActive"
        }
        result["wifiSsidKnown"] = ssid != nil
        result["wifiSsidIsBypassed"] = false
        result["reason"] = reason
        return result
#else
        throw BridgeAutoVpnError.tunnelKitUnavailable
#endif
    }

    func requestRecovery(manualWifiSsid: String?) async throws -> [String: Any] {
        try await checkAndConnect(manualWifiSsid: manualWifiSsid, reason: "recovery")
    }

    func currentWifi() async throws -> [String: Any] {
        let ssid = try await fetchSSID()
        return ["ssid": ssid]
    }

    func status() async throws -> [String: Any] {
        var result: [String: Any] = [
            "configured": profileStore.hasProfile,
            "provider": profileStore.provider().rawValue,
            "packetTunnelBundleIdentifier": packetTunnelBundleIdentifier,
            "onDemandBypassWifiSsids": profileStore.bypassWifiSsids(),
        ]

        if let lastAutomaticError { result["automaticError"] = lastAutomaticError }
#if canImport(TunnelKitOpenVPN)
        if let group = profileStore.groupIdentifier,
           let error = UserDefaults(suiteName: group)?.openVPNLastError {
            result["lastTunnelError"] = error.rawValue
        }
#endif
        guard let manager = try await matchingManager() else {
            result["status"] = profileStore.hasProfile ? "disconnected" : "notConfigured"
            result["managerFound"] = false
            result["enabled"] = false
            result["onDemandEnabled"] = false
            return result
        }

        result["status"] = Self.statusString(manager.connection.status)
        result["managerFound"] = true
        result["enabled"] = manager.isEnabled
        result["onDemandEnabled"] = manager.isOnDemandEnabled
        return result
    }

    private func resolvedSSID(_ manualWifiSsid: String?) async throws -> String? {
        if let manualWifiSsid {
            let value = manualWifiSsid.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty, value.count <= 255 else {
                throw BridgeAutoVpnError.invalidManualWifi
            }
            return value
        }

        do {
            return try await fetchSSID()
        } catch is BridgeAutoVpnError {
            return nil
        } catch {
            return nil
        }
    }

    private func acquireConnectionCheck() async {
        if !connectionCheckLocked {
            connectionCheckLocked = true
            return
        }
        await withCheckedContinuation { connectionCheckWaiters.append($0) }
    }

    private func releaseConnectionCheck() {
        if connectionCheckWaiters.isEmpty {
            connectionCheckLocked = false
        } else {
            connectionCheckWaiters.removeFirst().resume()
        }
    }

    private func fetchSSID() async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            wifiProvider.fetchSSID { result in
                continuation.resume(with: result)
            }
        }
    }

#if canImport(TunnelKitOpenVPN)
    private func matchingManager() async throws -> NETunnelProviderManager? {
        let managers = try await NETunnelProviderManager.loadAllFromPreferences()
        let manager = managers.first { manager in
            guard let configuration = manager.protocolConfiguration as? NETunnelProviderProtocol else {
                return false
            }
            return configuration.providerBundleIdentifier == packetTunnelBundleIdentifier
        }
        // NEVPNStatus notifications concern a live connection object. Keep
        // Bridge's manager alive while observing its status in the foreground.
        if isForeground { monitoredManager = manager }
        return manager
    }

    private func acquireManagerMutation() async {
        if !managerMutationLocked {
            managerMutationLocked = true
            return
        }
        await withCheckedContinuation { managerMutationWaiters.append($0) }
    }

    private func releaseManagerMutation() {
        if managerMutationWaiters.isEmpty {
            managerMutationLocked = false
        } else {
            managerMutationWaiters.removeFirst().resume()
        }
    }

    private func disableOnDemandForExternalProvider() async throws {
        await acquireManagerMutation()
        defer { releaseManagerMutation() }
        guard profileStore.provider() == .external,
              let manager = try await matchingManager(), manager.isOnDemandEnabled else { return }
        manager.isOnDemandEnabled = false
        do {
            try await manager.saveToPreferences()
            try await manager.loadFromPreferences()
        } catch {
            throw BridgeAutoVpnError.managerSaveFailed
        }
    }

    private func update() async throws -> NETunnelProviderManager {
        await acquireManagerMutation()
        defer { releaseManagerMutation() }
        let manager = try await matchingManager() ?? NETunnelProviderManager()
        let metadata = try profileStore.metadata()
        let configuration = try profileStore.loadConfiguration()
        let credentials = try profileStore.credentials()
        if metadata.requiresUsernamePassword && credentials == nil {
            throw BridgeAutoVpnError.credentialsRequired
        }

        guard let firstRemote = configuration.remotes?.first else {
            throw BridgeAutoVpnError.invalidProfile
        }
        // The extension reads the full profile from the shared Keychain;
        // providerConfiguration contains only a marker and display title.
        let protocolConfiguration = NETunnelProviderProtocol()
        protocolConfiguration.providerBundleIdentifier = packetTunnelBundleIdentifier
        protocolConfiguration.serverAddress = "\(firstRemote.address):\(firstRemote.proto.port)"
        protocolConfiguration.username = credentials?.username
        protocolConfiguration.passwordReference = credentials?.passwordReference
        protocolConfiguration.disconnectOnSleep = false
        protocolConfiguration.providerConfiguration = [
            "bridgeKeychainProfileVersion": 1,
            "title": metadata.title,
        ]
        manager.localizedDescription = metadata.title
        manager.protocolConfiguration = protocolConfiguration
        manager.onDemandRules = onDemandRules()
        manager.isOnDemandEnabled = profileStore.provider(fallback: .tunnelkit) == .tunnelkit
        manager.isEnabled = true

        do {
            try await manager.saveToPreferences()
            try await manager.loadFromPreferences()
            return manager
        } catch {
            throw BridgeAutoVpnError.managerSaveFailed
        }
    }

    private func matchesOnDemandRules(_ manager: NETunnelProviderManager) -> Bool {
        let rules = manager.onDemandRules ?? []
        let bypass = profileStore.bypassWifiSsids()
        let connectIndex = bypass.isEmpty ? 0 : 1
        guard rules.count == connectIndex + 1,
              rules[connectIndex] is NEOnDemandRuleConnect,
              rules[connectIndex].interfaceTypeMatch == .any,
              rules[connectIndex].ssidMatch == nil,
              rules[connectIndex].dnsSearchDomainMatch == nil,
              rules[connectIndex].dnsServerAddressMatch == nil,
              rules[connectIndex].probeURL == nil else { return false }
        if bypass.isEmpty { return true }
        return rules[0] is NEOnDemandRuleIgnore && rules[0].ssidMatch == bypass
            && rules[0].interfaceTypeMatch == .any
            && rules[0].dnsSearchDomainMatch == nil
            && rules[0].dnsServerAddressMatch == nil
            && rules[0].probeURL == nil
    }

    private func onDemandRules() -> [NEOnDemandRule] {
        var rules: [NEOnDemandRule] = []
        let bypass = profileStore.bypassWifiSsids()
        if !bypass.isEmpty {
            let ignore = NEOnDemandRuleIgnore()
            ignore.ssidMatch = bypass
            rules.append(ignore)
        }
        rules.append(NEOnDemandRuleConnect())
        return rules
    }
#else
    private func matchingManager() async throws -> NETunnelProviderManager? {
        nil
    }
#endif

    private static func statusString(_ status: NEVPNStatus) -> String {
        switch status {
        case .connected:
            return "connected"
        case .connecting, .reasserting:
            return "connecting"
        case .disconnecting:
            return "disconnecting"
        case .disconnected, .invalid:
            return "disconnected"
        @unknown default:
            return "disconnected"
        }
    }

    private static func isValidBundleIdentifier(_ value: String) -> Bool {
        let components = value.split(separator: ".")
        guard components.count >= 2 else { return false }
        return components.allSatisfy { component in
            !component.isEmpty && component.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }
        }
    }
}
