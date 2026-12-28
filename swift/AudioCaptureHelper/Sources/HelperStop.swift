/**
 * The end of the helper. A stop can be asked for on stdin, by the end of stdin and by a signal, also by
 * several of them at once. No audio hardware, so a test can run this file by itself.
 */

import Foundation

/// The app waits 5 seconds after "stop" before it sends SIGTERM (`swift_audio_capture.py`). The helper ends
/// before that by itself, also when the system or a reader that takes nothing holds the stop up.
let longestStopSeconds: TimeInterval = 4.0

/// The first request starts the only stop, and the process ends when that is over. Every later request waits
/// for the same end, so none of them can cut off audio that is still being written.
final class HelperStop {
    private let lock = NSLock()
    private var isRequested = false
    private var hasEnded = false
    private var sources: [DispatchSourceProtocol] = []
    private let stop: () async -> Void

    init(stop: @escaping () async -> Void) {
        self.stop = stop
    }

    /// Any thread.
    func request() {
        lock.lock()
        let isFirst = !isRequested
        isRequested = true
        lock.unlock()
        guard isFirst else { return }

        // A thread of its own: a stop that hangs can hold the threads of tasks and queues.
        Thread.detachNewThread {
            Thread.sleep(forTimeInterval: longestStopSeconds)
            self.end(1)
        }
        Task {
            await stop()
            end(0)
        }
    }

    private func end(_ code: Int32) {
        lock.lock()
        let isFirst = !hasEnded
        hasEnded = true
        lock.unlock()
        if isFirst { exit(code) }
    }

    /// SIGTERM and SIGINT ask for the stop.
    func listenToSignals() {
        for number in [SIGTERM, SIGINT] {
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { self.request() }
            source.resume()
            signal(number, SIG_IGN)
            sources.append(source)
        }
    }

    /// "stop" on stdin, or its end, asks for the stop. Without the end an orphan would run on.
    func listenToStdin() {
        let source = DispatchSource.makeReadSource(
            fileDescriptor: FileHandle.standardInput.fileDescriptor, queue: .global())
        source.setEventHandler {
            let data = FileHandle.standardInput.availableData
            if data.isEmpty || String(data: data, encoding: .utf8)?.lowercased().contains("stop") == true {
                source.cancel()
                self.request()
            }
        }
        source.resume()
        sources.append(source)
    }
}
