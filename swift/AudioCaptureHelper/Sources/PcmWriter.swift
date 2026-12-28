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
    private var queue = PcmQueue(maxBytes: 4 * 1024 * 1024)
    private var writtenBytes = 0
    private var isFinishing = false

    private let written = DispatchGroup()
    private let writerQueue = DispatchQueue(label: "audio.capture.writer.queue", qos: .userInitiated)

    /// Call it once, before any audio.
    func start() {
        writerQueue.async(group: written) { self.writeUntilFinished() }
    }

    /// Any thread. Silence may go past the limit, and is dropped before audio is (`PcmQueue`).
    func append(_ data: Data, isSilence: Bool = false) -> Appended {
        condition.lock()
        defer { condition.unlock() }
        let dropped = queue.append(data, isSilence: isSilence)
        condition.signal()
        return Appended(queuedBytes: queue.queuedBytes, droppedChunks: queue.droppedChunks, droppedNow: dropped)
    }

    /// Writes what is queued and ends. False when the reader did not take all of it in time.
    func finish(timeout: TimeInterval) -> Bool {
        condition.lock()
        isFinishing = true
        condition.signal()
        condition.unlock()
        return written.wait(timeout: .now() + timeout) == .success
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
