import AppKit
import Darwin
import Foundation

// The helper the one Learner app runs on macOS: talk-time coaching, the wristband, Voice ID,
// screenpipe and the chat export, driven over stdin/stdout. The protocol is written down in
// README.md ("The helper protocol"); a change here changes it there.

// MARK: - Commands

enum HelperFeature: String, CaseIterable, Sendable { case coach, capture, chats }

struct HelperRefusal: Error, Equatable { let message: String }

/// One `set`.
enum HelperSetting: Equatable, Sendable {
    enum Switch: String, CaseIterable { case wristband, keepConnected, reward, onlyDuringCalls, voiceIndicator, warningBeep }
    enum Level: String, CaseIterable { case warningZap, warningVibe, hardStopZap, hardStopVibe }

    case toggle(Switch, Bool)
    case level(Level, Int)
    case preset(String)
    case assignment(AssignmentMode)
    case pavlokToken(String)
    case signInBrowser(String)

    static func parse(key: String, value: Any?) throws(HelperRefusal) -> HelperSetting {
        func text(_ allowed: [String]? = nil) throws(HelperRefusal) -> String {
            guard let s = value as? String, allowed?.contains(s) ?? true else {
                throw HelperRefusal(message: "\(key) takes " + (allowed.map { "one of " + $0.joined(separator: ", ") } ?? "a string"))
            }
            return s
        }
        if let s = Switch(rawValue: key) {
            guard let on = HelperJSON.bool(value) else { throw HelperRefusal(message: "\(key) takes true or false") }
            return .toggle(s, on)
        }
        if let l = Level(rawValue: key) {
            guard let v = HelperJSON.int(value), (0...100).contains(v) else { throw HelperRefusal(message: "\(key) takes a whole number from 0 to 100") }
            return .level(l, v)
        }
        switch key {
        case "preset": return .preset(try text(CuePreset.all.map(\.key)))
        case "assignmentMode": return .assignment(AssignmentMode(rawValue: try text(AssignmentMode.allCases.map(\.rawValue)))!)
        case "pavlokToken": return .pavlokToken(try text().trimmingCharacters(in: .whitespacesAndNewlines))
        case "signInBrowser": return .signInBrowser(try text(ChromiumBrowser.all.map(\.id)))
        default: throw HelperRefusal(message: "unknown setting \(key)")
        }
    }
}

enum HelperCommand: Equatable, Sendable {
    case start(Set<HelperFeature>)
    case set(HelperSetting)
    case resetStreak, dismissToast, scanWristband, enrollVoice, exportNow, quit
    case testFire(Modality, Int)
    case signIn(String)
    case trialsResult(sent: [String], parked: [String])

    static func parse(_ json: [String: Any]) throws(HelperRefusal) -> HelperCommand {
        guard let name = json["cmd"] as? String else { throw HelperRefusal(message: "no cmd") }
        switch name {
        case "start":
            let names = json["features"] as? [String] ?? []
            let features = names.compactMap(HelperFeature.init)
            guard features.count == names.count, json["features"] is [String] else {
                throw HelperRefusal(message: "features takes a list of " + HelperFeature.allCases.map(\.rawValue).joined(separator: ", "))
            }
            return .start(Set(features))
        case "set":
            guard let key = json["key"] as? String else { throw HelperRefusal(message: "set needs a key") }
            return .set(try HelperSetting.parse(key: key, value: json["value"]))
        case "reset_streak": return .resetStreak
        case "dismiss_toast": return .dismissToast
        case "scan_wristband": return .scanWristband
        case "enroll_voice": return .enrollVoice
        case "export_now": return .exportNow
        case "quit": return .quit
        case "test_fire":
            guard let m = (json["modality"] as? String).flatMap(Modality.init), let v = HelperJSON.int(json["intensity"]), (1...100).contains(v) else {
                throw HelperRefusal(message: "test_fire takes a modality (zap, vibe, beep) and an intensity from 1 to 100")
            }
            return .testFire(m, v)
        case "sign_in":
            guard let p = json["provider"] as? String, VaultSignIn.sites[p] != nil else {
                throw HelperRefusal(message: "sign_in takes a provider: " + VaultSignIn.sites.keys.sorted().joined(separator: ", "))
            }
            return .signIn(p)
        case "trials_result":
            guard let sent = json["sent"] as? [String], let parked = json["parked"] as? [String] else {
                throw HelperRefusal(message: "trials_result takes sent and parked, two lists of event ids")
            }
            return .trialsResult(sent: sent, parked: parked)
        default: throw HelperRefusal(message: "unknown command")
        }
    }
}

