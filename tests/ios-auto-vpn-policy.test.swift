import Foundation

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

@main
struct BridgeAutoVpnPolicyTests {
    static func main() {
        expect(BridgeAutoVpnPolicy.networkDecision(bypassSsids: [], currentSsid: nil) == .connect,
               "no exceptions allow startup even when iOS cannot supply an SSID")
        expect(BridgeAutoVpnPolicy.networkDecision(bypassSsids: [], currentSsid: "Office") == .connect,
               "an empty exception list permits a known Wi-Fi network")
        expect(BridgeAutoVpnPolicy.networkDecision(bypassSsids: ["Office"], currentSsid: "Office") == .bypassed,
               "a configured Wi-Fi exception must not trigger a host-side start")
        expect(BridgeAutoVpnPolicy.networkDecision(bypassSsids: ["Office"], currentSsid: "Home") == .connect,
               "a known network outside the exception list permits a start")
        expect(BridgeAutoVpnPolicy.networkDecision(bypassSsids: ["Office"], currentSsid: nil) == .deferToOnDemand,
               "an unknown SSID with exceptions is left to iOS On Demand")
        expect(BridgeAutoVpnPolicy.networkDecision(bypassSsids: ["Office"], currentSsid: "office") == .connect,
               "SSID matching remains case-sensitive")

        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "verify-x509-name private.example name") == "verify-x509-name",
               "a server identity requirement cannot be silently ignored")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "  --TLS-VERSION-MIN 1.3") == "tls-version-min",
               "security requirements are detected without returning arguments")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "\u{FEFF}verify-x509-name server name") == "verify-x509-name",
               "a UTF-8 byte order mark cannot hide a directive")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "pull-filter ignore route") == "pull-filter",
               "an unsupported routing filter is rejected")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "<tls-crypt-v2>\nsecret\n</tls-crypt-v2>") == "tls-crypt-v2",
               "unsupported inline key blocks are rejected")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "# verify-x509-name ignored\n<ca>\nverify-x509-name key-material\n</ca>\nremote example.com") == nil,
               "comments and inline certificates are not treated as directives")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "<ca>\nkey-material\n</ca> # trailing comment\nverify-x509-name server name") == "verify-x509-name",
               "a closing inline tag with a comment must not hide subsequent requirements")
        expect(BridgeAutoVpnPolicy.unsupportedSensitiveDirective(in: "remote-cert-tls server\nroute-nopull\nremote example.com") == nil,
               "supported directives remain usable")

        let now = Date(timeIntervalSince1970: 1_000)
        expect(BridgeAutoVpnPolicy.retryDelay(lastAttempt: nil, now: now, minimumInterval: 30) == 0,
               "the first foreground check runs immediately")
        expect(BridgeAutoVpnPolicy.retryDelay(lastAttempt: now, now: now, minimumInterval: 30) == 30,
               "a repeated event is throttled")
        expect(BridgeAutoVpnPolicy.retryDelay(lastAttempt: now, now: now.addingTimeInterval(12), minimumInterval: 30) == 18,
               "network changes wait only for the remaining retry interval")
        expect(BridgeAutoVpnPolicy.retryDelay(lastAttempt: now, now: now.addingTimeInterval(35), minimumInterval: 30) == 0,
               "a later event can retry immediately")
        expect(BridgeAutoVpnPolicy.retryDelay(lastAttempt: now, now: now.addingTimeInterval(-90), minimumInterval: 30) == 30,
               "a backward clock change cannot create an unbounded delay")
        print("iOS automatic VPN policy tests passed")
    }
}
