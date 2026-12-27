import Foundation
import Testing
@testable import LearnerDesktop
import TestSupport

@Suite("Helper protocol", .tags(.light, .helpers), .quietLog, .timeLimit(.minutes(1))) struct HelperTests {
    private func parse(_ text: String) -> Result<HelperCommand, HelperRefusal> {
        Result { () throws(HelperRefusal) in try HelperCommand.parse(HelperJSON.object(Data(text.utf8)) ?? [:]) }
    }

    @Test func readsEveryCommand() {
        #expect(parse(#"{"cmd":"start","features":["coach","chats"]}"#) == .success(.start([.coach, .chats])))
        #expect(parse(#"{"cmd":"start","features":[]}"#) == .success(.start([])))
        #expect(parse(#"{"cmd":"set","key":"wristband","value":true}"#) == .success(.set(.toggle(.wristband, true))))
        #expect(parse(#"{"cmd":"set","key":"hardStopZap","value":35}"#) == .success(.set(.level(.hardStopZap, 35))))
        #expect(parse(#"{"cmd":"set","key":"assignmentMode","value":"baseline"}"#) == .success(.set(.assignment(.baseline))))
        #expect(parse(#"{"cmd":"test_fire","modality":"vibe","intensity":40}"#) == .success(.testFire(.vibe, 40)))
        #expect(parse(#"{"cmd":"sign_in","provider":"claude"}"#) == .success(.signIn("claude")))
        #expect(parse(#"{"cmd":"trials_result","sent":["a"],"parked":[]}"#) == .success(.trialsResult(sent: ["a"], parked: [])))
        for (name, command) in [("reset_streak", HelperCommand.resetStreak), ("dismiss_toast", .dismissToast), ("scan_wristband", .scanWristband),
                                ("enroll_voice", .enrollVoice), ("export_now", .exportNow), ("quit", .quit)] {
            #expect(parse("{\"cmd\":\"\(name)\"}") == .success(command))
        }
    }

    /// Nothing out of range, of the wrong type or misspelt reaches the wristband or a setting.
    @Test(arguments: [
        #"{"cmd":"set","key":"hardStopZap","value":true}"#, #"{"cmd":"set","key":"hardStopZap","value":101}"#,
        #"{"cmd":"set","key":"hardStopZap","value":20.5}"#, #"{"cmd":"set","key":"hardStopZap","value":"35"}"#,
        #"{"cmd":"set","key":"wristband","value":1}"#, #"{"cmd":"set","key":"wristband"}"#,
        #"{"cmd":"set","key":"preset","value":"max"}"#, #"{"cmd":"set","key":"nope","value":1}"#,
        #"{"cmd":"test_fire","modality":"zap","intensity":0}"#, #"{"cmd":"test_fire","modality":"zap","intensity":true}"#,
        #"{"cmd":"test_fire","modality":"punch","intensity":10}"#, #"{"cmd":"start","features":["coach","camera"]}"#,
        #"{"cmd":"start"}"#, #"{"cmd":"sign_in","provider":"other"}"#, #"{"cmd":"trials_result","sent":["a"]}"#,
        #"{"cmd":"format_disk"}"#, #"{}"#, "not json",
    ]) func refuses(_ line: String) {
        #expect(throws: HelperRefusal.self) { try parse(line).get() }
    }

    @MainActor
    @Test func aSettingShowsInTheStateAndTheTokenDoesNot() throws {
        let settings = CoachSettings(defaults: ScratchDefaults("helper"))
        settings.apply(.toggle(.wristband, true))
        settings.apply(.toggle(.warningBeep, true))
        settings.apply(.level(.warningVibe, 45))
        settings.apply(.assignment(.hapticVibe))
        settings.apply(.pavlokToken("scratch-token"))
        let state = HelperState(features: ["coach"], capture: .init(.stopped("port 3030 closed"), version: nil, phase: nil), settings: settings.helperSettings)
        let line = HelperJSON.line("state", ["state": state.json])
        #expect(!String(decoding: line, as: UTF8.self).contains("scratch-token"))
        let sent = try #require(HelperJSON.object(line)?["state"] as? [String: Any])
        let shown = try #require(sent["settings"] as? [String: Any])
        #expect(shown["wristband"] as? Bool == true && shown["warningBeep"] as? Bool == true && shown["pavlokTokenSet"] as? Bool == true)
        #expect(shown["warningVibe"] as? Int == 45 && shown["assignmentMode"] as? String == "haptic_vibe")
        #expect((sent["capture"] as? [String: Any])?["detail"] as? String == "port 3030 closed")
        #expect(sent["coach"] == nil)
        settings.apply(.preset("all_zero"))
        #expect(settings.helperSettings.preset == "all_zero" && settings.helperSettings.warningVibe == 0)
    }

    @Test func linesSurviveAnySplitAndAnOversizedOneIsDropped() {
        var s = LineSplitter(limit: 8)
        #expect(s.add(Data("ab".utf8)).isEmpty)
        #expect(s.add(Data("c\n\nde\nf".utf8)) == [Data("abc".utf8), Data("de".utf8)])
        #expect(s.add(Data("\n123456789".utf8)) == [Data("f".utf8)])
        #expect(s.add(Data("0123\nok\n".utf8)) == [Data("ok".utf8)])
    }

    /// Rows are offered once until answered, only answered ones are marked, and the rest
    /// (and rows the server refused) are treated as the protocol says.
    @Test func aBatchIsOutUntilTheAppAnswers() {
        let (logger, _) = scratchLogger()
        let batches = Locked<[[String]]>([])
        let relay = TrialRelay(logger: logger) { events in batches.withLock { $0.append(events.compactMap { $0["eventId"] as? String }) } }
        for i in 0..<3 {
            logger.logTurn(occurredAt: Date(timeIntervalSince1970: 1_767_000_000 + Double(i)), sessionId: "s-\(i)", callApp: nil, treatmentArm: "baseline",
                           turnDurationSec: 12, wordsSpoken: 30, warningFiredAt: nil, shockFiredAt: nil, latencyToYieldSec: nil,
                           breached30s: false, breached60s: false, wasRewarded: false)
        }
        relay.offer(); relay.offer(); relay.waitUntilIdle()
        #expect(batches.value.count == 1)
        let ids = batches.value[0]
        #expect(ids.count == 3)
        relay.settle(sent: [ids[0], "not-ours"], parked: [ids[1]])
        relay.offer(); relay.waitUntilIdle()
        #expect(batches.value.last == [ids[2]])
        #expect(logger.parkedCount() == 1 && logger.getUnsyncedCount() == 1)
    }
}
