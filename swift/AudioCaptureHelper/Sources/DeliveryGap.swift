/**
 * How much silence belongs into a gap of the delivered audio. Plain values only, so a test can
 * compile this file by itself and replay buffers with their times.
 */

import Foundation

// Delivery-gap silence fill: SCK (and sometimes the CoreAudio tap) stops delivering
// buffers when no system audio plays. Without zero-fill, mid-recording gaps collapse
// and desync desktop speech from the mic timeline. Cap fill length to bound pressure;
// gaps longer than the cap still shift subsequent desktop audio earlier by (gap − cap).
// Silence is enqueued into the same FIFO as real PCM (before the resuming buffer) so
// writer starvation cannot reorder fill relative to surrounding audio.
let audioGapFillMinThresholdSeconds: TimeInterval = 0.05
let audioGapFillIntervalMultiplier: Double = 2.0
let maxAudioGapFillSeconds: TimeInterval = 180.0  // 3 minutes
let longestFirstDeliverySeconds: TimeInterval = 0.2

/// Compute how many seconds of zero-fill to insert for a delivery gap.
/// Uses the previous buffer's duration as the expected cadence (not a flat 0.1s),
/// and subtracts that duration from the elapsed time to avoid +1-buffer over-fill.
/// Callers measure with `systemUptime`, or with ScreenCaptureKit time stamps, which are in the same
/// clock: setting the system clock must not look like a gap, and neither must sleep, during which
/// the microphone records nothing either.
func deliveryGapFillSeconds(
    secondsSinceLastBuffer: TimeInterval,
    lastBufferFrames: Int,
    sampleRate: Int
) -> TimeInterval {
    guard lastBufferFrames > 0, sampleRate > 0 else { return 0 }
    let lastBufferDuration = Double(lastBufferFrames) / Double(sampleRate)
    let missing = secondsSinceLastBuffer - lastBufferDuration
    let threshold = max(
        audioGapFillMinThresholdSeconds,
        lastBufferDuration * audioGapFillIntervalMultiplier
    )
    guard missing > threshold else { return 0 }
    return min(missing, maxAudioGapFillSeconds)
}

/// Places the buffers of one ScreenCaptureKit stream.
///
/// Two things look alike by the time of arrival. In a pause nothing plays, and that time needs
/// silence. When this process was held up, the system kept part of the audio and delivers it
/// afterwards, and that part needs none. So the time stamps of the buffers say how long a gap is.
struct DeliveryTimeline {
    private let sampleRate: Int
    private var lastStart: TimeInterval?
    private var lastFrames = 0
    /// The end of everything handed on, silence included, counted from the start of the first buffer.
    private var filledUpTo: TimeInterval = 0

    init(sampleRate: Int) {
        self.sampleRate = sampleRate
    }

    /// Seconds of silence that go before a buffer.
    ///
    /// `stamp` is its time stamp and `arrived` the time it reached this process, both in system
    /// uptime. A stamp that is missing, lies ahead of the arrival or goes back cannot be right;
    /// then the time of arrival counts.
    ///
    /// Whatever the stamps say, silence never brings the track past the arrival of the buffer it goes
    /// before. The track starts at the first stamp, because deliveries take 30 to 60 ms and the
    /// first is often the slowest: by arrival, that difference would be cut off the next silence.
    /// A first stamp that is older than a delivery can take does not count, only its arrival.
    mutating func silence(before frames: Int, stamp: TimeInterval?, arrived: TimeInterval) -> TimeInterval {
        let duration = Double(frames) / Double(sampleRate)
        let latestStart = arrived - duration
        var start = min(stamp ?? latestStart, latestStart)
        guard let lastStart else {
            self.lastStart = start
            lastFrames = frames
            let isTooOld = latestStart - start > longestFirstDeliverySeconds
            filledUpTo = (isTooOld ? latestStart : start) + duration
            return 0
        }
        if start < lastStart {
            start = latestStart
        }
        let gap = deliveryGapFillSeconds(
            secondsSinceLastBuffer: start - lastStart,
            lastBufferFrames: lastFrames,
            sampleRate: sampleRate
        )
        let silence = max(0, min(gap, latestStart - filledUpTo))
        self.lastStart = start
        lastFrames = frames
        filledUpTo += silence + duration
        return silence
    }
}
