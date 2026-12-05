import Foundation

enum BridgeAutoVpnNetworkDecision: Equatable {
    case connect
    case bypassed
    case deferToOnDemand
}

enum BridgeAutoVpnPolicy {
    /// An unknown SSID matters only when an exception has been configured.
    /// On Demand can apply its own SSID rules without exposing the SSID to us.
    static func networkDecision(bypassSsids: [String], currentSsid: String?) -> BridgeAutoVpnNetworkDecision {
        guard !bypassSsids.isEmpty else { return .connect }
        guard let currentSsid else { return .deferToOnDemand }
        return bypassSsids.contains(currentSsid) ? .bypassed : .connect
    }

    /// TunnelKit silently discards unrecognised directives. Refuse known
    /// security and routing requirements that it cannot enforce, without ever
    /// returning the line or its potentially sensitive arguments.
    static func unsupportedSensitiveDirective(in contents: String) -> String? {
        let unsupported: Set<String> = [
            "verify-x509-name", "verify-hash", "peer-fingerprint", "tls-verify", "tls-remote",
            "remote-cert-ku", "remote-cert-eku", "crl-verify", "tls-cert-profile",
            "tls-version-min", "tls-version-max", "tls-cipher", "tls-ciphersuites",
            "tls-crypt-v2", "pull-filter", "route-noexec", "redirect-private"
        ]
        var block: String?
        for raw in contents.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}")))
            guard !line.isEmpty, !line.hasPrefix("#"), !line.hasPrefix(";") else { continue }
            if let name = block {
                if line.lowercased().hasPrefix("</\(name)>") { block = nil }
                continue
            }
            if line.hasPrefix("<"), let end = line.firstIndex(of: ">") {
                let tag = String(line[line.index(after: line.startIndex)..<end]).lowercased()
                if unsupported.contains(tag) { return tag }
                if !tag.hasPrefix("/") { block = tag }
                continue
            }
            let token = line.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
            let name = (token.hasPrefix("--") ? String(token.dropFirst(2)) : token).lowercased()
            if unsupported.contains(name) { return name }
        }
        return nil
    }

    /// Limit host-side retries while allowing the system tunnel to reconnect
    /// independently. A clock adjustment must not cause an unbounded delay.
    static func retryDelay(lastAttempt: Date?, now: Date, minimumInterval: TimeInterval) -> TimeInterval {
        guard let lastAttempt else { return 0 }
        let elapsed = max(0, now.timeIntervalSince(lastAttempt))
        return max(0, minimumInterval - elapsed)
    }
}
