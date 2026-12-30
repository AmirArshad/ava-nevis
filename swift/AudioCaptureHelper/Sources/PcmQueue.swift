/**
 * Audio on its way to stdout, in order. Plain bytes only, so a test can compile this file by itself.
 * It has no lock: whoever owns it holds one.
 */

import Foundation

/// A reader that takes nothing must not fill the memory, so the sound that waits has a limit. Past it the
/// oldest sound goes, and silence of its length takes its place. Silence is kept as a length only. It costs
/// no memory, so it has no limit and pushes no sound out, and all that is queued keeps its place in time.
struct PcmQueue {
    private struct Chunk {
        /// Bytes of silence that come before the sound.
        var silenceBefore: Int
        var sound: Data
    }

    private let maxSoundBytes: Int
    private let silencePieceBytes: Int
    /// The chunks before `first` are taken. They hold no data any more.
    private var chunks: [Chunk] = []
    private var first = 0
    /// Behind the newest sound.
    private var silenceAtEnd = 0
    private var soundBytes = 0
    private var silenceBytes = 0
    /// Pieces of sound or silence that are missing in the output.
    private(set) var droppedChunks = 0

    /// Silence is handed out in pieces of at most `silencePieceBytes`, which must be whole frames.
    init(maxSoundBytes: Int, silencePieceBytes: Int) {
        self.maxSoundBytes = maxSoundBytes
        self.silencePieceBytes = silencePieceBytes
    }

    /// Everything that is still to be written, the silence too.
    var queuedBytes: Int { soundBytes + silenceBytes }

    var isEmpty: Bool { queuedBytes == 0 }

    /// Add sound at the end. Returns true when any was dropped.
    mutating func append(_ sound: Data) -> Bool {
        guard !sound.isEmpty else { return false }
        var dropped = false
        while soundBytes + sound.count > maxSoundBytes, first < chunks.count {
            silenceOldestSound()
            dropped = true
        }
        if sound.count > maxSoundBytes {
            droppedChunks += 1
            appendSilence(bytes: sound.count)
            return true
        }
        chunks.append(Chunk(silenceBefore: silenceAtEnd, sound: sound))
        silenceAtEnd = 0
        soundBytes += sound.count
        return dropped
    }

    /// Add silence at the end. It must be whole frames.
    mutating func appendSilence(bytes: Int) {
        silenceAtEnd += bytes
        silenceBytes += bytes
    }

    /// Take the oldest sound, or a piece of the silence before it.
    mutating func next() -> Data? {
        let hasSound = first < chunks.count
        let silence = hasSound ? chunks[first].silenceBefore : silenceAtEnd
        if silence > 0 {
            let piece = min(silence, silencePieceBytes)
            if hasSound {
                chunks[first].silenceBefore -= piece
            } else {
                silenceAtEnd -= piece
            }
            silenceBytes -= piece
            return Data(count: piece)
        }
        guard hasSound else { return nil }
        return takeFirst().sound
    }

    /// Give up the silence, so that only sound is left to be written.
    mutating func dropSilence() {
        droppedChunks += (silenceBytes + silencePieceBytes - 1) / silencePieceBytes
        for index in first..<chunks.count {
            chunks[index].silenceBefore = 0
        }
        silenceAtEnd = 0
        silenceBytes = 0
    }

    private mutating func silenceOldestSound() {
        let oldest = takeFirst()
        droppedChunks += 1
        silenceBytes += oldest.sound.count
        let silence = oldest.silenceBefore + oldest.sound.count
        if first < chunks.count {
            chunks[first].silenceBefore += silence
        } else {
            silenceAtEnd += silence
        }
    }

    /// There must be a chunk. Its silence stays counted.
    private mutating func takeFirst() -> Chunk {
        let chunk = chunks[first]
        chunks[first].sound = Data()
        first += 1
        soundBytes -= chunk.sound.count
        if first == chunks.count {
            chunks.removeAll(keepingCapacity: true)
            first = 0
        } else if first > 32 && first * 2 >= chunks.count {
            chunks.removeFirst(first)
            first = 0
        }
        return chunk
    }
}
