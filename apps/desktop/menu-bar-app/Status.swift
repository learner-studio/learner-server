import AppKit
import Foundation

// MARK: - Status

/// What screenpipe is doing.
enum CaptureState: Equatable {
    case unknown, recording
    case degraded(String)
    case stopped(String)
}

/// `screenpipe` in the state event. The user installs and runs it; the app tells them when
/// one of these is not `ok`.
enum ScreenpipeAccess: String {
    case ok, notInstalled = "not_installed", notRunning = "not_running", notReading = "not_reading"

    /// `read` and `health` are HTTP statuses, 0 for no answer. A busy database alone is not a
    /// screenpipe that is down.
    init(read: Int, health: Int, installed: Bool) {
        if read == 401 || read == 403 { self = .notReading }
        else if read != 0 || health != 0 { self = .ok }
        else { self = installed ? .notRunning : .notInstalled }
    }
}

struct Problem: Equatable {
    /// The job it comes from: "Export", "Trials".
    let source: String
    let text: String
    /// Held off by someone else (a rate limit): nothing is broken.
    var waiting = false
}

// MARK: - Probing

/// Short HTTP checks with a hard timeout, for the status job (blocking; never on main).
enum HTTPProbe {
    struct Response { let status: Int; let data: Data?; let error: String? }

    static func send(_ request: URLRequest) -> Response {
        let done = DispatchSemaphore(value: 0)
        let result = Locked(Response(status: 0, data: nil, error: "no response"))
        URLSession.shared.dataTask(with: request) { data, response, error in
            result.value = Response(status: (response as? HTTPURLResponse)?.statusCode ?? 0, data: data,
                                    error: error?.localizedDescription)
            done.signal()
        }.resume()
        if done.wait(timeout: .now() + request.timeoutInterval + 1) == .timedOut {
            return Response(status: 0, data: nil, error: "timed out")
        }
        return result.value
    }

    static func get(_ url: String, timeout: TimeInterval = 2) -> Response {
        guard let u = URL(string: url) else { return Response(status: 0, data: nil, error: "bad URL") }
        var req = URLRequest(url: u)
        req.timeoutInterval = timeout
        return send(req)
    }

    static func postJSON(_ url: String, _ body: [String: Any], timeout: TimeInterval = 2) -> Response {
        guard let u = URL(string: url) else { return Response(status: 0, data: nil, error: "bad URL") }
        var req = URLRequest(url: u)
        req.httpMethod = "POST"
        req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        return send(req)
    }
}

/// Read by the helper's Status job.
enum StatusProbe {
    static let log = Log("Status")
    private static let url = Locked("http://localhost:3030")
    /// Tests point it at a stand-in.
    static var screenpipeURL: String {
        get { url.value }
        set { url.value = newValue }
    }
    static let audioDevices = ["MacBook Pro Microphone (input)", "System Audio (output)"]

    /// Lasting problems of the jobs and the trial database.
    static func problems() -> [Problem] {
        Job.all.compactMap { j in j.problem.map { Problem(source: j.name, text: $0) } }
            + Job.all.compactMap { j in j.waiting.map { Problem(source: j.name, text: $0, waiting: true) } }
            + (HabitEventLogger.shared.problem.map { [Problem(source: "Trials", text: $0)] } ?? [])
    }

    /// Can the features that need screenpipe use it? Asked the way the coach reads it.
    static func access() -> ScreenpipeAccess {
        .init(read: HTTPProbe.postJSON(screenpipeURL + "/raw_sql", ["query": "SELECT 1"]).status,
              health: HTTPProbe.get(screenpipeURL + "/health").status,
              installed: NSWorkspace.shared.urlForApplication(withBundleIdentifier: "screenpi.pe") != nil)
    }

    /// screenpipe's /health. Restarts its audio devices when it reports none active.
    /// Restarting screenpipe's audio after it lost its devices: backs off 1 min doubling to
    /// 30 min while screenpipe keeps refusing, instead of retrying on every 8 s check.
    private struct AudioRestart { var backoff = Backoff(base: 60, max: 1800, jitter: 0), next = Date.distantPast }
    private static let audioRestart = Locked(AudioRestart())

    static func screenpipe() -> CaptureState {
        let r = HTTPProbe.get(screenpipeURL + "/health")
        guard r.status == 200, let data = r.data,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .stopped(r.status == 0 ? "port 3030 closed" : "health returned \(r.status)")
        }
        if let v = json["version"] as? String { CaptureEnvironment.screenpipeVersion = v }
        let capture = json["capture_status"] as? [String: Any] ?? [:]
        // screenpipe pauses on purpose (screen locked, a schedule): show it, never fight it.
        // Its other "waiting" state ("ready and waiting for speech") is normal recording.
        let waiting = capture["severity"] as? String == "waiting"
        let state = "\(capture["status"] as? String ?? "") \(capture["reason"] as? String ?? "")".lowercased()
        if waiting && (state.contains("lock") || state.contains("pause") || state.contains("schedule")) {
            return .degraded("paused: \(capture["reason"] as? String ?? capture["status"] as? String ?? "waiting")")
        }
        if waiting { return .recording }
        if capture["active_audio_devices"] as? Int == 0 { restartAudio() } else { audioRestart.withLock { $0.backoff.succeeded() } }
        let status = json["status"] as? String ?? "unknown"
        let frames = json["frame_status"] as? String ?? "unknown"
        let audio = json["audio_status"] as? String ?? "unknown"
        if capture["active_audio_devices"] as? Int == 0 { return .degraded("no audio devices recording") }
        if status == "healthy" || (frames == "ok" && audio == "ok") { return .recording }
        return .degraded("vision \(frames), audio \(audio)")
    }

    private static func restartAudio() {
        let due = Date() >= audioRestart.value.next
        guard due else { return }
        log.warn("screenpipe reports no active audio devices; starting \(audioDevices.joined(separator: ", "))")
        var failed = false
        for device in audioDevices {
            let start = HTTPProbe.postJSON(screenpipeURL + "/audio/device/start", ["device_name": device])
            if start.status != 200 {
                failed = true
                let said = start.data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["message"] as? String
                log.warn("could not start \(device): \(said ?? start.error ?? "HTTP \(start.status)")")
            }
        }
        audioRestart.withLock { r in
            if failed {
                let wait = r.backoff.failed()
                r.next = Date().addingTimeInterval(wait)
                log.warn("next audio restart in \(Job.describe(wait))")
            } else {
                r = AudioRestart()
            }
        }
    }

    /// Tests: forget the restart backoff.
    static func resetAudioRestart() { audioRestart.value = AudioRestart() }

    /// Every change between two readings is logged.
    static func logChanges(from a: (capture: CaptureState, problems: [Problem]), to b: (capture: CaptureState, problems: [Problem])) {
        if a.capture != b.capture { log.info("screenpipe: \(describe(a.capture)) -> \(describe(b.capture))") }
        for p in b.problems where !a.problems.contains(p) { log.warn("\(p.waiting ? "waiting" : "problem"): \(p.source): \(p.text)") }
        for p in a.problems where !b.problems.contains(where: { $0.source == p.source }) { log.info("cleared: \(p.source)") }
    }

    static func describe(_ c: CaptureState) -> String {
        switch c {
        case .unknown: return "unknown"
        case .recording: return "recording"
        case let .degraded(why): return "degraded (\(why))"
        case let .stopped(why): return "stopped (\(why))"
        }
    }
}