/// JSON booleans and numbers both arrive as NSNumber, and a shock level must never be read
/// from `true`.
enum HelperJSON {
    private static func isBool(_ n: NSNumber) -> Bool { CFGetTypeID(n) == CFBooleanGetTypeID() }
    static func bool(_ v: Any?) -> Bool? { (v as? NSNumber).flatMap { isBool($0) ? $0.boolValue : nil } }
    static func int(_ v: Any?) -> Int? { (v as? NSNumber).flatMap { isBool($0) ? nil : Int(exactly: $0.doubleValue) } }

    static func object(_ line: Data) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] }

    /// One protocol line, newline included. JSON escapes newlines inside strings.
    static func line(_ event: String, _ fields: [String: Any]) -> Data {
        var body = fields
        body["event"] = event
        guard JSONSerialization.isValidJSONObject(body),
              let data = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes]) else {
            return Data("{\"event\":\"error\",\"message\":\"\(event) could not be encoded\"}\n".utf8)
        }
        return data + Data("\n".utf8)
    }
}

// MARK: - State

/// The `state` event's body.
struct HelperState: Encodable, Equatable {
    struct Capture: Encodable, Equatable { var state = "unknown", detail: String?, version: String?, phase: String? }
    struct Coach: Encodable, Equatable { var level: String, talkSec: Int?, call: String?, arm: String, listening: Bool, problem: String? }
    struct Wristband: Encodable, Equatable { var status: String, connected: Bool }
    struct Voice: Encodable, Equatable { var status: String, enrolled: Bool }
    struct Chats: Encodable, Equatable { var summary: String, running: Bool, lastRun: String?, expiredLogins: [String] }
    struct Trials: Encodable, Equatable { var unsent = 0, parked = 0, total = 0 }
    struct Issue: Encodable, Equatable { var source: String, text: String, waiting: Bool }
    struct Settings: Encodable, Equatable {
        var wristband, keepConnected, reward, onlyDuringCalls, voiceIndicator, warningBeep: Bool
        var warningZap, warningVibe, hardStopZap, hardStopVibe: Int
        var preset: String?
        var assignmentMode: String, pavlokTokenSet: Bool, signInBrowser: String
    }

    var features: [String]
    /// Left out until it was checked, and without a feature that needs it.
    var screenpipe: String?
    var capture: Capture?
    var coach: Coach?
    var wristband: Wristband?
    var voiceId: Voice?
    var chats: Chats?
    var trials = Trials()
    var settings: Settings
    var problems: [Issue] = []

    var json: Any { (try? JSONEncoder().encode(self)).flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? [:] as [String: Any] }
}

extension HelperState.Capture {
    init(_ c: CaptureState, version: String?, phase: String?) {
        self.init(version: version, phase: phase)
        switch c {
        case .unknown: break
        case .recording: state = "recording"
        case .degraded(let why): state = "degraded"; detail = why
        case .stopped(let why): state = "stopped"; detail = why
        }
    }
}

@MainActor
extension CoachSettings {
    func apply(_ setting: HelperSetting) {
        switch setting {
        case .toggle(.wristband, let on): wearableEnabled = on
        case .toggle(.keepConnected, let on): keepConnected = on
        case .toggle(.reward, let on): rewardGoodBehavior = on
        case .toggle(.onlyDuringCalls, let on): alertOnlyDuringCalls = on
        case .toggle(.warningBeep, let on): setLevel(.beep, on ? 1 : 0, for: .warning)
        case .toggle(.voiceIndicator, let on): defaults.set(on, forKey: VoiceIDController.indicatorKey)
        case .level(.warningZap, let v): setLevel(.zap, v, for: .warning)
        case .level(.warningVibe, let v): setLevel(.vibe, v, for: .warning)
        case .level(.hardStopZap, let v): setLevel(.zap, v, for: .hardStop)
        case .level(.hardStopVibe, let v): setLevel(.vibe, v, for: .hardStop)
        case .preset(let key):
            if let preset = CuePreset.all.first(where: { $0.key == key }) { apply(preset) }
        case .assignment(let mode): assignmentMode = mode
        case .pavlokToken(let token): apiToken = token
        case .signInBrowser(let id): defaults.set(id, forKey: ChromiumBrowser.defaultsKey)
        }
    }

