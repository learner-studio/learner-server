import CryptoKit
import Foundation

// MARK: - ai-vault conversation.md parser

/// ai-vault `conversation.md` -> DesktopConversationDocument (packages/contract).
///
/// Export layout: <root>/<provider>/conversations/<conversation-id>/conversation.md
///
///     # <title>
///
///     **Provider:** chatgpt
///     **Created:** 2024-06-22T12:45:56.025Z
///     **Updated:** 2024-06-22T12:46:03.820Z
///     **Messages:** 2
///
///     ---
///
///     ## User
///     *2024-06-22T12:45:56.033Z*
///
///     <markdown body, may itself contain `---` and `## ...` headings>
///
///     **Attachments:**
///     - [audio: ...](...)
///
///     ---
///
///     ## Assistant
///     ...
///
///     ---
///
///     ## Metadata
///
///     ```json
///     { "messageCount": 2, "characterCount": 970, "mediaCount": 0 }
///     ```
///
/// A role heading only starts a message when it follows a `---` separator line, so
/// `## Summary`-style headings inside an answer are body text. ChatGPT, Claude.ai and
/// Gemini exports share this layout; the provider comes from the path, else the header.
/// (Ported from the TypeScript watcher, src/parsers/ai-vault-messages.ts.)
enum VaultProvider: String {
    case chatgpt, claude, gemini, unknown

    var source: String {
        switch self {
        case .chatgpt: return "chatgpt"
        case .claude: return "claude-ai"
        case .gemini: return "gemini"
        case .unknown: return "other"
        }
    }
}

struct ConversationMessage: Equatable {
    let role: String
    let text: String
    let at: String?

    var json: [String: Any] {
        var m: [String: Any] = ["role": role, "text": text]
        if let at = at { m["at"] = at }
        return m
    }
}

struct ConversationDocument {
    let documentId: String
    let source: String
    let title: String?
    let occurredAt: String
    let messages: [ConversationMessage]
    let metadata: [String: Any]

    /// The wire shape (DesktopConversationDocument).
    var json: [String: Any] {
        ["documentId": documentId, "source": source, "title": title as Any? ?? NSNull(), "occurredAt": occurredAt,
         "messages": messages.map(\.json), "metadata": metadata]
    }
}

struct ParseStats: Equatable {
    /// Role sections found, including skipped ones.
    var sections = 0
    var user = 0
    var assistant = 0
    var skipped = 0
    var skippedByReason: [String: Int] = [:]
    var truncated = 0
    var attachments = 0
}

struct ParseResult {
    /// nil when the file yields no valid document; `problems` says why.
    let document: ConversationDocument?
    let provider: VaultProvider
    let conversationId: String
    let documentId: String
    let contentSha256: String
    let stats: ParseStats
    /// Non-fatal oddities (e.g. header count mismatch) and fatal ones (document nil).
    let problems: [String]
}

/// JavaScript's whitespace (String.prototype.trim and regex `\s`): WhiteSpace plus
/// LineTerminator. Not Swift's `.whitespacesAndNewlines`, which adds U+0085 and lacks U+FEFF.
enum JSText {
    static let whitespace: Set<UInt32> = [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
                                          0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF]
    /// The same set as the inside of an ICU character class.
    static let classBody = #"\t\n\x{0B}\f\r\x{20}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}"#

    static func isSpace(_ s: Unicode.Scalar) -> Bool { whitespace.contains(s.value) }

    /// `split('\n')` on the exact scalars.
    static func lines(_ s: String) -> [String] {
        s.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map { String(String.UnicodeScalarView($0)) }
    }

    /// `String.prototype.trim`, on the exact scalars (no normalisation).
    static func trim(_ s: String) -> String {
        let scalars = s.unicodeScalars
        guard let first = scalars.firstIndex(where: { !isSpace($0) }) else { return "" }
        let last = scalars.lastIndex(where: { !isSpace($0) })!
        return String(scalars[first...last])
    }
}

