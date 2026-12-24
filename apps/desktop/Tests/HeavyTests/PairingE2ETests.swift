import Foundation
import Testing
@testable import LearnerDesktop
import TestSupport

// Pairing end to end against a real learner-server: the pairing harness (scripts/pairing-server.ts)
// of the server commit config/learner-server.ref pins, with its TEST database and a throwaway
// device (gate-* or ci-*) that its teardown revokes. The harness is gone from main: the
// server has since moved to device authorization, which this app does not speak yet (ALL-231).
// The app's real code does everything: the pairing import (health check first), the
// endpoints, and a heartbeat carrying the pairing report, after which the server must call
// the pairing `ok`. The test key is held in memory only: never the real Keychain, never the
// app's defaults; the pairing file's local copy is deleted as soon as it is imported.
//
// Opt-in (LEARNER_HEAVY=1 LEARNER_PAIRING_E2E=1, and LEARNER_SERVER_DIR naming a checkout of the
// pinned commit; scripts/ci.sh's server phase sets all of it up). The remote variant also
// needs `127.0.0.1 learner-pairing.test` in /etc/hosts (the owner's to add).
@Suite("Pairing end to end (learner-server's pairing harness)", .tags(.heavy, .outbox), .quietLog, .serialized,
       .timeLimit(.minutes(3)),
       .enabled(if: Live.heavy && Live.env["LEARNER_PAIRING_E2E"] == "1" && Live.env["LEARNER_SERVER_DIR"] != nil,
                "opt-in: set LEARNER_HEAVY=1 LEARNER_PAIRING_E2E=1 and LEARNER_SERVER_DIR"))
struct PairingE2ETests {
    static let port = 3019
    static let remoteHost = "learner-pairing.test"

    /// The pairing harness, run from the pinned learner-server checkout at LEARNER_SERVER_DIR (on the
    /// runner, scripts/ci.sh's server phase installs Postgres, bun and the checkout, and exports
    /// TEST_DATABASE_URL/DATABASE_URL). SIGTERM runs its teardown, which revokes the device.
    final class Harness: @unchecked Sendable {
        static let localServer = Live.env["LEARNER_SERVER_DIR"]
        let dir = "/tmp/learner-pairing-e2e-\(UUID().uuidString.prefix(8))"
        let process = Process()
        private let out = Pipe()
        private let lock = NSLock()
        private var text = ""

        init(_ topologyArgs: [String]) throws {
            let server = try #require(Self.localServer, "LEARNER_SERVER_DIR is not set")
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            process.executableURL = URL(fileURLWithPath: Live.env["LEARNER_BUN"] ?? "/opt/homebrew/bin/bun")
            process.arguments = ["scripts/pairing-server.ts", "--port", "\(PairingE2ETests.port)", "--pairing-dir", dir] + topologyArgs
            process.currentDirectoryURL = URL(fileURLWithPath: server)
            // The server's throwaway secrets (scripts/ci.sh's server phase) go to the
            // harness alone: no test process carries them.
            var env = ProcessInfo.processInfo.environment
            if let path = Live.env["LEARNER_SERVER_SECRETS"], let text = try? String(contentsOfFile: path, encoding: .utf8) {
                for line in text.split(separator: "\n") {
                    let parts = line.split(separator: "=", maxSplits: 1).map(String.init)
                    if parts.count == 2 { env[parts[0]] = parts[1] }
                }
            }
            process.environment = env
            process.standardOutput = out
            process.standardError = out
            process.standardInput = FileHandle.nullDevice
            out.fileHandleForReading.readabilityHandler = { [weak self] h in
                let chunk = String(decoding: h.availableData, as: UTF8.self)
                self?.lock.withLock { self?.text += chunk }
            }
            try process.run()
        }

        /// The harness's `{"event":"pairing-server",...}` line, once it is ready.
        /// 200 s: the harness itself waits up to 180 s for its API to answer.
        func ready(within seconds: TimeInterval = 200) -> [String: Any]? {
            let deadline = Date().addingTimeInterval(seconds)
            while Date() < deadline, process.isRunning {
                let lines = lock.withLock { text }.split(separator: "\n")
                for line in lines where line.contains("\"pairing-server\"") {
                    if let o = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] { return o }
                }
                usleep(200_000)
            }
            return nil
        }

        var output: String { lock.withLock { text } }

