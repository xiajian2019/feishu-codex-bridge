import Foundation

// swiftc ios/App/App/BridgeIOSSH{ProfileStore,TmuxClient}.swift tests/ios-ssh-workspace.test.swift -o /tmp/ios-ssh-workspace
@main
struct BridgeIOSSHWorkspaceTests {
    static func main() throws {
        try profiles()
        try tmux()
        print("iOS SSH profile and tmux tests passed")
    }

    static func profiles() throws {
        let name = "bridge.ssh.profile.tests." + UUID().uuidString
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let store = BridgeIOSSHProfileStore(defaults: defaults)
        let first = try store.save(editing: nil, host: "mac.local", port: 22, username: "old",
                                   startupCommand: "", keyId: "shared")
        let second = try store.save(editing: nil, host: "other", port: 2222, username: "new",
                                    startupCommand: "pwd", keyId: "shared")
        store.defaultProfileID = first.id
        let changed = try store.save(editing: first.id, host: " other ", port: 2222, username: "new ",
                                     startupCommand: "date", keyId: "shared")
        precondition(changed.id == first.id && changed.label == "new@other:2222")
        precondition(store.defaultProfileID == first.id)
        let reopened = BridgeIOSSHProfileStore(defaults: defaults)
        precondition(reopened.list() == [second, changed], "matching another address must not update the wrong profile")
        try reopened.delete(id: first.id)
        precondition(store.list() == [second] && store.defaultProfileID == nil)
        precondition(defaults.string(forKey: "bridge.ssh.default-profile-id.v1") == nil)
        do {
            _ = try store.save(editing: first.id, host: "mac", port: 22, username: "qa", startupCommand: "", keyId: "")
            preconditionFailure("a stale edit resurrected a deleted profile")
        } catch BridgeIOSSHProfileStore.StoreError.missing {}
        store.defaultProfileID = second.id
        try store.clearKeyReference("unrelated")
        precondition(store.defaultProfileID == second.id && store.list() == [second])
        try store.delete(id: second.id)
        precondition(store.list().isEmpty && store.defaultProfileID == nil)
        for port in 1...32 {
            _ = try store.save(editing: nil, host: "mac", port: port, username: "test", startupCommand: "", keyId: "")
        }
        let previous = store.list()
        do {
            _ = try store.save(editing: nil, host: "extra", port: 22, username: "test", startupCommand: "", keyId: "")
            preconditionFailure("overflow must not evict the last profile")
        } catch BridgeIOSSHProfileStore.StoreError.full {}
        precondition(previous == store.list())
    }

    static func tmux() throws {
        typealias Command = BridgeIOSSHTmuxCommand
        let nonce = UUID()
        let tty = "/dev/ttys003"
        precondition(Command.tty(from: "\(nonce.uuidString):\(tty)", nonce: nonce) == tty)
        precondition(Command.tty(from: "\(UUID().uuidString):\(tty)", nonce: nonce) == nil)
        precondition(Command.tty(from: "\(nonce.uuidString):/dev/pts/7", nonce: nonce) == "/dev/pts/7")
        precondition(Command.tty(from: "\(nonce.uuidString):/dev/pts/7\n", nonce: nonce) == nil)
        let rows = """
        S\t901\t$2\t700\t1\t会话 A\t/dir/中文
        S\t901\t$5\t800\t3\tB's test; echo foo\t/dir/other
        C\t901\t$2\t700\t/dev/ttys002\t552\t%3
        C\t901\t$2\t700\t/dev/ttys003\t553\t%3
        """
        let snapshot = try Command.parse(Data(rows.utf8))
        let client = snapshot.client(on: tty)!
        let target = snapshot.sessions[1]
        precondition(client.pid == 553 && snapshot.client(on: nil) == nil)
        precondition(snapshot.session(for: client)?.cwd == "/dir/中文")
        let attach = try Command.ptyCommand(nonce: nonce, target: target.id)
        let change = try Command.select(target.id, for: client)
        let detach = try Command.select(nil, for: client)
        let capture = try Command.history(client)
        precondition(attach.contains("attach-session") && attach.contains("800") && !attach.contains(target.name))
        precondition(change.contains("switch-client -c") && change.contains(tty) && !change.contains("ttys002"))
        precondition(change.contains("$5") && !change.contains("echo foo"))
        precondition(detach.contains("detach-client -t") && !detach.contains("kill-"))
        precondition(capture.contains("capture-pane") && capture.contains("-1000") && capture.contains("%3"))
        // SSH exec may have LC_ALL=C. Without -u tmux replaces the tabs in
        // list-clients with underscores, so even the original client fails the check.
        let clientCheck = "tmux -u list-clients -F "
        let guards = capture.components(separatedBy: "tmux -u capture-pane")
        precondition(guards.count == 2 && guards.allSatisfy { $0.contains(clientCheck) && $0.contains(tty) })
        precondition(change.contains(clientCheck) && detach.contains(clientCheck))
        precondition(!capture.contains("send-keys") && !capture.contains("copy-mode"))
        let escaped = Data("第一行\n\u{1b}[31m红色\u{1b}[0m\r\n\u{1b}[?1049hnext\n".utf8)
        let text = String(decoding: Command.terminalBytes(escaped), as: UTF8.self)
        precondition(text == "第一行\r\n\u{1b}[31m红色\u{1b}[0m\r\nnext")
        let control = Data("aa\u{1b}]52;c;ignored\u{7}bb\u{1b}Pdata\u{1b}\\cc\u{1b}[34".utf8)
        precondition(String(decoding: Command.terminalBytes(control), as: UTF8.self) == "aabbcc")
        for broken in [rows + "\n" + rows, rows.replacingOccurrences(of: "$2", with: "$2;"),
                       rows.replacingOccurrences(of: "%3", with: "%3'"),
                       rows.replacingOccurrences(of: "700\t/dev", with: "701\t/dev")] {
            precondition((try? Command.parse(Data(broken.utf8))) == nil)
        }
        let invalid = BridgeIOSSHTmuxID(serverPID: 901, sessionID: "bad-name", createdAt: 800)
        precondition((try? Command.select(invalid, for: client)) == nil)
        let replaced = BridgeIOSSHTmuxID(serverPID: 902, sessionID: "$2", createdAt: 700)
        precondition((try? Command.select(replaced, for: client)) == nil)
    }
}
