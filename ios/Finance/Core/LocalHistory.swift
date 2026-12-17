import Foundation
import Observation
import os

/// The app's own copy of the whole analysed history (GET /snapshot), so screens can show any
/// period, total anything and work offline without asking the Worker.
///
/// Kept as the Worker sent it, in Caches/History with its ETag: never backed up, and iOS may
/// clear it, as it can always be downloaded again. A refresh asks with If-None-Match, so an
/// unchanged history costs one empty answer; a changed one replaces the whole copy, as labels
/// of old transactions can change with them (a category, a merged payee, a matched transfer).
/// Decoded into memory: thousands of rows filter in no time. Forgotten on sign-out.
@Observable
final class LocalHistory {
    /// Nil until the copy on disk or the first download is read.
    private(set) var snapshot: Snapshot? {
        didSet {
            revision += 1
            notes = Self.notes(in: snapshot)
        }
    }
    /// The owner's notes by transaction id: a screen holding a row from an older copy reads
    /// the note now kept.
    private(set) var notes: [String: String] = [:]
    /// Changes whenever `snapshot` does, so lists made from it know when to make them again
    /// without comparing thousands of rows.
    private(set) var revision = 0
    /// Why the last refresh failed, while the kept copy stays in use.
    private(set) var refreshError: Error?

    @ObservationIgnored private let directory: URL
    /// The kept copy's ETag: it names the stored data, today's date and the Worker's code.
    @ObservationIgnored private(set) var etag: String?
    @ObservationIgnored private var readKept = false
    @ObservationIgnored private var running: Task<Void, Never>?
    /// Bumped by forget(), so a download that was under way when the session ended is dropped.
    @ObservationIgnored private var generation = 0

    private static func notes(in snapshot: Snapshot?) -> [String: String] {
        var notes: [String: String] = [:]
        for item in snapshot?.transactions ?? [] {
            if let note = item.transaction.note { notes[item.id] = note }
        }
        return notes
    }

    init(directory: URL = URL.cachesDirectory.appending(path: "History", directoryHint: .isDirectory)) {
        self.directory = directory
    }

    private var dataFile: URL { directory.appending(path: "snapshot.json") }
    private var etagFile: URL { directory.appending(path: "snapshot.etag") }

    /// Reads the copy kept on disk, once; a copy that no longer decodes is downloaded again.
    private func loadKept() async {
        guard !readKept else { return }
        readKept = true
        let current = generation
        guard let kept = await Self.read(dataFile: dataFile, etagFile: etagFile), current == generation else { return }
        // Downloaded meanwhile: that one is newer.
        guard snapshot == nil else { return }
        snapshot = kept.snapshot
        etag = kept.etag
    }

    /// Asks the Worker whether the history changed since the kept copy, and replaces it if so.
    /// One at a time, so the kept ETag always names the kept data; one asked for while another
    /// runs still asks after it, as the data may have changed since that one asked.
    func refresh(using api: APIClient) async {
        // Queued after the last one asked for: no loop, and none runs beside another. Its
        // session is the one that asked: one that ended while it waited downloads nothing.
        let previous = running
        let session = generation
        let task = Task {
            await previous?.value
            await download(using: api, session: session)
        }
        running = task
        await task.value
        if running == task { running = nil }
    }

    private func download(using api: APIClient, session current: Int) async {
        guard current == generation else { return }
        await loadKept()
        do {
            guard let download = try await api.snapshot(ifNoneMatch: etag) else {
                if refreshError != nil { refreshError = nil }
                return
            }
            let decoded = try await Self.decode(download.data)
            guard current == generation else { return }
            snapshot = decoded
            etag = download.etag
            refreshError = nil
            await Self.write(download.data, etag: download.etag, dataFile: dataFile, etagFile: etagFile)
            // Signed out while it was written: it belongs to the session that ended.
            if current != generation { await Self.remove(directory) }
        } catch is CancellationError {
        } catch {
            guard current == generation else { return }
            Self.log.error("history refresh failed: \(error.localizedDescription, privacy: .public)")
            refreshError = error
        }
    }

    /// Forgets the copy, in memory and on disk, as on sign-out.
    func forget() async {
        generation += 1
        snapshot = nil
        etag = nil
        refreshError = nil
        readKept = false
        await Self.remove(directory)
    }

    private nonisolated static let log = Logger(subsystem: "com.example.finance", category: "history")

    @concurrent
    private nonisolated static func decode(_ data: Data) async throws -> Snapshot {
        do {
            return try JSONDecoder().decode(Snapshot.self, from: data)
        } catch {
            throw APIError.decoding(error)
        }
    }

    @concurrent
    private nonisolated static func read(dataFile: URL, etagFile: URL) async -> (snapshot: Snapshot, etag: String?)? {
        guard let data = try? Data(contentsOf: dataFile) else { return nil }
        do {
            let snapshot = try JSONDecoder().decode(Snapshot.self, from: data)
            return (snapshot, try? String(contentsOf: etagFile, encoding: .utf8))
        } catch {
            // Kept by an older app: the next refresh downloads it whole, as there is no ETag to send.
            log.error("kept history unreadable: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// The ETag goes last and only after the data is written, so a kept ETag always names the kept data.
    @concurrent
    private nonisolated static func write(_ data: Data, etag: String?, dataFile: URL, etagFile: URL) async {
        do {
            try FileManager.default.createDirectory(at: dataFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? FileManager.default.removeItem(at: etagFile)
            try data.write(to: dataFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            if let etag {
                try Data(etag.utf8).write(to: etagFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
        } catch {
            log.error("history not kept: \(error.localizedDescription, privacy: .public)")
        }
    }

    @concurrent
    private nonisolated static func remove(_ directory: URL) async {
        do {
            try FileManager.default.removeItem(at: directory)
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
        } catch {
            log.error("history not removed: \(error.localizedDescription, privacy: .public)")
        }
    }
}
