import Foundation

// MARK: - HTTP

/// One HTTP exchange. `status` 0 means no response at all; `error` then says why.
struct HTTPReply {
    let status: Int
    let body: Data?
    let error: String?
}

/// How the app talks HTTP. Tests swap in a stand-in.
protocol HTTPTransport: Sendable {
    /// Never waits longer than `timeout`.
    func send(_ request: URLRequest, timeout: TimeInterval) -> HTTPReply
}

/// URLSession, waited on with a hard bound: URLSession's own timeout is an idle timeout,
/// so the semaphore wait is what keeps a call inside `timeout`.
struct URLSessionTransport: HTTPTransport {
    let session: URLSession

    init(session: URLSession = URLSessionTransport.ephemeral) { self.session = session }

    /// No cookie jar, no cache: every request carries exactly the headers it was given.
    static let ephemeral: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: c)
    }()

    func send(_ request: URLRequest, timeout: TimeInterval) -> HTTPReply {
        var req = request
        req.timeoutInterval = max(1, timeout)
        let reply = Locked(HTTPReply(status: 0, body: nil, error: "no answer in \(Int(timeout)) s"))
        let done = DispatchSemaphore(value: 0)
        let task = session.dataTask(with: req) { data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let why = error.map { e -> String in
                let ns = e as NSError
                return "\(ns.localizedDescription) (\(ns.domain) \(ns.code))"
            }
            reply.value = HTTPReply(status: status, body: data, error: status == 0 ? (why ?? "no response") : nil)
            done.signal()
        }
        task.resume()
        if done.wait(timeout: .now() + max(0.05, timeout)) == .timedOut {
            task.cancel()
            return HTTPReply(status: 0, body: nil, error: "no answer in \(String(format: "%.0f", timeout)) s")
        }
        return reply.value
    }
}
