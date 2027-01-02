import CoreMedia
import Foundation

// swiftc ios/App/App/BridgeVoiceTranscript.swift tests/ios-voice-transcript.test.swift -o /tmp/ios-voice-transcript
@main
struct BridgeVoiceTranscriptTests {
    static func main() {
        func span(_ start: Int64, _ duration: Int64, scale: Int32 = 100) -> CMTimeRange {
            CMTimeRange(start: CMTime(value: start, timescale: scale), duration: CMTime(value: duration, timescale: scale))
        }

        var long = BridgeDictationTranscript()
        long.receive("检查一下", range: span(0, 120), isFinal: false)
        long.receive("检查", range: span(0, 115), isFinal: false)
        precondition(long.text == "检查", "the current hypothesis can get shorter")
        long.receive("检查输入，", range: span(0, 130), isFinal: true)
        long.receive("", range: span(120, 20), isFinal: false)
        long.receive("再侧", range: span(129, 80), isFinal: false)
        precondition(long.text == "检查输入，再侧", "an overlapping new phrase must not erase a final phrase")
        long.receive("再测试。", range: span(129, 110), isFinal: true)
        long.receive("再测试。", range: span(129, 110), isFinal: true)
        long.receive("", range: .invalid, isFinal: true)
        precondition(long.text == "检查输入，再测试。", "empty or replayed finals must not duplicate or erase text")

        var adjacent = BridgeDictationTranscript()
        adjacent.receive("先检查", range: span(1, 2, scale: 10), isFinal: false)
        adjacent.receive("再测试", range: span(300, 500, scale: 1000), isFinal: false)
        precondition(adjacent.text == "先检查再测试", "0.1 + 0.2 and 0.3 must be adjacent")
        adjacent.receive("   ", range: span(30, 50), isFinal: true)
        adjacent.receive("再测试", range: span(90, 30), isFinal: true)
        precondition(adjacent.text == "先检查再测试再测试", "repeated speech at different times is intentional")

        var implicitFinal = BridgeDictationTranscript()
        implicitFinal.receive("已经确认，", range: span(0, 100), isFinal: false)
        implicitFinal.receive("", range: span(100, 200), isFinal: false, finalizedThrough: span(0, 100).end)
        implicitFinal.receive("下一句", range: .invalid, isFinal: false)
        precondition(implicitFinal.text == "已经确认，下一句", "finalization may advance without repeating the preceding text")

        var mixed = BridgeDictationTranscript()
        mixed.receive("使用 Codex", range: span(0, 100), isFinal: true)
        mixed.receive("CLI", range: span(100, 80), isFinal: false)
        mixed.receive(" ", range: span(100, 80), isFinal: true)
        precondition(mixed.text == "使用 Codex CLI", "English words must keep their boundary")

        var legacy = BridgeLegacyTranscript()
        legacy.receive("先查", start: 0.2, end: 0.8, hasSpeechMetadata: false)
        legacy.receive("先检查", start: 0.2, end: 1.2, hasSpeechMetadata: false)
        legacy.receive("再测", start: 1.7, end: 2.2, hasSpeechMetadata: false)
        legacy.receive("再测试", start: 1.7, end: 2.6, hasSpeechMetadata: true)
        precondition(legacy.text == "先检查再测试", "legacy results can report only the new phrase")
        legacy.receive("先检查再测试。", start: 0.2, end: 2.6, hasSpeechMetadata: true)
        legacy.receive("", start: nil, end: nil, hasSpeechMetadata: false)
        precondition(legacy.text == "先检查再测试。", "a cumulative final or empty callback must preserve the whole draft")

        var repeated = BridgeLegacyTranscript()
        repeated.receive("好的", start: 0.1, end: 0.1 + 0.2, hasSpeechMetadata: false)
        repeated.receive("好的", start: 0.3, end: 0.6, hasSpeechMetadata: false)
        repeated.receive("好的收到", start: 0.3, end: 0.9, hasSpeechMetadata: false)
        precondition(repeated.text == "好的好的收到", "the same word spoken in a later range must not replace earlier words")

        var untimed = BridgeLegacyTranscript()
        untimed.receive("第一句", start: nil, end: nil, hasSpeechMetadata: false)
        untimed.receive(" ", start: nil, end: nil, hasSpeechMetadata: false)
        untimed.receive("第二句", start: nil, end: nil, hasSpeechMetadata: true)
        untimed.receive("第三", start: 0, end: 0, hasSpeechMetadata: false)
        untimed.receive("第三句", start: 0, end: 0, hasSpeechMetadata: false)
        precondition(untimed.text == "第一句第二句第三句", "untimed pause boundaries survive later corrections")

        var cumulative = BridgeLegacyTranscript()
        cumulative.receive("这是", start: nil, end: nil, hasSpeechMetadata: true)
        cumulative.receive("这是第一句", start: nil, end: nil, hasSpeechMetadata: false)
        cumulative.receive("\n", start: nil, end: nil, hasSpeechMetadata: false)
        cumulative.receive("这是第一句和第二句", start: nil, end: nil, hasSpeechMetadata: true)
        precondition(cumulative.text == "这是第一句和第二句", "a pause can also resume with cumulative text")
        print("Bridge voice transcript checks passed")
    }
}
