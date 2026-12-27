import Foundation
import Testing
@testable import LearnerDesktop
import TestSupport

/// The real binary as the app runs it: `helper`, over two pipes.
private final class RunningHelper {
    let process = Process()
    private let input = Pipe(), output = Pipe()
    private let lines = LockedLines()

    init(data: String) throws {
        process.executableURL = URL(fileURLWithPath: appBinary)
        process.arguments = ["helper"]
        process.environment = appEnv(["LEARNER_DATA_DIR": data, "LEARNER_APP_SUPPORT": data + "/support"])
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let lines = self.lines
        let splitter = Locked(LineSplitter(limit: 1 << 20))
        output.fileHandleForReading.readabilityHandler = { h in
            let data = h.availableData
            for l in splitter.withLock({ $0.add(data) }) { lines.append(String(decoding: l, as: UTF8.self)) }
        }
        try process.run()
    }

    func send(_ line: String) { try? input.fileHandleForWriting.write(contentsOf: Data((line + "\n").utf8)) }
    func hangUp() { try? input.fileHandleForWriting.close() }
    var raw: [String] { lines.all }
    func events(_ name: String) -> [[String: Any]] {
        lines.all.compactMap { HelperJSON.object(Data($0.utf8)) }.filter { $0["event"] as? String == name }
    }
    func exits(within t: TimeInterval) -> Int32? { waitFor(t) { !process.isRunning } ? process.terminationStatus : nil }

    deinit {
        output.fileHandleForReading.readabilityHandler = nil
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
}

@Suite("Helper, medium: the real binary over its pipes", .tags(.medium, .helpers), .timeLimit(.minutes(2)), .quietLog)
struct HelperProcessTests {
    private func seed(_ dir: TempDir, turns: Int) {
        let logger = HabitEventLogger(path: dir.file("behavior_experiments.sqlite"))
        for i in 0..<turns {
            logger.logTurn(occurredAt: Date(timeIntervalSince1970: 1_767_000_000 + Double(i)), sessionId: "s-\(i)", callApp: nil, treatmentArm: "baseline",
                           turnDurationSec: 12, wordsSpoken: 30, warningFiredAt: nil, shockFiredAt: nil, latencyToYieldSec: nil,
                           breached30s: false, breached60s: false, wasRewarded: false)
        }
        logger.close()
    }

    /// Waits for `start`, hands trials over, refuses what is off, and quits when asked. With no
    /// features, so nothing here can raise a permission prompt.
    @Test func aWholeRun() throws {
        let dir = TempDir("helper")
        seed(dir, turns: 2)
        let helper = try RunningHelper(data: dir.path)
        #expect(waitFor(15) { !helper.events("ready").isEmpty })
        #expect(helper.events("ready").first?["protocol"] as? Int == 1)
        Thread.sleep(forTimeInterval: 2.5)
        #expect(helper.raw.count == 1, "spoke before start: \(helper.raw)")

        helper.send(#"{"cmd":"start","features":[]}"#)
        #expect(waitFor(10) { !helper.events("trials").isEmpty && !helper.events("state").isEmpty })
        let rows = helper.events("trials").first?["events"] as? [[String: Any]] ?? []
        #expect(rows.count == 2)
        helper.send(#"{"cmd":"test_fire","modality":"zap","intensity":10}"#)
        #expect(waitFor(5) { helper.events("error").contains { $0["cmd"] as? String == "test_fire" } })

        let ids = rows.compactMap { $0["eventId"] as? String }
        helper.send(String(decoding: try JSONSerialization.data(withJSONObject: ["cmd": "trials_result", "sent": ids, "parked": [String]()]), as: UTF8.self))
        // The next status collection counts none left.
        #expect(waitFor(15) { ((helper.events("state").last?["state"] as? [String: Any])?["trials"] as? [String: Any])?["unsent"] as? Int == 0 })
        #expect(helper.events("trials").count == 1)
        // Every line on stdout was the protocol's: the log went to its file.
        #expect(helper.raw.allSatisfy { HelperJSON.object(Data($0.utf8))?["event"] != nil })
        #expect(FileManager.default.fileExists(atPath: dir.file("logs/menubar.log")))

        helper.send(#"{"cmd":"quit"}"#)
        #expect(helper.exits(within: 12) == 0)
    }

    /// The app died: the pipe closes, and the helper leaves with its unanswered rows kept. A
    /// second helper on the same folder waits for it instead of running beside it.
    @Test func theEndOfStdinEndsItAndTheNextOneGetsTheRows() throws {
        let dir = TempDir("helper-eof")
        seed(dir, turns: 1)
        let first = try RunningHelper(data: dir.path)
        #expect(waitFor(15) { !first.events("ready").isEmpty })
        first.send(#"{"cmd":"start","features":[]}"#)
        #expect(waitFor(10) { !first.events("trials").isEmpty })
        let second = try RunningHelper(data: dir.path)
        Thread.sleep(forTimeInterval: 1.5)
        #expect(second.raw.isEmpty)
        first.hangUp()
        #expect(first.exits(within: 12) == 0)
        #expect(waitFor(15) { !second.events("ready").isEmpty })
        second.send(#"{"cmd":"start","features":[]}"#)
        #expect(waitFor(10) { !second.events("trials").isEmpty })
        kill(second.process.processIdentifier, SIGTERM)
        #expect(second.exits(within: 12) == 0)
    }
}