        /// The pairing file, read into memory.
        func pairingFile(_ path: String) -> Data? { FileManager.default.contents(atPath: path) }

        /// SIGTERM to the harness itself (the child, no shell): its teardown revokes the device
        /// and checks nothing is left.
        func stop() {
            if process.isRunning { process.terminate() }
            let deadline = Date().addingTimeInterval(60)
            while process.isRunning && Date() < deadline { usleep(200_000) }
            var killed = false
            if process.isRunning {
                killed = true
                kill(process.processIdentifier, SIGKILL)
                // The harness starts its API detached: a killed harness leaves it on the
                // port, and the next test would find "something already answers".
                let held = ChildProcess.run("/usr/sbin/lsof", ["-ti", "tcp:\(PairingE2ETests.port)"], timeout: 10)
                for pid in held.output.split(separator: "\n").compactMap({ Int32($0) }) { kill(pid, SIGKILL) }
            }
            try? FileManager.default.removeItem(atPath: dir)
            // A teardown failure would leave a live key behind, so it fails the test.
            usleep(300_000)
            let said = output
            // It exits 130 after its signal-driven cleanup (pairing-server.ts); a failed revoke
            // prints revoke-failed.
            if killed || said.contains("revoke-failed") {
                Issue.record("the harness's teardown did not finish cleanly (killed: \(killed), exit \(process.isRunning ? -1 : process.terminationStatus)): \(said.suffix(600))")
            }
        }
    }

    /// Whether `host` resolves to loopback here (the remote variant's /etc/hosts entry).
    static func resolvesToLoopback(_ host: String) -> Bool {
        let r = ChildProcess.run("/usr/bin/dscacheutil", ["-q", "host", "-a", "name", host], timeout: 5)
        return r.output.contains("ip_address: 127.0.0.1")
    }

    /// One pairing, start to finish, against a harness started with `topologyArgs`.
    func pairs(_ topologyArgs: [String], expectRemote: Bool) throws {
        let harness = try Harness(topologyArgs)
        defer { harness.stop() }
        let ready = try #require(harness.ready(), "the harness did not start: \(harness.output.suffix(1500))")
        let pairingPath = try #require(ready["pairingFile"] as? String)
        let payload = try #require(harness.pairingFile(pairingPath), "could not read the pairing file")

        // The app's import, into scratch defaults; the key kept in memory, not the Keychain.
        let local = TempDir("pairing-e2e")
        let file = local.file("desktop-pairing.json")
        FileManager.default.createFile(atPath: file, contents: payload, attributes: [.posixPermissions: 0o600])
        defer { try? FileManager.default.removeItem(atPath: file) }
        let defaults = ScratchDefaults("pairing-e2e")
        let key = Locked<String?>(nil)
        let imported = try #require(Pairing.importPayload(path: file, defaults: defaults, transport: URLSessionTransport(),
                                                          store: { _, k in key.value = k; return .success(()) }))
        guard case .success(let p) = imported else { Issue.record("import refused: \(imported)"); return }
        #expect(!FileManager.default.fileExists(atPath: file), "the pairing file is deleted once imported")
        let pinned = try #require(Pairing.pinned(defaults))
        #expect(pinned.clientId == p.clientId && pinned.apiUrl == p.apiUrl)

        // The endpoints, for this device, from the pinned URL only.
        let rpc = LearnerRPC(baseURL: pinned.apiUrl, clientId: pinned.clientId, key: { _ in key.value })
        let link = PairingLink(path: local.file("endpoints.json"))
        let first = link.refresh(rpc: rpc)
        try #require(first.kind == .ok, "getPairingEndpoints: \(first.describe) \(first.message ?? "")")
        let e = try #require(link.held)
        #expect(e.topology == (expectRemote ? "remote" : "same-machine"))
        #expect(e.uploaderRequired == expectRemote)
        #expect(link.moved == nil, "advertised \(e.apiBase), pinned \(pinned.apiUrl)")

        // A heartbeat with the pairing report; the server then calls this device's pairing ok.
        let beat = TrayAppManager.heartbeat(AppStatus(capture: .recording), appVersion: "e2e", screenpipeVersion: nil, capturePhase: nil,
                                            lastSentAt: nil, lastExport: nil, outboxStatus: "e2e",
                                            pairing: link.report(apiUrlInUse: rpc.baseURL, services: [("screenpipe", "http://localhost:3030")]),
                                            clientId: pinned.clientId)
        let reply = rpc.call("recordAppHeartbeat", beat)
        try #require(reply.kind == .ok, "heartbeat: \(reply.describe) \(reply.message ?? "")")
        #expect((reply.body as? [String: Any])?["endpointsVersion"] as? String == e.endpointsVersion)
        link.refresh(rpc: rpc)
        #expect(link.held?.pairingState == "ok", "pairing state \(link.held?.pairingState ?? "?")")
        // Another device's endpoints are refused for this key.
        let other = rpc.call("getPairingEndpoints", ["clientId": "not-this-device"])
        #expect(other.status == 403)
    }

    /// The installed app itself, paired the one-paste way: the harness's payload as a pairing
    /// code, piped to the installed binary's `tool pair` (as CI and scripts pair), the app
    /// restarted onto it, and the server then sees the app's OWN heartbeat with its pairing
    /// report (pairing state ok). Runner only: on the owner's Mac this would re-pair the
    /// owner's real app with a throwaway server.
    @Test(.enabled(if: TestEnvironment.isRunner && Live.env["GITHUB_ACTIONS"] == "true", "GitHub runner only: it re-pairs the installed app"),
          .enabled(if: FileManager.default.isExecutableFile(atPath: PairingE2ETests.installedBinary), "no installed app"))
    func theInstalledAppPairsFromACodeAndTheServerSeesItsHeartbeat() throws {
        let harness = try Harness(["--topology", "same-machine"])
        defer { harness.stop() }
        let ready = try #require(harness.ready(), "the harness did not start: \(harness.output.suffix(1500))")
        let pairingPath = try #require(ready["pairingFile"] as? String)
        let data = try #require(harness.pairingFile(pairingPath))
        guard case .success(let p) = Pairing.parse(data) else { Issue.record("the harness's payload does not parse"); return }

        // The app's log from here on (by byte offset, before `tool pair` writes to it).
        let logStart = ((try? FileManager.default.attributesOfItem(atPath: AppLog.path))?[.size] as? NSNumber)?.intValue ?? 0
        // `tool pair`, the code on stdin, by the installed binary (its own defaults domain and Keychain item).
        let paired = ChildProcess.run(Self.installedBinary, ["tool", "pair"], timeout: 60, stderr: true, input: Data((Pairing.code(for: p) + "\n").utf8))
        try #require(paired.status == 0, "tool pair: \(paired.output)")
        #expect(paired.output.contains("paired with \(p.apiUrl) as \(p.clientId)"))
        // A Bool first: a failed #expect prints its operands, and this log is public.
        let keyPrinted = paired.output.contains(p.apiKey)
        #expect(!keyPrinted, "the key is never printed")

        // The app restarts onto the pairing; its launch heartbeat carries the pairing report.
        _ = ChildProcess.run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/com.benpollack.learner-desktop"], timeout: 15)
        let rpc = LearnerRPC(baseURL: p.apiUrl, clientId: p.clientId, key: { _ in p.apiKey })
        let link = PairingLink(path: TempDir("pairing-installed").file("endpoints.json"))
        var state = "?"
        let deadline = Date().addingTimeInterval(90)
        while Date() < deadline {
            if link.refresh(rpc: rpc).kind == .ok, let held = link.held {
                state = held.pairingState
                if state == "ok" { break }
            }
            sleep(3)
        }
        let whole = FileManager.default.contents(atPath: AppLog.path) ?? Data()
        let log = whole.count >= logStart ? String(decoding: whole.dropFirst(logStart), as: UTF8.self) : String(decoding: whole, as: UTF8.self)
        #expect(state == "ok", "the server never saw the installed app's heartbeat (pairing state \(state)); app log since the restart:\n\(log.suffix(2000))")
        let keyLogged = log.contains(p.apiKey)
        #expect(!keyLogged, "the key is never logged")
    }

    /// The Claude Code hook, wired by the app's own job with learner-server's real installer
    /// and a real device key, into a scratch ~/.claude (never the machine's own): the
    /// installer's check passes against the server, and a prompt sent through the installed
    /// hook command comes back carrying the live-feedback instructions. The installer
    /// is run from the server checkout.
    @Test
    func theHookJobWiresClaudeCodeAndAPromptReachesTheServer() throws {
        let server = try #require(Harness.localServer)
        let harness = try Harness(["--topology", "same-machine"])
        defer { harness.stop() }
        let ready = try #require(harness.ready(), "the harness did not start: \(harness.output.suffix(1500))")
        let pairingPath = try #require(ready["pairingFile"] as? String)
        let data = try #require(harness.pairingFile(pairingPath))
        guard case .success(let p) = Pairing.parse(data) else { Issue.record("the harness's payload does not parse"); return }

        // The key reaches the hook from a mode-600 file in the scratch folder (the Keychain's
        // stand-in here: LEARNER_HOOK_KEY_FILE outranks the configured Keychain lookup).
        let home = TempDir("claude-hook-e2e")
        let keyFile = home.write("device-key.env", "LEARNER_API_KEY=\(p.apiKey)\n", mode: 0o600)
        let scratch = ["LEARNER_HOOK_CONFIG": home.file(".claude/learning-hook.json"),
                       "LEARNER_HOOK_TRACE_DIR": home.file(".claude/learner-hook-traces"),
                       "LEARNER_HOOK_KEY_FILE": keyFile]
        var c = ClaudeHook.Config()
        c.jobName = "test-claude-hook-e2e-\(UUID().uuidString.prefix(8))"
        defer { try? FileManager.default.removeItem(atPath: Job.stateDir + "/\(c.jobName).json") }
        c.repo = server
        c.bun = Live.env["LEARNER_BUN"] ?? "/opt/homebrew/bin/bun"
        c.serverURL = { p.apiUrl }
        c.clientId = { p.clientId }
        c.paired = { true }
        c.environment = scratch
        c.updateCheckout = false
        let outcome = ClaudeHook(config: c).runOnce()
        guard case .ok(let summary, _) = outcome else { Issue.record("the hook job did not finish ok: \(outcome)"); return }
        #expect(summary.hasPrefix("wired into Claude Code"))

        // What it wrote: user-level settings with the hook on every event, and a config that
        // names the server and the Keychain lookup, not the key.
        let settings = try #require(try? JSONSerialization.jsonObject(with: Data(home.read(".claude/settings.json").utf8)) as? [String: Any])
        let hooks = try #require(settings["hooks"] as? [String: [[String: Any]]])
        for event in ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"] { #expect(hooks[event]?.isEmpty == false, "no \(event) hook") }
        let config = home.read(".claude/learning-hook.json")
        #expect(config.contains(p.apiUrl) && config.contains("find-generic-password"))
        let keyWritten = (config + home.read(".claude/settings.json")).contains(p.apiKey)
        #expect(!keyWritten, "the key is never written into Claude Code's files")

        // One prompt, through the command Claude Code would run.
        let command = try #require(((hooks["UserPromptSubmit"]?.first?["hooks"] as? [[String: Any]])?.first)?["command"] as? String)
        // A bare UUID: the hook validates session_id as one and stays silent (fails open) otherwise.
        let session = UUID().uuidString.lowercased()
        let prompt = try JSONSerialization.data(withJSONObject: ["hook_event_name": "UserPromptSubmit", "session_id": session,
                                                                 "prompt": "Explain why a B-tree index speeds up this lookup."])
        let turn = ChildProcess.run("/bin/sh", ["-c", command], timeout: 30,
                                    env: ChildProcess.toolEnvironment.merging(scratch) { _, new in new }, input: prompt)
        #expect(turn.status == 0)
        // Bools first: a failed #expect prints its operands, and this log is public.
        let taught = turn.output.contains("LEARNING LIVE FEEDBACK") && turn.output.contains(session)
        #expect(taught, "the hook did not return live feedback for the prompt")
        let keyPrinted = turn.output.contains(p.apiKey)
        #expect(!keyPrinted, "the key is never printed")
    }

    static let installedBinary = NSHomeDirectory() + "/Applications/Learner Desktop.app/Contents/MacOS/learner-desktop"

    @Test func pairsWithAServerOnTheSameMachine() throws {
        try pairs(["--topology", "same-machine"], expectRemote: false)
    }

    @Test(.enabled(if: PairingE2ETests.resolvesToLoopback(PairingE2ETests.remoteHost),
                   "needs `127.0.0.1 learner-pairing.test` in /etc/hosts (the owner's to add)"))
    func pairsWithAServerOnAnotherMachine() throws {
        try pairs(["--topology", "remote", "--public-host", "127.0.0.1", "--advertise-host", Self.remoteHost], expectRemote: true)
    }
}
