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

/// Compute how many seconds of zero-fill to insert for a delivery gap.
/// Uses the previous buffer's duration as the expected cadence (not a flat 0.1s),
/// and subtracts that duration from the elapsed time to avoid +1-buffer over-fill.
/// Callers measure with `systemUptime`: setting the system clock must not look like a gap, and
/// neither must sleep, during which the microphone records nothing either.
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

/// Times the buffers of one stream, for `silence(before:)`.
struct DeliveryTimeline {
    private let sampleRate: Int
    private var lastArrival: TimeInterval?
    private var lastFrames = 0

    init(sampleRate: Int) {
        self.sampleRate = sampleRate
    }

    /// Seconds of silence that go before a buffer that arrived at `arrived` (system uptime).
    mutating func silence(before frames: Int, arrived: TimeInterval) -> TimeInterval {
        defer {
            lastArrival = arrived
            lastFrames = frames
        }
        guard let lastArrival else { return 0 }
        return deliveryGapFillSeconds(
            secondsSinceLastBuffer: arrived - lastArrival,
            lastBufferFrames: lastFrames,
            sampleRate: sampleRate
        )
    }
}
