import Foundation
import SQLite3

// MARK: - Local SQLite Habit Trial Logger
// @unchecked: every mutable field (db, closed, unwritten) is only touched on `queue`.
final class HabitEventLogger: @unchecked Sendable {
    static let shared = HabitEventLogger()

    /// Written into habit_events.metadata.source so live rows are distinguishable.
    static let liveSource = "solo_mic_live_v2"

    private let dbPath: String
    private let log = Log("Trials")
    private var db: OpaquePointer?
    private var closed = false
    /// Turns whose insert failed (disk full, locked, DB would not open): retried on the
    /// next turn instead of dropped. Lost only if the app quits before the DB recovers.
    private var unwritten: [Turn] = []
    private let queue = DispatchQueue(label: "com.benpollack.habit-logger", qos: .utility)

    private struct Turn {
        let eventId: String, sessionId: String, callApp: String?, callCategory: String, timestamp: String
        let habitType: String, treatmentArm: String, turnDurationSec: Double, wordsSpoken: Int
        let warningFiredAt: Double?, shockFiredAt: Double?, latencyToYieldSec: Double?
        let breached30s: Bool, breached60s: Bool, wasRewarded: Bool, metaJson: String
    }

    /// Trials are not being saved.
    var problem: String? {
        queue.sync {
            if closed { return nil }
            if db == nil { return "the trial database will not open" }
            return unwritten.isEmpty ? nil : "\(unwritten.count) trial(s) not yet saved"
        }
    }

    /// LEARNER_OUTBOX_DB points a test at a scratch database; tests in process pass `path`.
    init(path: String? = nil) {
        let dir = Paths.data
        self.dbPath = path ?? ProcessInfo.processInfo.environment["LEARNER_OUTBOX_DB"] ?? dir + "/behavior_experiments.sqlite"
        let parent = (dbPath as NSString).deletingLastPathComponent
        do { try FileManager.default.createDirectory(atPath: parent, withIntermediateDirectories: true) }
        catch { log.error("cannot create \(parent): \(error.localizedDescription)") }
        openAndInitDb()
    }

    private func openAndInitDb() {
        queue.async { _ = self.openLocked() }
    }

    /// On `queue`. Retried on each turn while it fails.
    private func openLocked() -> Bool {
        if db != nil { return true }
        guard !closed else { return false }
        var handle: OpaquePointer?
        if sqlite3_open(dbPath, &handle) != SQLITE_OK {
            sqlite3_close(handle)
            log.error("cannot open the trial database at \(dbPath); will retry on the next turn")
            return false
        }
        db = handle
        do {
            sqlite3_busy_timeout(self.db, 5000)
            let createSql = """
            CREATE TABLE IF NOT EXISTS habit_events (
                event_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                call_app TEXT,
                call_category TEXT DEFAULT 'work',
                timestamp TEXT NOT NULL,
                habit_type TEXT NOT NULL,
                treatment_arm TEXT NOT NULL,
                turn_duration_sec REAL NOT NULL,
                words_spoken INTEGER DEFAULT 0,
                warning_fired_at REAL,
                shock_fired_at REAL,
                latency_to_yield_sec REAL,
                breached_30s INTEGER DEFAULT 0,
                breached_60s INTEGER DEFAULT 0,
                was_rewarded INTEGER DEFAULT 0,
                metadata TEXT,
                synced_to_server INTEGER DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_habits_unsynced ON habit_events(synced_to_server);
            """
            if sqlite3_exec(self.db, createSql, nil, nil, nil) != SQLITE_OK {
                log.error("cannot create the habit_events table: \(String(cString: sqlite3_errmsg(db))); will retry on the next turn")
                sqlite3_close(db)
                db = nil
                return false
            }
        }
        return true
    }

    func logTurn(
        occurredAt: Date? = nil,
        habitType: String = "monologue_streak",
        sessionId: String,
        callApp: String?,
        callCategory: String = "work",
        treatmentArm: String,
        turnDurationSec: Double,
        wordsSpoken: Int,
        warningFiredAt: Double?,
        shockFiredAt: Double?,
        latencyToYieldSec: Double?,
        breached30s: Bool,
        breached60s: Bool,
        wasRewarded: Bool,
        metadata: [String: Any] = [:]
    ) {
        // Serialised here: the dictionary is not Sendable, its JSON is.
        let metaJson = HabitEventLogger.metadataJSON(metadata, log: log)
        queue.async {
            guard !self.closed else {
                self.log.warn("dropped a turn logged after shutdown (database closed)")
                return
            }
            // When the app drains a backlog of transcriptions, many turns finish within the
            // same wall-clock second. Stamp the row with when the turn was actually spoken
            // (audio clock where available), not when it happened to be written.
            let turn = Turn(
                eventId: UUID().uuidString.lowercased(), sessionId: sessionId, callApp: callApp, callCategory: callCategory,
                timestamp: ISO8601DateFormatter().string(from: occurredAt ?? Date()), habitType: habitType,
                treatmentArm: treatmentArm, turnDurationSec: turnDurationSec, wordsSpoken: wordsSpoken,
                warningFiredAt: warningFiredAt, shockFiredAt: shockFiredAt, latencyToYieldSec: latencyToYieldSec,
                breached30s: breached30s, breached60s: breached60s, wasRewarded: wasRewarded,
                metaJson: metaJson)
            self.unwritten.append(turn)
            guard self.openLocked() else { return }
            // Oldest first; stop at the first failure and keep the rest for the next turn.
            while let next = self.unwritten.first, self.insert(next) { self.unwritten.removeFirst() }
        }
    }

