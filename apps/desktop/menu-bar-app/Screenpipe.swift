import AppKit
import Foundation

/// Version of the screenpipe capture engine currently feeding transcriptions.
///
/// Stamped onto every turn so a change of measuring instrument shows up in the analysis
/// instead of silently shifting turn counts and durations mid-experiment.
enum CaptureEnvironment {
    private static let storedVersion = Locked<String?>(nil)
    private static let storedAppVersion = Locked<String?>(nil)

    static var screenpipeVersion: String? {
        get { storedVersion.value }
        set { storedVersion.value = newValue }
    }

    static var screenpipeAppVersion: String? {
        get { storedAppVersion.value }
        set { storedAppVersion.value = newValue }
    }

    static func installedAppVersion() -> String? {
        let plist = URL(fileURLWithPath: "/Applications/screenpipe.app/Contents/Info.plist")
        guard let data = try? Data(contentsOf: plist),
              let info = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return info["CFBundleShortVersionString"] as? String
    }

    /// The experiment phase a turn belongs to: each screenpipe version is its own phase,
    /// named exactly as `tool start-capture-phase` names it in GrowthBook.
    static var capturePhase: String? {
        guard let app = screenpipeAppVersion, let engine = screenpipeVersion else { return nil }
        return CapturePhase.phaseName(app: app, engine: engine)
    }
}

// MARK: - screenpipe sign-in flag

@MainActor
enum ScreenpipeSignIn {
    nonisolated private static let log = Log("Capture")

    /// screenpipe skips its account check when SCREENPIPE_SKIP_ONBOARDING is in its
    /// environment. A separate com.screenpipe.env LaunchAgent used to set it at login, until
    /// macOS switched that agent off in Login Items ("launchctl"): after the 2026-10-11
    /// reboot screenpipe started signed out and recorded nothing for ten days. Setting it
    /// in launchd's user environment covers every screenpipe launched from now on.
    static func setSkipFlag() {
        _ = ChildProcess.run("/bin/launchctl", ["setenv", "SCREENPIPE_SKIP_ONBOARDING", "1"], timeout: 10)
    }

    /// The screenpipe process last checked for the flag, so each launch is checked once.
    private static var checkedPid: pid_t = 0

    /// At login screenpipe can start before this app has set the flag. Such a screenpipe
    /// waits for a sign-in and never records, so quit it and start it again with the flag.
    /// `pid` is the running screenpipe's, looked up by the Status job off the main thread.
    static func ensureSkipped(pid: pid_t?) {
        guard let pid, pid != checkedPid else { return }
        checkedPid = pid
        let log = self.log
        DispatchQueue.global(qos: .utility).async {
            guard let screenpipe = NSRunningApplication(processIdentifier: pid),
                  let started = ChildProcess.commandLine(pid, includeEnvironment: true),
                  !started.contains("SCREENPIPE_SKIP_ONBOARDING=1"),
                  // Signed out, screenpipe never starts its server. One that answers is (or
                  // can be) recording, and quitting it would only drop it to search-only.
                  HTTPProbe.get(StatusProbe.screenpipeURL + "/health").status == 0 else { return }
            log.warn("screenpipe started without SCREENPIPE_SKIP_ONBOARDING, so it is waiting for a sign-in; relaunching it with the flag")
            // A normal quit: screenpipe handles no termination signals, so a signal could
            // leave its database mid-write.
            _ = screenpipe.terminate()
            let deadline = Date().addingTimeInterval(30)
            while kill(pid, 0) == 0 && Date() < deadline { usleep(200_000) }
            if kill(pid, 0) == 0 {
                // Still there: it went to search-only instead of exiting. Reopening is
                // screenpipe's own way back, and resumes recording.
                log.warn("screenpipe did not quit within 30 s; reopening it instead")
            }
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.environment = ["SCREENPIPE_SKIP_ONBOARDING": "1"]
            NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: "/Applications/screenpipe.app"),
                                               configuration: config) { _, error in
                if let error = error { log.error("screenpipe relaunch failed: \(error.localizedDescription)") }
                else { log.info("screenpipe relaunched with SCREENPIPE_SKIP_ONBOARDING") }
            }
        }
    }
}
