import Foundation

// The inbox and automated-outreach endpoints (src/app/api/app/v1/inbox/**,
// src/app/api/app/v1/auto-outreach/**). Nothing here texts a cold lead: the
// switch only lets a line's Mac bridge send, and `sendInboxText` queues a text
// Lukas typed himself.

extension APIClient {
    private struct OK: Decodable, Sendable { let ok: Bool }

    // MARK: - Automated outreach

    /// One market's panel. A market with no line answers `line: null`.
    func autoOutreach(market: String) async throws -> AutoOutreachStatus {
        try await read("api/app/v1/auto-outreach", query: [URLQueryItem(name: "market", value: market)])
    }

    /// The automatic-texting switch. Turning it on for the first time starts
    /// the server's cap ramp; off never clears a pause.
    func setAutoSend(lineId: String, on: Bool) async throws {
        struct Body: Encodable, Sendable {
            let lineId: String
            let on: Bool
        }
        _ = try await send("POST", "api/app/v1/auto-outreach/switch", body: Body(lineId: lineId, on: on), as: OK.self)
    }

    /// "I've seen it, try again": clears the pause without touching the switch.
    func resumeAutoOutreach(lineId: String) async throws {
        struct Body: Encodable, Sendable { let lineId: String }
        _ = try await send("POST", "api/app/v1/auto-outreach/resume", body: Body(lineId: lineId), as: OK.self)
    }

    // MARK: - Inbox

    /// Both of the inbox's lists; `line` narrows it to one bridge line.
    func inbox(line: String? = nil) async throws -> InboxConversations {
        let query = line.map { [URLQueryItem(name: "line", value: $0)] } ?? []
        return try await read("api/app/v1/inbox", query: query)
    }

    /// One conversation, oldest → newest. `before` is an ISO-8601 string (a
    /// bubble's `sentAt`) to page backwards through an older conversation.
    func inboxThread(line: String, handle: String, before: String? = nil) async throws -> InboxThread {
        var query = [("line", line), ("h", handle)]
        if let before { query.append(("before", before)) }
        return try await get("api/app/v1/inbox/thread", encodedQuery: query)
    }

    /// Queues a text from this line. The line's Mac bridge picks the pending
    /// row up on its next poll (about ten seconds); no cold-outreach pacing
    /// applies to a text Lukas wrote himself.
    func sendInboxText(line: String, handle: String, text: String) async throws {
        struct Body: Encodable, Sendable {
            let line: String
            let handle: String
            let text: String
        }
        _ = try await send("POST", "api/app/v1/inbox/send", body: Body(line: line, handle: handle, text: text), as: OK.self)
    }

    /// Opening a conversation clears its unread count.
    func markInboxSeen(line: String, handle: String) async throws {
        struct Body: Encodable, Sendable {
            let line: String
            let handle: String
        }
        _ = try await send("POST", "api/app/v1/inbox/seen", body: Body(line: line, handle: handle), as: OK.self)
    }

    // MARK: - Percent-encoded query

    /// A GET whose query values are encoded here rather than by URLComponents.
    /// A handle starts with "+", which URLComponents leaves as a literal plus
    /// in a query; the server's URLSearchParams would read that as a space and
    /// the thread would 404.
    private func get<T: Decodable & Sendable>(_ path: String, encodedQuery: [(String, String)]) async throws -> T {
        var request = try await authorizedRequest(path)
        guard let url = request.url,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { throw APIError.http(-1, "Bad URL") }
        components.percentEncodedQuery = encodedQuery
            .map { "\($0)=\(Self.queryValue($1))" }
            .joined(separator: "&")
        request.url = components.url
        let data = try await checked(request)
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }

    private static func queryValue(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
