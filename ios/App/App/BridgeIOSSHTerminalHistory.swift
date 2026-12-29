import SwiftTerm
import SwiftUI
import UIKit

/// A snapshot lives only while it is being reviewed. The live emulator keeps
/// receiving PTY bytes underneath it. A switch or reconnect discards both the
/// pending request and the old viewport, even if the SSH reply arrives later.
@MainActor
final class BridgeIOSSHTerminalHistory: ObservableObject {
    @Published private(set) var review: BridgeIOSSHTerminalView?
    @Published private(set) var loading = false
    @Published private(set) var scrolledBack = false
    @Published var message: String?
    weak var live: BridgeIOSSHTerminalView?
    var hasTmuxClient: () -> Bool = { false }
    var load: (() async throws -> Data)?
    private var task: Task<Void, Never>?

    func bind(_ terminal: BridgeIOSSHTerminalView) {
        reset()
        live?.history = nil
        live = terminal
        live?.history = self
        scrolledBack = terminal.canScroll && terminal.scrollPosition < 1
    }

    func reset() {
        task?.cancel()
        task = nil
        loading = false
        message = nil
        review?.updateUiClosed()
        review = nil
        scrolledBack = false
    }

    func show(swipeUpForEarlier: Bool = false) {
        guard let live, let load, !loading, review == nil else { return }
        message = nil
        loading = true
        task = Task { @MainActor [weak self, weak live] in
            do {
                let data = try await load()
                try Task.checkCancellation()
                let bytes = await Task.detached(priority: .userInitiated) {
                    BridgeIOSSHTmuxCommand.terminalBytes(data)
                }.value
                guard !Task.isCancelled, let self, let live, self.live === live else { return }
                let display = BridgeIOSSHTerminalView(frame: CGRect(origin: .zero, size: live.bounds.size))
                display.swipeUpForEarlier = swipeUpForEarlier
                display.allowMouseReporting = false
                display.inputView = UIView(frame: .zero)
                display.inputAccessoryView = nil
                display.accessibilityIdentifier = "ssh.history"
                let chunk = 16 * 1024
                for start in stride(from: 0, to: bytes.count, by: chunk) {
                    if start > 0 { await Task.yield() }
                    guard !Task.isCancelled else { display.updateUiClosed(); return }
                    display.feed(byteArray: bytes[start..<min(start + chunk, bytes.count)])
                }
                guard display.canScroll else {
                    display.updateUiClosed()
                    throw BridgeIOSSHTmuxError.noHistory
                }
                _ = live.resignFirstResponder()
                display.scrollUp(lines: 6)
                display.history = self
                self.review = display
                self.loading = false
            } catch {
                guard !Task.isCancelled, let self else { return }
                self.loading = false
                self.message = error.localizedDescription
            }
        }
    }

    func didScroll(_ terminal: BridgeIOSSHTerminalView) {
        let aboveBottom = terminal.canScroll && terminal.scrollPosition < 1
        if terminal === review {
            if !aboveBottom && (terminal.isTracking || terminal.isDecelerating || terminal.isDragging) {
                returnToLive()
            }
        } else if terminal === live && scrolledBack != aboveBottom {
            scrolledBack = aboveBottom
        }
    }

    func returnToLive() {
        reset()
        live?.scroll(toPosition: 1)
    }
}

struct BridgeIOSSHTerminalViewport: View {
    let terminal: BridgeIOSSHTerminalView
    @ObservedObject var history: BridgeIOSSHTerminalHistory

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            BridgeIOSSHTerminalRepresentable(terminal: terminal)
                .id(ObjectIdentifier(terminal))
                .accessibilityHidden(history.review != nil)
                .allowsHitTesting(history.review == nil)
            if let review = history.review {
                BridgeIOSSHTerminalRepresentable(terminal: review)
                    .id(ObjectIdentifier(review))
            }
            if let message = history.message {
                Button { history.message = nil } label: {
                    HStack {
                        Text(message).font(.footnote).multilineTextAlignment(.leading)
                        Image(systemName: "xmark.circle")
                    }
                    .padding(10)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                }
                .padding(8)
            } else if history.loading || history.review != nil || history.scrolledBack {
                Button { history.returnToLive() } label: {
                    HStack(spacing: 6) {
                        if history.loading { ProgressView().tint(.white) }
                        else { Image(systemName: "arrow.down") }
                        if history.review != nil { Text("返回实时").font(.caption.weight(.medium)) }
                    }
                    .frame(minWidth: 20, minHeight: 20)
                    .padding(10)
                    .foregroundStyle(.white)
                    .background(Color(white: 0.22).opacity(0.94), in: Capsule())
                }
                .accessibilityLabel(history.loading ? "取消加载历史" : history.review != nil ? "返回实时" : "返回底部")
                .padding(8)
            }
        }
    }
}

private struct BridgeIOSSHTerminalRepresentable: UIViewRepresentable {
    let terminal: BridgeIOSSHTerminalView

