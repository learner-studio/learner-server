import Foundation

// MARK: - Application Entrypoint

if CommandLine.arguments.contains("--browser-cookie-check") {
    runBrowserCookieCheckCLI()
}

// `tool <name> ...`: the owner's one-shot tools (Tools.swift); prints and exits.
if CommandLine.arguments.count > 1 && CommandLine.arguments[1] == "tool" { exit(runToolCLI(Array(CommandLine.arguments.dropFirst(2)))) }

if CommandLine.arguments.contains("--pavlok-test-fire") {
    runPavlokTestFireCLI()
}

// `--voice-enroll-selftest <wav>`: guided enrollment through the real speech recognizer, from
// a recording (never the mic), without saving (VoiceEnrollSelfTest.swift). Run it via `open`.
if CommandLine.arguments.contains("--voice-enroll-selftest") { runVoiceEnrollSelfTestCLI(CommandLine.arguments) }

// `helper`: run by the one Learner app, over stdin/stdout (Helper.swift).
if CommandLine.arguments.dropFirst().first == "helper" { runHelper() }

FileHandle.standardError.write(Data("This is Learner's helper for macOS; the Learner app starts it (`helper`).\n\(Tools.usage)\n".utf8))
exit(2)
