import Foundation
import NIOCore
import NIOSSH
import UIKit

/// The login shell and a picker-created tmux client have separate emulators and
/// input queues. The original shell can keep running an arbitrary foreground job.
@MainActor
final class BridgeIOSSHPTY {
    let terminal: BridgeIOSSHTerminalView
    let target: BridgeIOSSHTmuxID?
    let nonce = UUID()
    private(set) var channel: Channel?
    private(set) var tty: String?
    private(set) var exited = false
    private var queue: NIOLoopBound<BridgeIOSSHInputQueue>?
    var inputPaused: Bool
    var onReady: (() -> Void)?
    var onExit: (() -> Void)?

    init(frame: CGRect = .zero, target: BridgeIOSSHTmuxID? = nil) {
        self.target = target
        inputPaused = target != nil
        terminal = BridgeIOSSHTerminalView(frame: frame)
        terminal.pty = self
        terminal.getTerminal().registerOscHandler(code: BridgeIOSSHTmuxCommand.ttyOSC) { [weak self] bytes in
            guard let self, self.tty == nil,
                  let path = BridgeIOSSHTmuxCommand.tty(from: String(decoding: bytes, as: UTF8.self), nonce: self.nonce) else { return }
            self.tty = path
            if self.target != nil, let queue = self.queue {
                // Acknowledge only our own PTY preamble, before tmux owns stdin.
                self.channel?.eventLoop.execute { queue.value.enqueueRaw(Data([13])) }
            }
        }
    }

    func bind(_ channel: Channel, queue: NIOLoopBound<BridgeIOSSHInputQueue>) {
        guard !exited else { channel.close(promise: nil); return }
        self.channel = channel
        self.queue = queue
    }

    nonisolated static func makeQueue(_ channel: Channel) -> NIOLoopBound<BridgeIOSSHInputQueue> {
        let queue = BridgeIOSSHInputQueue(
            active: { channel.isActive },
            write: { data, done in
                var buffer = channel.allocator.buffer(capacity: data.count)
                buffer.writeBytes(data)
                channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(buffer)))
                    .whenComplete { result in
                        switch result {
                        case .success: done(true)
                        case .failure: done(false)
                        }
                    }
            },
            schedule: { action in
                let bound = NIOLoopBound(action, eventLoop: channel.eventLoop)
                let scheduled = channel.eventLoop.scheduleTask(in: .milliseconds(180)) { bound.value() }
                scheduled.futureResult.whenFailure { _ in bound.value() }
            })
        return NIOLoopBound(queue, eventLoop: channel.eventLoop)
    }

    func resize(cols: Int, rows: Int) {
        guard let channel, channel.isActive, cols > 0, rows > 0 else { return }
        channel.triggerUserOutboundEvent(SSHChannelRequestEvent.WindowChangeRequest(
            terminalCharacterWidth: cols, terminalRowHeight: rows,
            terminalPixelWidth: 0, terminalPixelHeight: 0), promise: nil)
    }

    func send(_ data: Data, completion: ((BridgeIOSSHInputResult) -> Void)? = nil) {
        guard !inputPaused, let channel, let queue else { completion?(.notSent); return }
        channel.eventLoop.execute {
            if let completion { queue.value.enqueueComposer(data, completion: completion) }
            else { queue.value.enqueueRaw(data) }
        }
    }

    func pauseAndDrain() async {
        inputPaused = true
        guard let channel, let queue else { return }
        await withCheckedContinuation { continuation in
            channel.eventLoop.execute { queue.value.whenDrained { continuation.resume() } }
        }
    }

    func close() {
        guard !exited else { return }
        exited = true
        inputPaused = true
        channel?.close(promise: nil)
        channel = nil
        queue = nil
        terminal.updateUiClosed()
        onExit?()
    }
}

final class BridgeIOSSHShellChannelHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    private weak var pty: BridgeIOSSHPTY?
    private let command: String
    private let size: (cols: Int, rows: Int)
    private var canFallBackToShell: Bool

    init(pty: BridgeIOSSHPTY, command: String, size: (Int, Int), isShell: Bool) {
        self.pty = pty
        self.command = command
        self.size = size
        canFallBackToShell = isShell
    }

    func channelActive(context: ChannelHandlerContext) {
        let channel = context.channel
        let queue = BridgeIOSSHPTY.makeQueue(channel)
        DispatchQueue.main.async { [weak pty] in
            guard let pty else { channel.close(promise: nil); return }
            pty.bind(channel, queue: queue)
        }
        context.triggerUserOutboundEvent(SSHChannelRequestEvent.PseudoTerminalRequest(
            wantReply: false, term: "xterm-256color", terminalCharacterWidth: size.cols,
            terminalRowHeight: size.rows, terminalPixelWidth: 0,
            terminalPixelHeight: 0, terminalModes: SSHTerminalModes([:])), promise: nil)
        context.triggerUserOutboundEvent(SSHChannelRequestEvent.EnvironmentRequest(
            wantReply: false, name: "LANG", value: "en_US.UTF-8"), promise: nil)
        context.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: command, wantReply: true))
            .whenFailure { _ in channel.close(promise: nil) }
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let payload = unwrapInboundIn(data)
        guard case .byteBuffer(var buffer) = payload.data,
              let bytes = buffer.readBytes(length: buffer.readableBytes), !bytes.isEmpty else { return }
        DispatchQueue.main.async { [weak pty] in
            guard let pty, !pty.exited else { return }
            pty.terminal.feed(byteArray: bytes[...])
        }
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case is ChannelSuccessEvent:
            canFallBackToShell = false
            DispatchQueue.main.async { [weak pty] in
                guard let pty, !pty.exited else { return }
                let terminal = pty.terminal.getTerminal()
                pty.resize(cols: terminal.cols, rows: terminal.rows)
                pty.onReady?()
            }
        case is ChannelFailureEvent where canFallBackToShell:
            // Restricted servers may allow interactive shells only.
            canFallBackToShell = false
            context.triggerUserOutboundEvent(SSHChannelRequestEvent.ShellRequest(wantReply: true), promise: nil)
        case is ChannelFailureEvent:
            context.close(promise: nil)
        case let status as SSHChannelRequestEvent.ExitStatus:
            DispatchQueue.main.async { [weak pty] in
                pty?.terminal.feed(text: "\n[SSH] Session exited with status \(status.exitStatus)\n")
            }
        case let signal as SSHChannelRequestEvent.ExitSignal:
            DispatchQueue.main.async { [weak pty] in
                pty?.terminal.feed(text: "\n[SSH] Session closed: \(signal.signalName)\n")
            }
        default: context.fireUserInboundEventTriggered(event)
        }
    }

    func channelInactive(context: ChannelHandlerContext) {
        DispatchQueue.main.async { [weak pty] in pty?.close() }
    }
}