    static func metadataJSON(_ metadata: [String: Any], log: Log) -> String {
        guard JSONSerialization.isValidJSONObject(metadata),
              let data = try? JSONSerialization.data(withJSONObject: metadata),
              let text = String(data: data, encoding: .utf8) else {
            log.warn("turn metadata is not JSON (\(metadata.keys.sorted().joined(separator: ", "))); saved as {}")
            return "{}"
        }
        return text
    }

    /// On `queue`, with the DB open.
    private func insert(_ t: Turn) -> Bool {
        let sql = """
        INSERT OR IGNORE INTO habit_events (
            event_id, session_id, call_app, call_category, timestamp,
            habit_type, treatment_arm, turn_duration_sec, words_spoken,
            warning_fired_at, shock_fired_at, latency_to_yield_sec,
            breached_30s, breached_60s, was_rewarded, metadata, synced_to_server
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0);
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            log.error("insert: prepare failed: \(String(cString: sqlite3_errmsg(db))); will retry")
            return false
        }
        defer { sqlite3_finalize(stmt) }
        let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        func text(_ i: Int32, _ v: String) { sqlite3_bind_text(stmt, i, (v as NSString).utf8String, -1, SQLITE_TRANSIENT) }
        func real(_ i: Int32, _ v: Double?) { if let v = v { sqlite3_bind_double(stmt, i, v) } else { sqlite3_bind_null(stmt, i) } }
        text(1, t.eventId)
        text(2, t.sessionId)
        text(3, t.callApp ?? "Solo Mic")
        text(4, t.callCategory)
        text(5, t.timestamp)
        text(6, t.habitType)
        text(7, t.treatmentArm)
        sqlite3_bind_double(stmt, 8, t.turnDurationSec)
        sqlite3_bind_int(stmt, 9, Int32(t.wordsSpoken))
        real(10, t.warningFiredAt)
        real(11, t.shockFiredAt)
        real(12, t.latencyToYieldSec)
        sqlite3_bind_int(stmt, 13, t.breached30s ? 1 : 0)
        sqlite3_bind_int(stmt, 14, t.breached60s ? 1 : 0)
        sqlite3_bind_int(stmt, 15, t.wasRewarded ? 1 : 0)
        text(16, t.metaJson)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            log.error("insert failed: \(String(cString: sqlite3_errmsg(db))); will retry")
            return false
        }
        log.info("logged \(t.habitType): arm=\(t.treatmentArm), dur=\(String(format: "%.1f", t.turnDurationSec))s, yieldLatency=\(t.latencyToYieldSec.map { String(format: "%.1f", $0) + "s" } ?? "none"), 30s=\(t.breached30s)")
        return true
    }

    /// Block until every queued insert has been written. Used by clean shutdown so the
    /// in-flight turn is on disk before the sync runs and the DB is closed.
    func waitUntilIdle() {
        queue.sync {}
    }

    /// Close the SQLite handle. Further logTurn calls become no-ops rather than crashes.
    func close() {
        queue.sync {
            if !self.unwritten.isEmpty, self.openLocked() {
                while let next = self.unwritten.first, self.insert(next) { self.unwritten.removeFirst() }
            }
            if !self.unwritten.isEmpty { self.log.error("\(self.unwritten.count) trial(s) could not be saved before quit") }
            self.closed = true
            if let db = self.db {
                sqlite3_close(db)
                self.db = nil
                self.log.info("trial database closed")
            }
        }
    }

    /// Unsent rows; 0 (logged) when the database cannot be read. `unsyncedCount()` tells the two apart.
    func getUnsyncedCount() -> Int { unsyncedCount() ?? 0 }

    func unsyncedCount() -> Int? {
        queue.sync { count("SELECT COUNT(*) FROM habit_events WHERE synced_to_server = 0;") }
    }

    /// Rows the server refused (synced_to_server = 2).
    func parkedCount() -> Int {
        queue.sync { count("SELECT COUNT(*) FROM habit_events WHERE synced_to_server = 2;") } ?? 0
    }

    /// On `queue`.
    private func count(_ sql: String) -> Int? {
        guard openLocked(), let db = db else { return nil }
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, sqlite3_step(stmt) == SQLITE_ROW else {
            log.noisy("cannot count rows: \(String(cString: sqlite3_errmsg(db)))")
            return nil
        }
        return Int(sqlite3_column_int64(stmt, 0))
    }

    /// Up to `limit` unsent rows as `recordHabitEvents` events (the server's
    /// DesktopHabitEvent), oldest first. synced_to_server: 0 unsent, 1 sent, 2 parked
    /// (the server rejected the row itself with 422; kept for inspection, never resent).
    /// nil when the database cannot be read (logged): not the same as an empty outbox.
    func unsentEvents(limit: Int) -> [[String: Any]]? {
        var events: [[String: Any]]? = []
        queue.sync {
            guard self.openLocked(), let db = self.db else {
                self.log.noisy("cannot read the outbox: the trial database is not open")
                events = nil
                return
            }
            let sql = """
            SELECT event_id, session_id, call_app, call_category, timestamp, habit_type, treatment_arm,
                   turn_duration_sec, words_spoken, warning_fired_at, shock_fired_at, latency_to_yield_sec,
                   breached_30s, breached_60s, was_rewarded, metadata
            FROM habit_events WHERE synced_to_server = 0 ORDER BY timestamp ASC LIMIT ?;
            """
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
                self.log.noisy("cannot read the outbox: \(String(cString: sqlite3_errmsg(db)))")
                events = nil
                return
            }
            sqlite3_bind_int(stmt, 1, Int32(limit))
            func text(_ i: Int32) -> String? {
                sqlite3_column_type(stmt, i) == SQLITE_NULL ? nil : String(cString: sqlite3_column_text(stmt, i))
            }
            // Contract `Seconds` is a non-negative number; anything else would get the whole batch a 422.
            func seconds(_ i: Int32) -> Any {
                guard sqlite3_column_type(stmt, i) != SQLITE_NULL else { return NSNull() }
                let v = sqlite3_column_double(stmt, i)
                return v.isFinite && v >= 0 ? v : NSNull()
            }
            while sqlite3_step(stmt) == SQLITE_ROW {
                var meta: [String: Any] = [:]
                if let raw = text(15) {
                    if let parsed = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] { meta = parsed }
                    else { self.log.noisy("event \(text(0) ?? "?"): metadata is not a JSON object; sent as {}") }
                }
                events?.append([
                    "eventId": text(0) ?? "",
                    "sessionId": text(1) ?? "",
                    "callApp": text(2) as Any? ?? NSNull(),
                    "callCategory": text(3) as Any? ?? NSNull(),
                    "timestamp": text(4) ?? "",
                    "habitType": text(5) ?? "",
                    "treatmentArm": text(6) as Any? ?? NSNull(),
                    "turnDurationSec": seconds(7),
                    "wordsSpoken": sqlite3_column_type(stmt, 8) == SQLITE_NULL ? NSNull() : Int(sqlite3_column_int(stmt, 8)) as Any,
                    "warningFiredAtSec": seconds(9),
                    "shockFiredAtSec": seconds(10),
                    "latencyToYieldSec": seconds(11),
                    "breached30s": sqlite3_column_int(stmt, 12) != 0,
                    "breached60s": sqlite3_column_int(stmt, 13) != 0,
                    "wasRewarded": sqlite3_column_int(stmt, 14) != 0,
                    "metadata": meta,
                ])
            }
            sqlite3_finalize(stmt)
        }
        return events
    }

    /// False when the rows could not be updated; the caller must not treat them as sent.
    @discardableResult
    func mark(_ eventIds: [String], as state: Int) -> Bool {
        guard !eventIds.isEmpty else { return true }
        return queue.sync {
            guard self.openLocked(), let db = self.db else {
                self.log.error("cannot mark \(eventIds.count) row(s): the trial database is not open")
                return false
            }
            let placeholders = Array(repeating: "?", count: eventIds.count).joined(separator: ",")
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(db, "UPDATE habit_events SET synced_to_server = \(state) WHERE event_id IN (\(placeholders));", -1, &stmt, nil) == SQLITE_OK else {
                self.log.error("cannot mark \(eventIds.count) row(s): \(String(cString: sqlite3_errmsg(db)))")
                return false
            }
            let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            for (i, id) in eventIds.enumerated() {
                sqlite3_bind_text(stmt, Int32(i + 1), (id as NSString).utf8String, -1, SQLITE_TRANSIENT)
            }
            let done = sqlite3_step(stmt) == SQLITE_DONE
            if !done { self.log.error("cannot mark \(eventIds.count) row(s): \(String(cString: sqlite3_errmsg(db)))") }
            sqlite3_finalize(stmt)
            return done
        }
    }

    func getTotalTrialCount() -> Int {
        queue.sync { count("SELECT COUNT(*) FROM habit_events WHERE habit_type = 'monologue_streak';") } ?? 0
    }
}