    var helperSettings: HelperState.Settings {
        let (warning, hardStop) = (levels(.warning), levels(.hardStop))
        return .init(wristband: wearableEnabled, keepConnected: keepConnected, reward: rewardGoodBehavior,
                     onlyDuringCalls: alertOnlyDuringCalls, voiceIndicator: defaults.bool(forKey: VoiceIDController.indicatorKey),
                     warningBeep: warning.beep, warningZap: warning.zap, warningVibe: warning.vibe,
                     hardStopZap: hardStop.zap, hardStopVibe: hardStop.vibe, preset: matchingPreset?.key,
                     assignmentMode: assignmentMode.rawValue, pavlokTokenSet: !apiToken.isEmpty,
                     signInBrowser: defaults.string(forKey: ChromiumBrowser.defaultsKey) ?? ChromiumBrowser.all[0].id)
    }
}

// MARK: - Trials

/// Hands unsent trial rows to the app one batch at a time and records the server's verdict.
final class TrialRelay: Sendable {
    static let maxBatch = 100
    let logger: HabitEventLogger
    private let send: @Sendable ([[String: Any]]) -> Void
    /// The ids the app has not answered for; empty: nothing is out.
    private let outstanding = Locked<Set<String>>([])
    private let queue = DispatchQueue(label: "learner.helper.trials", qos: .utility)
    private let log = Log("Trials")

    init(logger: HabitEventLogger, send: @escaping @Sendable ([[String: Any]]) -> Void) {
        self.logger = logger
        self.send = send
    }

    /// Off the main thread: the database may be busy.
    func offer() {
        queue.async { [self] in
            guard outstanding.value.isEmpty, let events = logger.unsentEvents(limit: Self.maxBatch), !events.isEmpty else { return }
            outstanding.value = Set(events.compactMap { $0["eventId"] as? String })
            send(events)
        }
    }

    /// Only rows of the batch that is out are marked. A row that could not be marked is
    /// offered again, and the server dedupes it.
    func settle(sent: [String], parked: [String]) {
        queue.async { [self] in
            let out = outstanding.value
            _ = logger.mark(sent.filter(out.contains), as: 1)
            let refused = parked.filter(out.contains)
            if !refused.isEmpty, logger.mark(refused, as: 2) { log.warn("\(refused.count) trial(s) refused by learner-server; kept here, not resent") }
            outstanding.value = []
        }
    }

    func waitUntilIdle() { queue.sync {} }
}

// MARK: - The channel

/// The protocol's two pipes. Taken over before anything can print: stdout then belongs to the
/// log, and stdin to nobody, so no child program can read a command.
final class HelperLink: Sendable {
    private let input: Int32
    private let output: FileHandle
    private let writer = DispatchQueue(label: "learner.helper.out", qos: .userInitiated)
    static let maxLine = 1 << 20

    init() {
        signal(SIGPIPE, SIG_IGN)
        input = dup(STDIN_FILENO)
        output = FileHandle(fileDescriptor: dup(STDOUT_FILENO))
        let null = open("/dev/null", O_RDONLY)
        dup2(null, STDIN_FILENO)
        close(null)
    }

    /// Never blocks the caller. An app that is gone shows as the end of stdin.
    func send(_ event: String, _ fields: [String: Any] = [:]) {
        let line = HelperJSON.line(event, fields)
        writer.async { [output] in try? output.write(contentsOf: line) }
    }

    /// Reads on its own thread; `line` and `end` run on the main thread, in order.
    func read(line: @escaping @MainActor @Sendable (Data) -> Void, end: @escaping @MainActor @Sendable () -> Void) {
        let input = self.input
        Thread.detachNewThread {
            var splitter = LineSplitter(limit: Self.maxLine)
            var chunk = [UInt8](repeating: 0, count: 65536)
            while true {
                let n = Darwin.read(input, &chunk, chunk.count)
                if n < 0, errno == EINTR { continue }
                guard n > 0 else { break }
                for l in splitter.add(Data(chunk[0..<n])) { DispatchQueue.main.async { MainActor.assumeIsolated { line(l) } } }
            }
            DispatchQueue.main.async { MainActor.assumeIsolated { end() } }
        }
    }

    func flush() { writer.sync {} }
}

/// Bytes to lines. A line over the limit is dropped whole.
struct LineSplitter {
    let limit: Int
    private var held = Data()
    private var dropping = false

    init(limit: Int) { self.limit = limit }

    mutating func add(_ bytes: Data) -> [Data] {
        var lines: [Data] = []
        var rest = bytes[...]
        while let nl = rest.firstIndex(of: 0x0A) {
            held.append(rest[rest.startIndex..<nl])
            if !dropping, held.count <= limit, !held.isEmpty { lines.append(held) }
            held = Data()
            dropping = false
            rest = rest[(nl + 1)...]
        }
        held.append(rest)
        if held.count > limit { held = Data(); dropping = true }
        return lines
    }
}

