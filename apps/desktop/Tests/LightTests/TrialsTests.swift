import Foundation
import Testing
@testable import LearnerDesktop
import TestSupport

@Suite("Trial database", .tags(.light, .trials), .quietLog, .timeLimit(.minutes(1))) struct TrialsTests {
    /// Ported from tests/test_pavlok_audit.py: intervention records persist without
    /// becoming speaking trials.
    @Test func interventionRecordsPersistWithoutCountingAsTrials() throws {
        let dir = TempDir("audit")
        let logger = HabitEventLogger(path: dir.file("behavior_experiments.sqlite"))
        for phase in ["requested", "transport_result"] {
            logger.logTurn(habitType: "pavlok_intervention", sessionId: "manual_test_fixture", callApp: "Manual device test",
                           callCategory: "device_test", treatmentArm: "manual_test", turnDurationSec: 0, wordsSpoken: 0,
                           warningFiredAt: nil, shockFiredAt: nil, latencyToYieldSec: nil, breached30s: false, breached60s: false,
                           wasRewarded: false, metadata: ["operation_id": "fixture", "phase": phase, "modality": "beep",
                                                          "intensity_percent": 40, "device_acknowledged": phase == "transport_result"])
        }
        logger.waitUntilIdle()
        #expect(logger.getTotalTrialCount() == 0)
        #expect(logger.getUnsyncedCount() == 2)
        logger.close()

        let reopened = HabitEventLogger(path: dir.file("behavior_experiments.sqlite"))
        let rows = try #require(reopened.unsentEvents(limit: 10))
        #expect(rows.count == 2)
        #expect(rows.allSatisfy { $0["habitType"] as? String == "pavlok_intervention" })
        let meta = rows.map { $0["metadata"] as? [String: Any] ?? [:] }
        #expect(meta.map { $0["operation_id"] as? String } == ["fixture", "fixture"])
        #expect(Set(meta.compactMap { $0["device_acknowledged"] as? Bool }) == [false, true])
        #expect(meta.allSatisfy { $0["intensity_percent"] as? Int == 40 })
        reopened.close()
        // After close, a late turn is dropped (logged), not a crash.
        reopened.logTurn(sessionId: "late", callApp: nil, treatmentArm: "x", turnDurationSec: 1, wordsSpoken: 0, warningFiredAt: nil,
                         shockFiredAt: nil, latencyToYieldSec: nil, breached30s: false, breached60s: false, wasRewarded: false)
        reopened.waitUntilIdle()
    }

    @Test func anUnreadableDatabaseIsAProblemNotAnEmptyOne() throws {
        let dir = TempDir("baddb")
        try FileManager.default.createDirectory(atPath: dir.file("trials.sqlite"), withIntermediateDirectories: true) // a directory: will not open
        let logger = HabitEventLogger(path: dir.file("trials.sqlite"))
        #expect(logger.unsentEvents(limit: 10) == nil)
        #expect(logger.unsyncedCount() == nil)
        #expect(logger.problem == "the trial database will not open")
    }
}
