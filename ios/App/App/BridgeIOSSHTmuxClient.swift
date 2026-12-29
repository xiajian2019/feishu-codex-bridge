import Foundation

struct BridgeIOSSHTmuxID: Hashable {
    let serverPID: Int
    let sessionID: String
    let createdAt: Int
}

struct BridgeIOSSHTmuxSession: Identifiable, Equatable {
    let id: BridgeIOSSHTmuxID
    let name: String
    let windows: Int
    let cwd: String
}

struct BridgeIOSSHTmuxClient: Equatable {
    let tty: String
    let pid: Int
    let target: BridgeIOSSHTmuxID
    let pane: String
}

struct BridgeIOSSHTmuxSnapshot {
    let sessions: [BridgeIOSSHTmuxSession]
    let clients: [BridgeIOSSHTmuxClient]

    func client(on tty: String?) -> BridgeIOSSHTmuxClient? {
        guard let tty else { return nil }
        return clients.first { $0.tty == tty }
    }

    func session(for client: BridgeIOSSHTmuxClient?) -> BridgeIOSSHTmuxSession? {
        sessions.first { $0.id == client?.target }
    }
}

enum BridgeIOSSHTmuxError: LocalizedError {
    case unavailable, failed, timeout, tooLarge, invalid, changed, disconnected, noHistory, uncertain

    var errorDescription: String? {
        switch self {
        case .unavailable: return "SSH 主机未找到 tmux，请检查安装和 PATH。"
        case .failed: return "SSH 主机未能执行 tmux 操作，请刷新后重试。"
        case .timeout: return "等待 tmux 响应超时，请刷新后确认。"
        case .tooLarge: return "tmux 返回内容过大，请稍后重试。"
        case .invalid: return "无法确认 tmux 会话信息，请刷新后重试。"
        case .changed: return "目标会话、客户端或窗格已变化，请刷新后重新选择。"
        case .disconnected: return "SSH 连接已断开。"
        case .noHistory: return "当前窗格没有可回看的历史。"
        case .uncertain: return "尚未确认当前 tmux 会话，已暂停输入。请刷新核对。"
        }
    }
}

/// Only validated tmux IDs and the PTY allocated to this SSH connection can
/// become arguments. Session names, paths and terminal output are display data.
enum BridgeIOSSHTmuxCommand {
    private static let sessionFormat = "S\t#{pid}\t#{session_id}\t#{session_created}\t#{session_windows}\t#{session_name}\t#{pane_current_path}"
    private static let clientFormat = "C\t#{pid}\t#{session_id}\t#{session_created}\t#{client_tty}\t#{client_pid}\t#{pane_id}"
    static let ttyOSC = 9876

    private static func quote(_ text: String) -> String {
        "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    private static func command(_ script: String) -> String {
        let prefix = "PATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin\"; export PATH; command -v tmux >/dev/null || exit 127; "
        return "/bin/sh -c " + quote(prefix + script)
    }

    /// Print a one-use private OSC before starting the interactive program.
    /// SwiftTerm handles fragmented escape sequences, without parsing shell prompts.
    static func ptyCommand(nonce: UUID, target: BridgeIOSSHTmuxID?) throws -> String {
        let marker = "printf '\\033]\(ttyOSC);\(nonce.uuidString):%s\\007' \"$(tty)\"; "
        if let target {
            let check = try checkTarget(target)
            // tmux may flush the PTY on entry. Wait for the marker to reach this
            // specific client first. The only input enabled here is one newline.
            return command(check + marker + "IFS= read -r ack && [ -z \"$ack\" ] || exit 42; " +
                           check + "exec tmux -u attach-session -t \(quote(target.sessionID))")
        }
        return "/bin/sh -c " + quote(marker + "exec \"${SHELL:-/bin/sh}\" -l")
    }

    static func tty(from payload: String, nonce: UUID) -> String? {
        let prefix = nonce.uuidString + ":"
        guard payload.hasPrefix(prefix) else { return nil }
        let tty = String(payload.dropFirst(prefix.count))
        return validTTY(tty) ? tty : nil
    }

    static var list: String {
        // No server is a normal empty picker. No command here starts a server.
        command("""
        result=$(tmux -u list-sessions -F \(quote(sessionFormat)) \\; list-clients -F \(quote(clientFormat)) 2>&1) || {
          case "$result" in
            *"no server running"*|*"no sessions"*|*"No such file or directory"*) exit 0 ;;
            *) exit 1 ;;
          esac
        }
        printf '%s\\n' "$result"
        """)
    }

    static func select(_ target: BridgeIOSSHTmuxID?, for client: BridgeIOSSHTmuxClient) throws -> String {
        let check = try checkClient(client)
        if let target {
            guard target.serverPID == client.target.serverPID else { throw BridgeIOSSHTmuxError.changed }
            return try command(checkTarget(target) + check +
                "tmux switch-client -c \(quote(client.tty)) -t \(quote(target.sessionID))")
        }
        return command(check + "tmux detach-client -t \(quote(client.tty))")
    }

    static func history(_ client: BridgeIOSSHTmuxClient) throws -> String {
        let check = try checkClient(client)
        return command(check + "tmux -u capture-pane -e -p -S -1000 -t \(quote(client.pane)) || exit 1; " + check + ":")
    }

