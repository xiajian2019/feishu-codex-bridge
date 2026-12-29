import Foundation
import NIOCore
import NIOSSH

/// Short-lived, non-interactive exec channel on the existing authenticated transport.
/// Never feed command results into the live terminal or include stderr in logs.
final class BridgeIOSSHExec: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData

    private let command: String
    private let limit: Int
    private let result: EventLoopPromise<Data>
    private var timeout: Scheduled<Void>?
    private weak var child: Channel?
    private var bytes = Data()
    private var status: Int?
    private var finished = false

    private init(_ command: String, limit: Int, result: EventLoopPromise<Data>) {
        self.command = command
        self.limit = limit
        self.result = result
    }

    static func run(_ command: String, limit: Int, on transport: Channel, ssh: NIOLoopBound<NIOSSHHandler>) async throws -> Data {
        let loop = transport.eventLoop
        let promise = loop.makePromise(of: Data.self)
        loop.execute {
            let handler = BridgeIOSSHExec(command, limit: limit, result: promise)
            let bound = NIOLoopBound(handler, eventLoop: loop)
            guard transport.isActive else { return handler.finish(.failure(BridgeIOSSHTmuxError.disconnected)) }
            handler.timeout = loop.scheduleTask(in: .seconds(8)) {
                bound.value.finish(.failure(BridgeIOSSHTmuxError.timeout))
            }
            let opened = loop.makePromise(of: Channel.self)
            ssh.value.createChannel(opened, channelType: .session) { child, type in
                let handler = bound.value
                guard type == .session, !handler.finished else {
                    return loop.makeFailedFuture(BridgeIOSSHTmuxError.failed)
                }
                handler.child = child
                return child.pipeline.addHandler(handler)
            }
            opened.futureResult.whenFailure { _ in bound.value.finish(.failure(BridgeIOSSHTmuxError.failed)) }
        }
        return try await promise.futureResult.get()
    }

    func channelActive(context: ChannelHandlerContext) {
        guard !finished else { context.close(promise: nil); return }
        let channel = context.channel
        let bound = NIOLoopBound(self, eventLoop: channel.eventLoop)
        channel.setOption(ChannelOptions.allowRemoteHalfClosure, value: true).flatMap {
            channel.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: bound.value.command, wantReply: true))
        }.whenFailure { _ in bound.value.finish(.failure(BridgeIOSSHTmuxError.failed)) }
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let payload = unwrapInboundIn(data)
        guard !finished, payload.type == .channel, case .byteBuffer(let buffer) = payload.data else { return }
        guard buffer.readableBytes <= limit - bytes.count else {
            finish(.failure(BridgeIOSSHTmuxError.tooLarge))
            return
        }
        bytes.append(contentsOf: buffer.readableBytesView)
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let exit = event as? SSHChannelRequestEvent.ExitStatus {
            status = exit.exitStatus
        } else if event is ChannelFailureEvent || event is SSHChannelRequestEvent.ExitSignal {
            finish(.failure(BridgeIOSSHTmuxError.failed))
        } else {
            context.fireUserInboundEventTriggered(event)
        }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        finish(.failure(BridgeIOSSHTmuxError.failed))
    }

    func channelInactive(context: ChannelHandlerContext) {
        // Wait for the last stdout bytes even when exit-status arrived first.
        switch status {
        case 0: finish(.success(bytes))
        case 42: finish(.failure(BridgeIOSSHTmuxError.changed))
        case 127: finish(.failure(BridgeIOSSHTmuxError.unavailable))
        default: finish(.failure(BridgeIOSSHTmuxError.failed))
        }
    }

    private func finish(_ value: Result<Data, Error>) {
        guard !finished else { return }
        finished = true
        timeout?.cancel()
        timeout = nil
        result.completeWith(value)
        if let child, child.isActive { child.close(promise: nil) }
    }
}
