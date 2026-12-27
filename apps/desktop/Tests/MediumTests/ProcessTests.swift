import Foundation
import Testing
@testable import LearnerDesktop
import TestSupport

// ChildProcess against real child processes: stalls, programs that ignore SIGTERM, process
// trees, orphans from a crashed launch.
@Suite("Child processes", .tags(.medium, .core), .timeLimit(.minutes(1)), .quietLog, .serialized) struct ProcessTests {

    private func alive(_ pid: pid_t) -> Bool { kill(pid, 0) == 0 }

    @Test func aStalledProgramIsStoppedWhileABusyOneRunsOn() {
        let dir = TempDir()
        defer { dir.cleanup() }
        // Prints every 0.2 s for 2 s: busy, so a 1 s stall timeout must not stop it.
        let busy = ChildProcess.run("/bin/sh", ["-c", "for i in 1 2 3 4 5 6 7 8 9 10; do echo $i; sleep 0.2; done"],
                                    timeout: 30, stallTimeout: 1)
        #expect(busy.status == 0 && busy.stopped == nil)
        // Prints once, then goes quiet: stopped as stuck after about a second.
        let started = Date()
        let stuck = ChildProcess.run("/bin/sh", ["-c", "echo start; sleep 60"], timeout: 30, stallTimeout: 1,
                                     logFile: dir.file("stall.log"), grace: 0.5)
        #expect(stuck.status == nil)
        #expect(stuck.stopped?.contains("no output") == true)
        #expect(Date().timeIntervalSince(started) < 10)
        let log = (try? String(contentsOfFile: dir.file("stall.log"), encoding: .utf8)) ?? ""
        #expect(log.contains("start") && log.contains("=== stopped: no output"))
    }

    // From light (a real child process is medium's): output, status and the log file.
    @Test func childProcessReturnsOutputAndStatus() {
        let r = ChildProcess.run("/bin/sh", ["-c", "echo hello; echo oops >&2; exit 3"], timeout: 5, stderr: true)
        #expect(r.status == 3)
        #expect(r.output.contains("hello") && r.output.contains("oops"))
        #expect(r.stopped == nil)
    }

    @Test func childProcessStreamsToALogFile() {
        let dir = TempDir()
        defer { dir.cleanup() }
        _ = ChildProcess.run("/bin/echo", ["line for the log"], timeout: 5, logFile: dir.file("x.log"))
        let text = (try? String(contentsOfFile: dir.file("x.log"), encoding: .utf8)) ?? ""
        #expect(text.contains("=== ") && text.contains("line for the log"))
    }

    @Test func aProgramThatIgnoresSIGTERMIsKilledWithItsChildren() throws {
        let dir = TempDir()
        defer { dir.cleanup() }
        // Like ai-vault after its browser died: traps SIGTERM, and has a child of its own.
        let script = dir.write("stubborn.sh", """
            #!/bin/bash
            trap '' TERM
            sleep 60 &
            echo $! > "\(dir.file("child.pid"))"
            echo started
            while true; do sleep 1; done
            """, executable: true)
        var childPid: pid_t = 0
        let started = Date()
        // Long enough for a loaded machine to start bash and write the pid file.
        let r = ChildProcess.run(script, [], timeout: 4, grace: 0.5)
        #expect(r.status == nil)
        #expect(Date().timeIntervalSince(started) < 8)
        if let text = try? String(contentsOfFile: dir.file("child.pid"), encoding: .utf8) {
            childPid = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
        }
        #expect(childPid > 0)
        #expect(eventually(3) { !alive(childPid) })
    }

    @Test func orphansFromACrashedLaunchAreKilled() {
        let marker = "learner-orphan-test-\(UUID().uuidString.prefix(8))"
        // A double fork leaves `sleep` parented to launchd, like a child of a crashed app.
        _ = ChildProcess.run("/bin/sh", ["-c", "(exec -a \(marker) sleep 60 &) ; true"], timeout: 5)
        let find = { ChildProcess.run("/usr/bin/pgrep", ["-f", marker], timeout: 5).output.split(separator: "\n").compactMap { pid_t($0) } }
        #expect(eventually(3) { !find().isEmpty })
        let killed = ChildProcess.killOrphans(matching: marker, log: Log("Test"))
        #expect(killed >= 1)
        #expect(eventually(3) { find().isEmpty })
    }

    @Test func orphanCleanupLeavesUnrelatedAndParentedProcessesAlone() {
        let marker = "learner-orphan-keep-\(UUID().uuidString.prefix(8))"
        // A live, parented process whose command line matches the marker: not an orphan.
        let parented = Process()
        parented.executableURL = URL(fileURLWithPath: "/bin/sh")
        parented.arguments = ["-c", "exec -a \(marker) sleep 30"]
        try? parented.run()
        defer { parented.terminate() }
        #expect(eventually(3) { !ChildProcess.run("/usr/bin/pgrep", ["-f", marker], timeout: 5).output.isEmpty })
        #expect(ChildProcess.killOrphans(matching: marker, log: Log("Test")) == 0)
        #expect(parented.isRunning)
    }
}