// MARK: - The helper

@MainActor
final class HelperApp: NSObject, NSApplicationDelegate {
    private let link: HelperLink
    private let trials: TrialRelay
    private let log = Log("Helper")
    private var features: Set<HelperFeature>?
    private var screenpipe: ScreenpipeAccess?
    private var capture: HelperState.Capture?
    private var counts = HelperState.Trials()
    private var problems: [Problem] = []
    private var last: HelperState?
    private var signals: [DispatchSourceSignal] = []
    private var status: Job?
    private var quitting = false

    init(link: HelperLink) {
        self.link = link
        trials = TrialRelay(logger: .shared) { [link] in link.send("trials", ["events": $0]) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.quit("signal \(sig)") } }
            source.resume()
            signals.append(source)
        }
        link.send("ready", ["protocol": 1, "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"])
        link.read(line: { [weak self] in self?.receive($0) }, end: { [weak self] in self?.quit("the app is gone") })
    }

    private func receive(_ line: Data) {
        guard let json = HelperJSON.object(line) else { return link.send("error", ["message": "not a JSON object"]) }
        do throws(HelperRefusal) {
            try run(try HelperCommand.parse(json))
            push()
        } catch {
            // The command's name only: a value may be a token.
            log.warn("refused \(json["cmd"] as? String ?? "a line"): \(error.message)")
            var fields: [String: Any] = ["message": error.message]
            fields["cmd"] = json["cmd"] as? String
            link.send("error", fields)
        }
    }

    private func need(_ feature: HelperFeature) throws(HelperRefusal) {
        guard features?.contains(feature) == true else { throw HelperRefusal(message: "\(feature.rawValue) is not switched on") }
    }

    private func run(_ command: HelperCommand) throws(HelperRefusal) {
        switch command {
        case .start(let wanted):
            guard features == nil else { throw HelperRefusal(message: "already started") }
            start(wanted)
        case .set(let setting):
            CoachSettings.shared.apply(setting)
            guard features?.contains(.coach) == true else { return }
            if case .toggle(.voiceIndicator, let on) = setting { VoiceIDController.shared.setIndicator(on) }
            SpeakingCoach.shared.evaluate()
        case .resetStreak: try need(.coach); SpeakingCoach.shared.resetStreak()
        case .dismissToast: try need(.coach); MonologueToastController.shared.hide()
        case .scanWristband:
            try need(.coach)
            CoachSettings.shared.keepConnected = true
            PavlokController.shared.startBleScan(force: true)
        case .testFire(let modality, let intensity):
            try need(.coach)
            PavlokController.shared.testFire(modality, intensity: intensity) { [link] fired in
                link.send("test_fired", ["delivered": fired.result.delivered, "detail": fired.result.detail])
            }
        case .enrollVoice: try need(.coach); VoiceIDController.shared.showEnrollment()
        case .exportNow: try need(.chats); VaultExport.shared.runNow()
        case .signIn(let provider): try need(.chats); VaultSignIn.start(provider)
        case .trialsResult(let sent, let parked): trials.settle(sent: sent, parked: parked)
        case .quit: quit("asked to")
        }
    }

    private func start(_ wanted: Set<HelperFeature>) {
        features = wanted
        log.info("features: \(wanted.map(\.rawValue).sorted().joined(separator: ", "))")
        if wanted.contains(.capture) {
            capture = .init()
            ScreenpipeSignIn.setSkipFlag()
        }
        if wanted.contains(.chats) {
            VaultExport.shared.onFinished = { [link] in link.send("chats", ["summary": VaultExport.shared.lastSummary]) }
        }
        let watchCapture = wanted.contains(.capture)
        let needsScreenpipe = watchCapture || wanted.contains(.coach)
        let logged = Locked((capture: CaptureState.unknown, problems: [Problem]()))
        status = Job("Status", period: 8, backoff: Backoff(base: 8, max: 60), quiet: true) { [weak self] _ in
            guard let self else { return .idle }
            let access = needsScreenpipe ? StatusProbe.access() : nil
            let seen = watchCapture ? StatusProbe.screenpipe() : nil
            let pid = watchCapture ? NSRunningApplication.runningApplications(withBundleIdentifier: "screenpi.pe").first?.processIdentifier : nil
            if watchCapture, let v = CaptureEnvironment.installedAppVersion() { CaptureEnvironment.screenpipeAppVersion = v }
            let logger = HabitEventLogger.shared
            let counts = HelperState.Trials(unsent: logger.getUnsyncedCount(), parked: logger.parkedCount(), total: logger.getTotalTrialCount())
            let problems = StatusProbe.problems()
            let now = (capture: seen ?? .unknown, problems: problems)
            StatusProbe.logChanges(from: logged.value, to: now)
            logged.value = now
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if access != self.screenpipe, let access { self.log.info("screenpipe access: \(access.rawValue)") }
                    self.screenpipe = access
                    if let seen {
                        ScreenpipeSignIn.ensureSkipped(pid: pid)
                        self.capture = .init(seen, version: CaptureEnvironment.screenpipeVersion, phase: CaptureEnvironment.capturePhase)
                    }
                    self.counts = counts
                    self.problems = problems
                }
            }
            return .ok("collected")
        }
        if wanted.contains(.coach) {
            SpeakingCoach.shared.start()
            VoiceIDController.shared.start()
        }
        Scheduler.every(1, "state") { [weak self] in self?.push() }
        Scheduler.every(2, "trials") { [weak self] in self?.trials.offer() }
        Scheduler.start()
    }

    /// Sends the state when it differs from the last one sent.
    private func push() {
        guard let features, !quitting else { return }
        var s = HelperState(features: features.map(\.rawValue).sorted(), screenpipe: screenpipe?.rawValue, capture: capture, trials: counts,
                            settings: CoachSettings.shared.helperSettings,
                            problems: problems.map { .init(source: $0.source, text: $0.text, waiting: $0.waiting) })
        if features.contains(.coach) {
            let (coach, mic, voice) = (SpeakingCoach.shared, SpeakingCoach.shared.speech as? MicSpeechSource, VoiceIDController.shared)
            let level = coach.isAlertActive ? "alert" : coach.isWarningActive ? "warning" : "quiet"
            s.coach = .init(level: level, talkSec: level == "quiet" ? nil : Int(coach.currentStreak), call: coach.activeCallApp,
                            arm: coach.arm.rawValue, listening: mic?.isListening ?? false, problem: mic?.problem)
            s.wristband = .init(status: PavlokController.shared.connectionStatusText, connected: PavlokController.shared.isBleConnected)
            s.voiceId = .init(status: voice.statusLine, enrolled: voice.voiceprint != nil)
        }
        if features.contains(.chats) {
            let export = VaultExport.shared
            s.chats = .init(summary: export.lastSummary, running: export.isRunning,
                            lastRun: export.lastRun.map { ISO8601DateFormatter().string(from: $0) }, expiredLogins: export.expiredLogins.sorted())
        }
        guard s != last else { return }
        last = s
        link.send("state", ["state": s.json])
    }

    /// The one way out. What is not sent stays in the database for the next run.
    private func quit(_ why: String) {
        guard !quitting else { return }
        quitting = true
        log.info("quitting: \(why)")
        Scheduler.stop()
        let on = features ?? []
        if on.contains(.coach), !VoiceIDController.shared.engine.waitIdle(timeout: 3) { log.warn("Voice ID still busy after 3 s; quitting anyway") }
        Shutdown.run([
            .init(name: "finish the current turn", budget: 2, onCallingThread: true) { _ in
                if on.contains(.coach) { MainActor.assumeIsolated { SpeakingCoach.shared.resetStreak() } }
                return nil
            },
            .init(name: "write the trials", budget: 5) { [trials] _ in
                trials.waitUntilIdle()
                trials.logger.close()
                return nil
            },
            .init(name: "stop the export", budget: 1) { _ in
                if on.contains(.chats) { VaultExport.shared.stopForQuit() }
                return nil
            },
        ], total: 8)
        link.flush()
        exit(0)
    }
}

/// `LearnerDesktop helper`, from main.swift.
@MainActor
func runHelper() -> Never {
    let link = HelperLink()
    for dir in [Paths.logs, Paths.data] { try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true) }
    AppLog.attachToFile()
    // One helper per data folder: two would coach, export and hand over trials twice. Held
    // until this process ends.
    let lock = open(Paths.data + "/helper.lock", O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    let deadline = Date().addingTimeInterval(20)
    while flock(lock, LOCK_EX | LOCK_NB) != 0 {
        if Date() > deadline {
            link.send("error", ["message": "another helper is still running on \(Paths.data)"])
            link.flush()
            exit(3)
        }
        usleep(200_000)
    }
    let app = NSApplication.shared
    let helper = HelperApp(link: link)
    app.delegate = helper
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(helper) { app.run() }   // the delegate is held weakly
    exit(0)
}
