import Foundation

struct BridgeIOSSHProfile: Codable, Identifiable, Equatable {
    let id: String
    var label: String
    var host: String
    var port: Int
    var username: String
    var keyId: String
    var startupCommand: String
}

/// Stores connection metadata only. Several profiles can refer to the same Keychain item.
final class BridgeIOSSHProfileStore {
    static let shared = BridgeIOSSHProfileStore()
    private let defaultsKey = "bridge.ios.ssh.profiles"
    private let defaultProfileKey = "bridge.ssh.default-profile-id.v1"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    enum StoreError: LocalizedError {
        case invalid, missing, full

        var errorDescription: String? {
            switch self {
            case .invalid: return "请填写有效的主机、端口和用户名。"
            case .missing: return "这台主机已被删除，请重新选择或添加主机。"
            case .full: return "已保存 32 台主机，请先删除不需要的配置。"
            }
        }
    }

    private func records() throws -> [BridgeIOSSHProfile] {
        guard let data = defaults.data(forKey: defaultsKey) else { return [] }
        return try JSONDecoder().decode([BridgeIOSSHProfile].self, from: data)
    }

    func list() -> [BridgeIOSSHProfile] {
        (try? records()) ?? []
    }

    var defaultProfileID: String? {
        get {
            guard let id = defaults.string(forKey: defaultProfileKey),
                  list().contains(where: { $0.id == id && !$0.keyId.isEmpty }) else { return nil }
            return id
        }
        set {
            if let id = newValue {
                defaults.set(id, forKey: defaultProfileKey)
            } else {
                defaults.removeObject(forKey: defaultProfileKey)
            }
        }
    }

    func save(editing id: String?, host: String, port: Int, username: String,
              startupCommand: String, keyId: String) throws -> BridgeIOSSHProfile {
        let host = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let username = username.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !host.isEmpty, !username.isEmpty, (1...65_535).contains(port) else { throw StoreError.invalid }
        var profiles = try records()
        let profile = BridgeIOSSHProfile(id: id ?? UUID().uuidString, label: "\(username)@\(host):\(port)",
                                         host: host, port: port, username: username, keyId: keyId,
                                         startupCommand: startupCommand)
        if let id {
            guard let index = profiles.firstIndex(where: { $0.id == id }) else { throw StoreError.missing }
            profiles[index] = profile
        } else {
            guard profiles.count < 32 else { throw StoreError.full }
            profiles.insert(profile, at: 0)
        }
        try persist(profiles)
        return profile
    }

    func delete(id: String) throws {
        var profiles = try records()
        guard let index = profiles.firstIndex(where: { $0.id == id }) else { throw StoreError.missing }
        profiles.remove(at: index)
        try persist(profiles)
    }

    func clearKeyReference(_ keyId: String) throws {
        guard !keyId.isEmpty else { return }
        var profiles = try records()
        for index in profiles.indices where profiles[index].keyId == keyId {
            profiles[index].keyId = ""
        }
        try persist(profiles)
    }

    private func persist(_ profiles: [BridgeIOSSHProfile]) throws {
        defaults.set(try JSONEncoder().encode(profiles), forKey: defaultsKey)
        if let id = defaults.string(forKey: defaultProfileKey),
           !profiles.contains(where: { $0.id == id && !$0.keyId.isEmpty }) {
            defaultProfileID = nil
        }
    }
}
