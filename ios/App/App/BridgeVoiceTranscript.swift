import CoreMedia
import Foundation

// Each native request publishes a complete snapshot. The Web composer only
// joins different requests, including an automatic restart while still held.
private func joiningSpeech(_ left: String, _ right: String) -> String {
    guard let last = left.last, let first = right.first else { return left + right }
    let space = last.isASCII && (last.isLetter || last.isNumber)
        && first.isASCII && (first.isLetter || first.isNumber)
    return left + (space ? " " : "") + right
}

/// DictationTranscriber revises a phrase before it finalizes that audio range.
/// A finalized phrase must survive both silence and overlapping next phrases.
struct BridgeDictationTranscript {
    private var completed = ""
    private var partial = ""
    private var partialRange: CMTimeRange?
    private var finalizedEnd: CMTime?

    var text: String { joiningSpeech(completed, partial) }

    mutating func receive(_ value: String, range: CMTimeRange, isFinal: Bool, finalizedThrough: CMTime = .invalid) {
        let timed = range.isValid && range.start.isNumeric && range.duration.isNumeric && range.duration > .zero
        if timed, let finalizedEnd, range.end <= finalizedEnd { return }
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            // A silent result can finalize preceding audio without repeating its text.
            if isFinal || (finalizedThrough.isNumeric && partialRange.map { $0.end <= finalizedThrough } == true) {
                commitPartial()
            }
            return
        }
        // Compare rational audio times directly. Adjacent phrases can arrive
        // without an intervening final when the recognizer changes its range.
        if timed, let partialRange, range.start >= partialRange.end { commitPartial() }
        partial = value
        if timed { partialRange = range }
        if isFinal { commitPartial() }
    }

    private mutating func commitPartial() {
        guard !partial.isEmpty else { return }
        completed = text
        finalizedEnd = partialRange?.end ?? finalizedEnd
        partial = ""
        partialRange = nil
    }
}

/// On-device SFSpeechRecognizer may restart the best transcription at a
/// pause within the same task. An ordinary revision still replaces its phrase.
struct BridgeLegacyTranscript {
    private var completed = ""
    private var partial = ""
    private var lastRange: ClosedRange<TimeInterval>?
    private var boundary = false

    var text: String { joiningSpeech(completed, partial) }

    mutating func receive(_ value: String, start: TimeInterval?, end: TimeInterval?, hasSpeechMetadata: Bool) {
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            boundary = !partial.isEmpty
            return
        }
        let timed: ClosedRange<TimeInterval>?
        if let start, let end, start.isFinite, start >= 0, end.isFinite, end > start {
            timed = start...end
        } else {
            timed = nil
        }
        if let timed, let lastRange {
            // timestamp + duration can exceed the next start by one rounding step.
            if timed.lowerBound > lastRange.lowerBound && timed.lowerBound >= lastRange.upperBound.nextDown {
                completed = text
            } else if timed.lowerBound < lastRange.lowerBound && !completed.isEmpty && value.hasPrefix(completed) {
                // The recognizer resumed cumulative reporting from the start of the request.
                completed = ""
            }
        } else if !completed.isEmpty && value.hasPrefix(completed) {
            completed = ""
        } else if boundary && !value.hasPrefix(partial) && !partial.hasPrefix(value) {
            // No reliable word times. Only split at a silence or speech metadata boundary.
            completed = text
        }
        partial = value
        lastRange = timed
        boundary = hasSpeechMetadata
    }
}
