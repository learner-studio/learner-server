import Foundation
import Testing
@testable import LearnerDesktop
import TestSupport

@Suite("Status log", .tags(.light, .status), .timeLimit(.minutes(1)), .quietLog, .serialized) struct StatusTests {
    @Test func everyChangeIsLoggedAndNothingElse() {
        let healthy = (capture: CaptureState.recording, problems: [Problem]())
        let down = (capture: CaptureState.stopped("port 3030 closed"), problems: [Problem(source: "Export", text: "chatgpt: rate limited")])
        var lines = capturingLog { StatusProbe.logChanges(from: healthy, to: down) }
        #expect(lines.contains { $0.contains("[Status] screenpipe: recording -> stopped (port 3030 closed)") })
        #expect(lines.contains { $0.contains("WARN") && $0.contains("problem: Export: chatgpt: rate limited") })
        lines = capturingLog { StatusProbe.logChanges(from: down, to: down) }
        #expect(lines.isEmpty)
        lines = capturingLog { StatusProbe.logChanges(from: down, to: healthy) }
        #expect(lines.contains { $0.contains("cleared: Export") })
    }
}
