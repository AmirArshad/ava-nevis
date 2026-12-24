/**
 * Audio on its way to stdout, in order. Plain bytes only, so a test can compile this file by itself.
 * It has no lock: whoever owns it holds one.
 */

import Foundation

struct PcmQueue {
    private let maxBytes: Int
    private var chunks: [Data] = []
    private var first = 0
    private(set) var queuedBytes = 0
    private(set) var droppedChunks = 0

    init(maxBytes: Int) {
        self.maxBytes = maxBytes
    }

    var isEmpty: Bool { first >= chunks.count }

    /// Add audio at the end. Past the limit the oldest chunks go. Returns true when any was dropped.
    mutating func append(_ data: Data, allowGrowthBeyondCap: Bool = false) -> Bool {
        var dropped = false
        if !allowGrowthBeyondCap {
            while queuedBytes + data.count > maxBytes, first < chunks.count {
                queuedBytes -= chunks[first].count
                first += 1
                droppedChunks += 1
                dropped = true
            }
            compact()
            if queuedBytes + data.count > maxBytes {
                droppedChunks += 1
                return true
            }
        }
        chunks.append(data)
        queuedBytes += data.count
        return dropped
    }

    /// Take the oldest chunk.
    mutating func next() -> Data? {
        guard first < chunks.count else { return nil }
        let chunk = chunks[first]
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