    func makeUIView(context: Context) -> BridgeIOSSHTerminalView { terminal }
    func updateUIView(_ view: BridgeIOSSHTerminalView, context: Context) {}
}

/// On an alternate screen UIScrollView is already at its top. A page sheet
/// would otherwise consume the downward drag and dismiss the SSH workspace.
private final class BridgeIOSSHHistoryPan: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let view = view as? BridgeIOSSHTerminalView, let history = view.history,
              !view.hasActiveSelection else { return false }
        let v = velocity(in: view)
        guard abs(v.y) > abs(v.x) * 1.4 else { return false }
        if view === history.review { return view.swipeUpForEarlier }
        guard view === history.live else { return false }
        // Other full-screen programs also use the alternate buffer. Only take
        // upward swipes for tmux, keeping pull-down discovery for manual attach.
        if !view.canScroll && (view.pty?.target != nil || history.hasTmuxClient()) { return true }
        return v.y > 0 && view.getTerminal().isCurrentBufferAlternate
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        guard other is UIPanGestureRecognizer, let view, let ancestor = other.view else { return false }
        return ancestor !== view && view.isDescendant(of: ancestor)
    }
}

final class BridgeIOSSHTerminalView: TerminalView, TerminalViewDelegate {
    weak var pty: BridgeIOSSHPTY?
    weak var history: BridgeIOSSHTerminalHistory?
    fileprivate var swipeUpForEarlier = false
    private var panStartRow = 0
    private var wasAboveBottom = false
    var bufferChanged: (() -> Void)?

    override func bufferActivated(source: Terminal) {
        super.bufferActivated(source: source)
        bufferChanged?()
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        terminalDelegate = self
        nativeBackgroundColor = .black
        nativeForegroundColor = UIColor(white: 0.9, alpha: 1)
        backgroundColor = .black
        isOpaque = true
        contentInsetAdjustmentBehavior = .never
        font = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        changeScrollback(5_000)
        isScrollEnabled = true
        alwaysBounceVertical = true
        showsHorizontalScrollIndicator = false
        accessibilityIdentifier = "ssh.live"
        let historyPan = BridgeIOSSHHistoryPan(target: self, action: #selector(reviewPan(_:)))
        historyPan.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        historyPan.maximumNumberOfTouches = 1
        historyPan.delegate = historyPan
        addGestureRecognizer(historyPan)
        panGestureRecognizer.require(toFail: historyPan)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func mouseModeChanged(source: Terminal) {
        // SwiftTerm adds a second pan recognizer when a remote program enables
        // mouse tracking. Keep pointer drags, but give finger drags to UIScrollView.
        let before = gestureRecognizers ?? []
        super.mouseModeChanged(source: source)
        for case let pan as UIPanGestureRecognizer in gestureRecognizers ?? [] where !before.contains(pan) {
            pan.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue),
                                     NSNumber(value: UITouch.TouchType.pencil.rawValue)]
        }
    }

    @objc private func reviewPan(_ pan: UIPanGestureRecognizer) {
        guard let history else { return }
        if self === history.live {
            if pan.state == .began { history.show(swipeUpForEarlier: pan.velocity(in: self).y < 0) }
            return
        }

        // Keep the direction of the opening swipe for this snapshot only.
        // Pull-down and clock entry retain SwiftTerm's native scrolling.
        guard self === history.review, swipeUpForEarlier, bounds.height > 0 else { return }
        let terminal = getTerminal()
        if pan.state == .began { panStartRow = terminal.getTopVisibleRow() }
        guard pan.state == .began || pan.state == .changed || pan.state == .ended else { return }
        let distance = pan.translation(in: window).y
        let row = panStartRow + Int((distance * CGFloat(terminal.rows) / bounds.height).rounded())
        if row != terminal.getTopVisibleRow() {
            scrollTo(row: row)
        }
        if pan.state == .ended && scrollPosition >= 1 { history.returnToLive() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard history != nil else { return }
        let aboveBottom = canScroll && scrollPosition < 1
        guard wasAboveBottom != aboveBottom else { return }
        wasAboveBottom = aboveBottom
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.history?.didScroll(self)
        }
    }

    override func paste(_ sender: Any?) {
        if pty != nil { super.paste(sender) }
    }

    override func isProcessTrusted(source: Terminal) -> Bool {
        pty != nil && super.isProcessTrusted(source: source)
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        pty?.resize(cols: newCols, rows: newRows)
    }

    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        pty?.send(Data(data))
    }

    func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        guard let url = URL(string: link) else { return }
        UIApplication.shared.open(url)
    }

    func bell(source: TerminalView) {}

    func clipboardCopy(source: TerminalView, content: Data) {
        guard pty != nil else { return }
        UIPasteboard.general.setValue(content, forPasteboardType: "public.utf8-plain-text")
    }

    func clipboardRead(source: TerminalView) -> Data? {
        pty == nil ? nil : UIPasteboard.general.string?.data(using: .utf8)
    }

    func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
}
