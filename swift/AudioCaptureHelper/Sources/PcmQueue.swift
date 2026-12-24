/**
 * Audio on its way to stdout, in order. Plain bytes only, so a test can compile this file by itself.
 * It has no lock: whoever owns it holds one.
 */

import Foundation

/// Past the limit silence goes before audio, and only then the oldest audio. So audio that waits in
/// front of a long silence is never lost to it.
struct PcmQueue {
    private struct Chunk {
        let data: Data
        let isSilence: Bool
    }

    private let maxBytes: Int
    private var chunks: [Chunk] = []
    private var first = 0
    private(set) var queuedBytes = 0
    private(set) var droppedChunks = 0

    init(maxBytes: Int) {
        self.maxBytes = maxBytes
    }

    var isEmpty: Bool { first >= chunks.count }

    /// Add a chunk at the end. Silence may go past the limit. Returns true when any was dropped.
    mutating func append(_ data: Data, isSilence: Bool = false) -> Bool {
        var dropped = false
        if !isSilence {
            while queuedBytes + data.count > maxBytes, first < chunks.count {
                let next = chunks[first...].firstIndex(where: { $0.isSilence }) ?? first
                queuedBytes -= chunks.remove(at: next).data.count
                droppedChunks += 1
                dropped = true
            }
            compact()
            if queuedBytes + data.count > maxBytes {
                droppedChunks += 1
                return true
            }
        }
        chunks.append(Chunk(data: data, isSilence: isSilence))
        queuedBytes += data.count
        return dropped
    }

    /// Take the oldest chunk.
    mutating func next() -> Data? {
        guard first < chunks.count else { return nil }
        let chunk = chunks[first].data
        first += 1
        queuedBytes -= chunk.count
        compact()
        return chunk
    }

    private mutating func compact() {
        if first == chunks.count {
            chunks.removeAll(keepingCapacity: true)
            first = 0
        } else if first > 32 && first * 2 >= chunks.count {
            chunks.removeFirst(first)
            first = 0
        }
    }
}
