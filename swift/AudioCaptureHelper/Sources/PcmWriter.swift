/**
 * Writes the audio of a capture to stdout, in order, on a queue of its own, so that a slow reader never
 * holds up an audio callback. No audio hardware, so a test can run this file by itself.
 */

import Foundation

final class PcmWriter {
    struct Appended {
        let queuedBytes: Int
        let droppedChunks: Int
        let droppedNow: Bool
    }

    struct Totals {
        let writtenBytes: Int
        let queuedBytes: Int
        let droppedChunks: Int
    }

    /// Protects everything below it, and wakes the writer.
    private let condition = NSCondition()
    private var queue: PcmQueue
    private var writtenBytes = 0
    private var isFinishing = false

    private let written = DispatchGroup()
    private let writerQueue = DispatchQueue(label: "audio.capture.writer.queue", qos: .userInitiated)

    private let bytesPerFrame: Int

    init(bytesPerFrame: Int) {
        self.bytesPerFrame = bytesPerFrame
        // The recorder leaves room for this much sound (`HELPER_SOUND_BYTES` in `swift_audio_capture.py`).
        // A piece of silence is a tenth of a second at 48 kHz.
        queue = PcmQueue(maxSoundBytes: 4 * 1024 * 1024, silencePieceBytes: 4800 * bytesPerFrame)
    }

    /// Call it once, before any audio.
    func start() {
        writerQueue.async(group: written) { self.writeUntilFinished() }
    }

    /// Any thread.
    func append(_ data: Data) -> Appended {
        condition.lock()
        defer { condition.unlock() }
        let dropped = queue.append(data)
        condition.signal()
        return Appended(queuedBytes: queue.queuedBytes, droppedChunks: queue.droppedChunks, droppedNow: dropped)
    }

    /// Any thread. However long it is, it takes no memory and no time here (`PcmQueue`).
    func appendSilence(frames: Int) {
        condition.lock()
        defer { condition.unlock() }
        queue.appendSilence(bytes: frames * bytesPerFrame)
        condition.signal()
    }

    /// Writes what is queued and ends. False when the reader did not take all of it in time.
    /// Half of the time is for everything. In the other half silence gives way, so that a long one does
    /// not cost the sound behind it.
    func finish(timeout: TimeInterval) -> Bool {
        condition.lock()
        isFinishing = true
        condition.signal()
        condition.unlock()
        if written.wait(timeout: .now() + timeout / 2) == .success { return true }
        condition.lock()
        queue.dropSilence()
        condition.unlock()
        return written.wait(timeout: .now() + timeout / 2) == .success
    }

    var totals: Totals {
        condition.lock()
        defer { condition.unlock() }
        return Totals(writtenBytes: writtenBytes, queuedBytes: queue.queuedBytes, droppedChunks: queue.droppedChunks)
    }

    private func writeUntilFinished() {
        while let chunk = nextChunk() {
            FileHandle.standardOutput.write(chunk)
            condition.lock()
            writtenBytes += chunk.count
            condition.unlock()
        }
    }

    /// Waits for the next chunk. Nil when the queue is empty and nothing more comes.
    private func nextChunk() -> Data? {
        condition.lock()
        defer { condition.unlock() }
        while queue.isEmpty && !isFinishing { condition.wait() }
        return queue.next()
    }
}