/// NSRegularExpression (ICU) with JavaScript's semantics for the patterns the parser uses:
/// `\s`/`\S` are JS whitespace, `\d` is ASCII only, `.` excludes only JS line terminators,
/// and a trailing `$` is the end of input (ICU's also matches before a final newline).
/// Matching is on UTF-16, as in JS, with no normalisation.
struct JSRegex {
    let re: NSRegularExpression
    /// The pattern as JavaScript wrote it.
    let source: String

    init(_ js: String, caseInsensitive: Bool = false) {
        source = js
        let space = "[\(JSText.classBody)]"
        var p = js.replacingOccurrences(of: #"\s"#, with: space, options: .literal)
            .replacingOccurrences(of: #"\S"#, with: "[^\(JSText.classBody)]", options: .literal)
            .replacingOccurrences(of: #"\d"#, with: "[0-9]", options: .literal)
            .replacingOccurrences(of: "(.", with: #"([^\n\r\x{2028}\x{2029}]"#, options: .literal)
        if p.hasSuffix("$") && !p.hasSuffix(#"\$"#) { p = String(p.dropLast()) + #"\z"# }
        // Patterns are literals in this file: a bad one is a programming error.
        re = try! NSRegularExpression(pattern: p, options: caseInsensitive ? [.caseInsensitive] : [])
    }

    func test(_ s: String) -> Bool { re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }

    /// Capture groups of the first match (index 0 is the whole match), or nil.
    func match(_ s: String) -> [String?]? {
        guard let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) else { return nil }
        return (0..<m.numberOfRanges).map { i in Range(m.range(at: i), in: s).map { String(s[$0]) } }
    }
}

enum ConversationParser {
    static let maxMessageChars = 500_000
    static let maxMessages = 5_000
    static let maxTitleChars = 500

    static let roleByHeading: [String: String] = [
        "user": "user", "human": "user", "you": "user",
        "assistant": "assistant", "chatgpt": "assistant", "claude": "assistant", "gemini": "assistant", "model": "assistant",
    ]

    struct Section: Equatable {
        /// "user", "assistant" or "metadata".
        let kind: String
        /// Heading line index.
        let start: Int
    }

    static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// `.../<provider>/conversations/<id>/conversation.md`
    static func providerFromPath(_ path: String) -> VaultProvider? {
        let p = path as NSString
        let dir = ((p.deletingLastPathComponent as NSString).deletingLastPathComponent as NSString).deletingLastPathComponent
        return normalizeProvider((dir as NSString).lastPathComponent)
    }

    static func normalizeProvider(_ raw: String) -> VaultProvider? {
        switch JSText.trim(raw).lowercased() {
        case "chatgpt", "openai": return .chatgpt
        case "claude", "claude-ai", "claude.ai", "anthropic": return .claude
        case "gemini", "bard": return .gemini
        default: return nil
        }
    }

    /// `ai-vault:<provider>:<id>`, with characters outside the contract's id alphabet replaced.
    static func documentId(_ provider: VaultProvider, _ conversationId: String) -> String {
        // JS `replace(/[^A-Za-z0-9._:-]/g, '_')` works on UTF-16 units: an emoji (a surrogate
        // pair) becomes two underscores, a combining accent one.
        let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-".utf16)
        var safe = String(decoding: conversationId.utf16.map { allowed.contains($0) ? $0 : 0x5F }, as: UTF16.self)
        if safe.isEmpty { safe = "unnamed" }
        return String("ai-vault:\(provider.rawValue):\(safe)".prefix(300))
    }

    static func headerField(_ lines: [String], _ name: String) -> String? {
        let re = JSRegex("^\\*\\*\(NSRegularExpression.escapedPattern(for: name)):\\*\\*\\s*(.*)$", caseInsensitive: true)
        for line in lines {
            if let m = re.match(line) {
                let v = JSText.trim(m[1] ?? "")
                return v.isEmpty ? nil : v
            }
        }
        return nil
    }

    static let isoPattern = JSRegex(#"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$"#)
    private static let looseDate = JSRegex(#"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$"#)

    /// ISO-8601 with an offset, or nil. Accepts what JS `Date.parse` would for the dates
    /// ai-vault writes and normalises it to UTC `Z` with milliseconds (toISOString).
    static func toIsoInstant(_ raw: String?) -> String? {
        guard let raw = raw else { return nil }
        let v = JSText.trim(raw)
        guard !v.isEmpty else { return nil }
        if isoPattern.test(v) { return v }
        return jsDateParse(v).map(isoMillis)
    }

    /// JS Date.parse for ISO-like strings: date-only is UTC, date-time without an offset
    /// is local time. Also RFC 2822 ("Sat, 22 Jun 2024 12:45:56 GMT").
    static func jsDateParse(_ v: String) -> Date? {
        if let m = looseDate.match(v) {
            var c = DateComponents()
            c.year = Int(m[1]!); c.month = Int(m[2]!); c.day = Int(m[3]!)
            c.hour = m[4].flatMap { Int($0) } ?? 0
            c.minute = m[5].flatMap { Int($0) } ?? 0
            c.second = m[6].flatMap { Int($0) } ?? 0
            var cal = Calendar(identifier: .gregorian)
            if let tz = m[8] {
                if tz == "Z" { cal.timeZone = TimeZone(identifier: "UTC")! } else {
                    let digits = tz.dropFirst().replacingOccurrences(of: ":", with: "")
                    let secs = (Int(digits.prefix(2)) ?? 0) * 3600 + (Int(digits.suffix(2)) ?? 0) * 60
                    cal.timeZone = TimeZone(secondsFromGMT: tz.hasPrefix("-") ? -secs : secs)!
                }
            } else {
                cal.timeZone = m[4] == nil ? TimeZone(identifier: "UTC")! : .current
            }
            guard let month = c.month, (1...12).contains(month), let day = c.day, (1...31).contains(day),
                  let base = cal.date(from: c) else { return nil }
            let fraction = m[7].map { Double("0." + $0) ?? 0 } ?? 0
            return base.addingTimeInterval((fraction * 1000).rounded(.towardZero) / 1000)
        }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        for format in ["EEE, dd MMM yyyy HH:mm:ss zzz", "dd MMM yyyy HH:mm:ss zzz", "EEE MMM dd yyyy HH:mm:ss zzz"] {
            f.dateFormat = format
            if let d = f.date(from: v) { return d }
        }
        return nil
    }

    /// JS `toISOString`: UTC, milliseconds truncated, `Z`.
    static func isoMillis(_ date: Date) -> String {
        isoMillis(msSinceEpoch: Int64((date.timeIntervalSince1970 * 1000).rounded(.down)))
    }

    static func isoMillis(msSinceEpoch ms: Int64) -> String {
        let secs = ms >= 0 ? ms / 1000 : (ms - 999) / 1000
        let millis = ms - secs * 1000
        var t = time_t(secs)
        var tm = tm()
        gmtime_r(&t, &tm)
        return String(format: "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", Int(tm.tm_year) + 1900, Int(tm.tm_mon) + 1, Int(tm.tm_mday),
                      Int(tm.tm_hour), Int(tm.tm_min), Int(tm.tm_sec), Int(millis))
    }

    private static let separator = JSRegex(#"^\s*(---|\*\*\*|___)\s*$"#)

    static func isSeparator(_ line: String?) -> Bool { line.map(separator.test) ?? false }

    private static func trimmed(_ s: String) -> String { JSText.trim(s) }

    /// A section heading counts only after a separator, optionally with one blank line between.
    static func followsSeparator(_ lines: [String], _ i: Int) -> Bool {
        if i >= 1 && isSeparator(lines[i - 1]) { return true }
        return i >= 2 && trimmed(lines[i - 1]).isEmpty && isSeparator(lines[i - 2])
    }

    private static let heading = JSRegex(#"^##\s+(.+?)\s*$"#)

    static func findSections(_ lines: [String]) -> [Section] {
        var out: [Section] = []
        for i in lines.indices {
            guard lines[i].utf8.starts(with: "##".utf8), let m = heading.match(lines[i]), followsSeparator(lines, i) else { continue }
            let name = (m[1] ?? "").lowercased()
            if name == "metadata" { out.append(Section(kind: "metadata", start: i)) }
            else if let role = roleByHeading[name] { out.append(Section(kind: role, start: i)) }
        }
        return out
    }

    /// Strips trailing blank lines and the `---` separator that closes a section.
    static func trimSectionTail(_ body: [String]) -> [String] {
        var end = body.count
        while end > 0 && trimmed(body[end - 1]).isEmpty { end -= 1 }
        if end > 0 && isSeparator(body[end - 1]) { end -= 1 }
        while end > 0 && trimmed(body[end - 1]).isEmpty { end -= 1 }
        return Array(body[0..<end])
    }

    private static let attachmentsHeading = JSRegex(#"^\*\*Attachments:\*\*\s*$"#)
    private static let listItem = JSRegex(#"^\s*[-*]\s+"#)

    /// Removes `**Attachments:**` blocks (heading + `- ` list); returns the remaining lines and the item count.
    static func stripAttachments(_ body: [String]) -> (lines: [String], attachments: Int) {
        var lines: [String] = []
        var attachments = 0
        var i = 0
        while i < body.count {
            if attachmentsHeading.test(body[i]) {
                var j = i + 1
                while j < body.count && listItem.test(body[j]) {
                    attachments += 1
                    j += 1
                }
                i = j
                continue
            }
            lines.append(body[i])
            i += 1
        }
        return (lines, attachments)
    }

    private static let fence = JSRegex("```(?:json)?\\s*\\n([\\s\\S]*?)\\n```")

    static func parseMetadataBlock(_ body: [String]) -> [String: Any] {
        guard let m = fence.match(body.joined(separator: "\n")), let json = m[1],
              let parsed = try? JSONSerialization.jsonObject(with: Data(json.utf8)) else { return [:] }
        return parsed as? [String: Any] ?? [:]
    }

    static let stampLine = JSRegex(#"^[*_](\d{4}-\d{2}-\d{2}T[^*_\s]+)[*_]$"#)
    private static let titleLine = JSRegex(#"^#\s+\S"#)
    private static let titleMarker = JSRegex(#"^#\s+"#)
    private static let digits = JSRegex(#"^\d+$"#)

    /// JS `String.prototype.slice(0, n)` by UTF-16 units, kept on a character boundary.
    static func prefixUTF16(_ s: String, _ n: Int) -> String {
        guard s.utf16.count > n else { return s }
        var units = 0
        var end = s.unicodeScalars.startIndex
        for scalar in s.unicodeScalars {
            let w = scalar.utf16.count
            if units + w > n { break }
            units += w
            end = s.unicodeScalars.index(after: end)
        }
        return String(s.unicodeScalars[..<end])
    }

    static func parse(content raw: String, sha256 given: String? = nil, filePath: String? = nil,
                      provider forced: VaultProvider? = nil, conversationId forcedId: String? = nil) -> ParseResult {
        let contentSha256 = given ?? sha256(Data(raw.utf8))
        // JS `replace(/\r\n?/g, '\n')`, on UTF-16 (a Swift "\r\n" is one Character).
        let content = raw.replacingOccurrences(of: "\r\n", with: "\n", options: .literal).replacingOccurrences(of: "\r", with: "\n", options: .literal)
        let lines = JSText.lines(content)
        var problems: [String] = []

        let sections = findSections(lines)
        let firstSection = sections.first?.start ?? lines.count
        let head = Array(lines[0..<firstSection])

        let conversationId = forcedId ?? filePath.map { ((($0 as NSString).deletingLastPathComponent) as NSString).lastPathComponent } ?? "unnamed"
        let headerProvider = headerField(head, "Provider")
        let provider = forced ?? filePath.flatMap(providerFromPath) ?? headerProvider.flatMap(normalizeProvider) ?? .unknown
        let documentId = documentId(provider, conversationId)

        let title = head.first(where: { titleLine.test($0) }).map { line -> String in
            let rest = titleMarker.re.stringByReplacingMatches(in: line, range: NSRange(line.startIndex..., in: line), withTemplate: "")
            return prefixUTF16(trimmed(rest), maxTitleChars)
        }
        let createdAt = toIsoInstant(headerField(head, "Created"))
        let updatedAt = toIsoInstant(headerField(head, "Updated"))
        let headerMessageCount = headerField(head, "Messages").flatMap { digits.test($0) ? Int($0) : nil }

        var stats = ParseStats()
        var messages: [ConversationMessage] = []
        var exportMeta: [String: Any] = [:]

        for (s, sec) in sections.enumerated() {
            let end = s + 1 < sections.count ? sections[s + 1].start : lines.count
            var body = trimSectionTail(Array(lines[(sec.start + 1)..<end]))

            if sec.kind == "metadata" {
                exportMeta = parseMetadataBlock(body)
                continue
            }
            stats.sections += 1

            // Optional `*<timestamp>*` line right under the heading.
            var at: String?
            if let firstIdx = body.firstIndex(where: { !trimmed($0).isEmpty }),
               let tm = stampLine.match(trimmed(body[firstIdx])) {
                at = toIsoInstant(tm[1])
                body = Array(body[(firstIdx + 1)...])
            }

            let stripped = stripAttachments(body)
            stats.attachments += stripped.attachments
            var text = trimmed(stripped.lines.joined(separator: "\n"))

            if text.isEmpty {
                let reason = stripped.attachments > 0 ? "attachment-only" : "empty"
                stats.skipped += 1
                stats.skippedByReason[reason, default: 0] += 1
                continue
            }
            if text.utf16.count > maxMessageChars {
                text = prefixUTF16(text, maxMessageChars)
                stats.truncated += 1
            }
            if sec.kind == "user" { stats.user += 1 } else { stats.assistant += 1 }
            messages.append(ConversationMessage(role: sec.kind, text: text, at: at))
        }

        if let n = headerMessageCount, n != stats.sections {
            problems.append("header-count-mismatch:\(n)!=\(stats.sections)")
        }
        if messages.count > maxMessages {
            problems.append("too-many-messages:\(messages.count)")
            messages = Array(messages.prefix(maxMessages))
        }

        let occurredAt = createdAt ?? messages.first(where: { $0.at != nil })?.at ?? updatedAt
        if occurredAt == nil { problems.append("no-timestamp") }
        if messages.isEmpty { problems.append("no-messages") }

        var metadata: [String: Any] = [
            "exporter": "ai-vault",
            "provider": provider.rawValue,
            "conversationId": conversationId,
            "contentSha256": contentSha256,
            "createdAt": createdAt as Any? ?? NSNull(),
            "updatedAt": updatedAt as Any? ?? NSNull(),
            "headerMessageCount": headerMessageCount as Any? ?? NSNull(),
            "sectionCount": stats.sections,
            "messageCount": messages.count,
            "userMessageCount": stats.user,
            "assistantMessageCount": stats.assistant,
            "skippedMessageCount": stats.skipped,
            "skippedByReason": stats.skippedByReason,
            "truncatedMessageCount": stats.truncated,
            "attachmentCount": stats.attachments,
        ]
        for key in ["characterCount", "mediaCount"] {
            // JS `typeof x === 'number'`: a JSON number, not a boolean.
            if let n = exportMeta[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
                metadata["export" + key.prefix(1).uppercased() + key.dropFirst()] = n
            }
        }

        var document: ConversationDocument?
        if let occurredAt = occurredAt, !messages.isEmpty {
            let candidate = ConversationDocument(documentId: documentId, source: provider.source, title: title,
                                                 occurredAt: occurredAt, messages: messages, metadata: metadata)
            let issues = ConversationContract.issues(candidate)
            if issues.isEmpty { document = candidate } else { problems.append(contentsOf: issues) }
        }
        return ParseResult(document: document, provider: provider, conversationId: conversationId, documentId: documentId,
                           contentSha256: contentSha256, stats: stats, problems: problems)
    }

    /// Reads and parses one file. The hash is of the bytes on disk (what the ledger keys on).
    static func parseFile(_ path: String) throws -> ParseResult {
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        // As Node's readFileSync(path, 'utf8'): invalid bytes become U+FFFD, a BOM is kept.
        // The hash is of that text (what the watcher's ledger holds), which is the bytes
        // themselves for any valid UTF-8 file.
        let text = String(decoding: data, as: UTF8.self)
        return parse(content: text, filePath: path)
    }

    /// Every `conversation.md` under the export root, sorted; optionally only one provider's
    /// directory. Symlinks are not followed.
    static func findConversationFiles(_ root: String, provider filter: String? = nil) -> [String] {
        var files: [String] = []
        let fm = FileManager.default
        func recurse(_ dir: String, _ depth: Int) {
            guard depth <= 6, let entries = try? fm.contentsOfDirectory(atPath: dir) else { return }
            for name in entries {
                let full = dir + "/" + name
                guard let type = (try? fm.attributesOfItem(atPath: full))?[.type] as? FileAttributeType else { continue }
                if type == .typeDirectory { recurse(full, depth + 1) }
                else if type == .typeRegular && name == "conversation.md" {
                    if filter == nil || full.contains("/\(filter!)/") { files.append(full) }
                }
            }
        }
        recurse(root, 0)
        // JS sort: by UTF-16 code units.
        return files.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
    }
}

// MARK: - Contract checks

/// DesktopConversationDocument's rules (packages/contract): a document that breaks one is a
/// problem of its file, not a document.
enum ConversationContract {
    static let maxMessages = 5000
    static let maxText = 500_000
    static let maxTitle = 500
    static let sources: Set = ["chatgpt", "claude-ai", "gemini", "other"]
    static let documentId = JSRegex("^[A-Za-z0-9._:-]+$")
    /// The contract's date-time: seconds required, an offset or Z required.
    static let dateTime = JSRegex(#"^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))$"#)

    /// `invalid:<path>:<code>` for each rule the document breaks; empty when it is valid.
    static func issues(_ d: ConversationDocument) -> [String] {
        var out: [String] = []
        if d.documentId.isEmpty || d.documentId.utf16.count > 300 || !documentId.test(d.documentId) { out.append("invalid:documentId:invalid_format") }
        if !sources.contains(d.source) { out.append("invalid:source:invalid_value") }
        if let t = d.title, t.utf16.count > maxTitle { out.append("invalid:title:too_big") }
        if !dateTime.test(d.occurredAt) { out.append("invalid:occurredAt:invalid_format") }
        if d.messages.isEmpty { out.append("invalid:messages:too_small") }
        if d.messages.count > maxMessages { out.append("invalid:messages:too_big") }
        for (i, m) in d.messages.enumerated() {
            if m.role != "user" && m.role != "assistant" { out.append("invalid:messages.\(i).role:invalid_value") }
            if m.text.isEmpty { out.append("invalid:messages.\(i).text:too_small") }
            if m.text.utf16.count > maxText { out.append("invalid:messages.\(i).text:too_big") }
            if let at = m.at, !dateTime.test(at) { out.append("invalid:messages.\(i).at:invalid_format") }
        }
        if !JSONSerialization.isValidJSONObject(d.metadata) { out.append("invalid:metadata:invalid_type") }
        return out
    }
}