    private static func checkTarget(_ id: BridgeIOSSHTmuxID) throws -> String {
        guard validID(id.sessionID, "$"), id.serverPID > 0, id.createdAt >= 0 else { throw BridgeIOSSHTmuxError.invalid }
        let expected = "\(id.serverPID) \(id.sessionID) \(id.createdAt)"
        return "[ \"$(tmux display-message -p -t \(quote(id.sessionID)) '#{pid} #{session_id} #{session_created}')\" = \(quote(expected)) ] || exit 42; "
    }

    private static func checkClient(_ client: BridgeIOSSHTmuxClient) throws -> String {
        let id = client.target
        guard validTTY(client.tty), client.pid > 0, validID(client.pane, "%"),
              validID(id.sessionID, "$"), id.serverPID > 0, id.createdAt >= 0 else { throw BridgeIOSSHTmuxError.invalid }
        let row = "C\t\(id.serverPID)\t\(id.sessionID)\t\(id.createdAt)\t\(client.tty)\t\(client.pid)\t\(client.pane)"
        // Match the snapshot's -u even when the SSH exec channel has no UTF-8
        // locale. Otherwise tmux converts the field separators from tabs to "_".
        return "tmux -u list-clients -F \(quote(clientFormat)) | grep -Fqx \(quote(row)) || exit 42; "
    }

    private static func validID(_ value: String, _ prefix: Character) -> Bool {
        value.first == prefix && (2...17).contains(value.utf8.count) &&
            value.utf8.dropFirst().allSatisfy { (48...57).contains($0) }
    }

    private static func validTTY(_ value: String) -> Bool {
        value.range(of: #"\A/dev/(tty[A-Za-z0-9_-]+|pts/[0-9]+)\z"#, options: .regularExpression) != nil
    }

    /// capture-pane emits LF. Keep text and SGR colour codes, never replay
    /// arbitrary terminal controls (clipboard, reports, alternate buffer, etc.).
    static func terminalBytes(_ data: Data) -> [UInt8] {
        let bytes = Array(data)
        var result: [UInt8] = []
        result.reserveCapacity(bytes.count)
        var index = 0
        while index < bytes.count {
            let start = index
            let byte = bytes[index]
            index += 1
            if byte == 27, index < bytes.count {
                let kind = bytes[index]
                index += 1
                switch kind {
                case 91: // CSI: only numeric SGR parameters are needed here.
                    let params = index
                    while index < bytes.count, (0x20...0x3f).contains(bytes[index]) { index += 1 }
                    guard index < bytes.count else { break }
                    if bytes[index] == 109, index - params < 128,
                       bytes[params..<index].allSatisfy({ (48...59).contains($0) }) {
                        result.append(contentsOf: bytes[start...index])
                    }
                    index += 1
                case 93, 80, 88, 94, 95: // OSC, DCS, SOS, PM, APC
                    while index < bytes.count {
                        let current = bytes[index]
                        index += 1
                        if current == 7 || (current == 92 && bytes[index - 2] == 27) { break }
                    }
                case 0x20...0x2f:
                    while index < bytes.count, (0x20...0x2f).contains(bytes[index]) { index += 1 }
                    if index < bytes.count { index += 1 }
                default: break
                }
            } else if byte == 10 {
                result.append(contentsOf: [13, 10])
            } else if byte == 9 || (byte >= 32 && byte != 127) {
                result.append(byte)
            }
        }
        if result.suffix(2).elementsEqual([13, 10]) { result.removeLast(2) }
        return result
    }

    static func parse(_ bytes: Data) throws -> BridgeIOSSHTmuxSnapshot {
        var sessions: [BridgeIOSSHTmuxSession] = []
        var clients: [BridgeIOSSHTmuxClient] = []
        var seen = Set<String>()
        var ttys = Set<String>()
        for line in String(decoding: bytes, as: UTF8.self).split(separator: "\n") {
            let fields = line.split(separator: "\t", maxSplits: 6, omittingEmptySubsequences: false).map(String.init)
            guard fields.count == 7, let server = Int(fields[1]), server > 0, validID(fields[2], "$"),
                  let created = Int(fields[3]), created >= 0 else { throw BridgeIOSSHTmuxError.invalid }
            let id = BridgeIOSSHTmuxID(serverPID: server, sessionID: fields[2], createdAt: created)
            switch fields[0] {
            case "S":
                guard let count = Int(fields[4]), count > 0, seen.insert(fields[2]).inserted,
                      !fields[5].isEmpty else { throw BridgeIOSSHTmuxError.invalid }
                sessions.append(.init(id: id, name: fields[5], windows: count,
                                      cwd: fields[6].hasPrefix("/") ? fields[6] : ""))
            case "C":
                // Control clients have no terminal. They can never be ours.
                guard validTTY(fields[4]) else { continue }
                guard let pid = Int(fields[5]), pid > 0, validID(fields[6], "%"),
                      ttys.insert(fields[4]).inserted else { throw BridgeIOSSHTmuxError.invalid }
                clients.append(.init(tty: fields[4], pid: pid, target: id, pane: fields[6]))
            default:
                throw BridgeIOSSHTmuxError.invalid
            }
        }
        let ids = Set(sessions.map(\.id))
        guard clients.allSatisfy({ ids.contains($0.target) }) else { throw BridgeIOSSHTmuxError.changed }
        return BridgeIOSSHTmuxSnapshot(sessions: sessions, clients: clients)
    }
}
