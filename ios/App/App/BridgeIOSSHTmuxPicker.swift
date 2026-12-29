import SwiftUI

struct BridgeIOSSHTmuxPicker: View {
    let sessions: [BridgeIOSSHTmuxSession]
    let current: BridgeIOSSHTmuxID?
    let busy: Bool
    let uncertain: Bool
    let notice: String?
    let refresh: () -> Void
    let select: (BridgeIOSSHTmuxSession?) -> Void

    @State private var query = ""
    @Environment(\.dismiss) private var dismiss

    private var matches: [BridgeIOSSHTmuxSession] {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sessions.filter {
            text.isEmpty || $0.name.localizedCaseInsensitiveContains(text) || $0.cwd.localizedCaseInsensitiveContains(text)
        }
    }

    var body: some View {
        NavigationView {
            List {
                if let notice {
                    Text(notice).foregroundStyle(.red).font(.footnote)
                }
                if matches.isEmpty && !busy && notice == nil {
                    Text(sessions.isEmpty ? "这台 SSH 主机上没有 tmux 会话。" : "没有匹配的会话。")
                        .foregroundStyle(.secondary)
                }
                ForEach(matches) { session in
                    Button { select(session) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: current == session.id ? "checkmark.circle.fill" : "terminal")
                                .foregroundStyle(current == session.id ? Color.green : Color.secondary)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(session.name).font(.body.weight(.medium)).lineLimit(1)
                                if !session.cwd.isEmpty {
                                    Text(session.cwd).font(.caption.monospaced()).foregroundStyle(.secondary)
                                        .lineLimit(1).truncationMode(.middle)
                                }
                            }
                            Spacer(minLength: 4)
                            Text(current == session.id ? "当前" : "\(session.windows) 个窗口")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy || uncertain)
                }
                if current != nil && !uncertain {
                    Button { select(nil) } label: {
                        Label("返回 SSH Shell", systemImage: "arrow.uturn.backward")
                    }.disabled(busy)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索会话或目录")
            .navigationTitle("tmux 会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("关闭") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .navigationBarTrailing) {
                    if busy { ProgressView() }
                    else {
                        Button(action: refresh) { Image(systemName: "arrow.clockwise") }
                            .accessibilityLabel("刷新 tmux 会话")
                    }
                }
            }
        }
        .navigationViewStyle(.stack)
        .interactiveDismissDisabled(busy)
    }
}
