import Foundation

// The inbox and automated-outreach endpoints (src/app/api/app/v1/inbox/**,
// src/app/api/app/v1/auto-outreach/**). Nothing here texts a cold lead: the
// switch only lets a line's Mac bridge send, and `sendInboxText` queues a text
// Lukas typed himself. `sendInboxQuickAction` is the one call that can send
// real email — it is only for a confirm button.

/// What POST inbox/quick-action did. "text" and "portfolio_link" only queued a
/// manual outbox row for the line's bridge; "email" has already gone out.
struct InboxQuickActionSend: Decodable, Sendable {
    enum Kind: String, Sendable {
        case text
        case email
        case portfolioLink = "portfolio_link"
    }

    var ok: Bool
    /// Raw, so a kind this build doesn't know still decodes. Read `phase`.
    var kind: String
    /// The queued outbox row; nil for an email.
    var outboxId: String?
    /// The server's note on an email send, if any.
    var note: String?

    var phase: Kind? { Kind(rawValue: kind) }
    var didSendEmail: Bool { phase == .email }
}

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

    /// "Keep sending" on the held-for-today banner: resumes today and quiets
    /// the health check for the rest of the local day.
    func keepSendingAutoOutreach(lineId: String) async throws {
        struct Body: Encodable, Sendable { let lineId: String }
        _ = try await send("POST", "api/app/v1/auto-outreach/keep-sending", body: Body(lineId: lineId), as: OK.self)
    }

    // MARK: - Inbox

    /// Both of the inbox's lists; `line` narrows it to one bridge line.
    func inbox(line: String? = nil) async throws -> InboxConversations {
        let query = line.map { [URLQueryItem(name: "line", value: $0)] } ?? []
        return try await read("api/app/v1/inbox", query: query)
    }

    /// Which bridge line already talks to `phone`, so a text composed from the
    /// phone goes out from that conversation rather than the phone's own
    /// number. Nil when no line has texted them (the server's `lineId: null`).
    /// `?phone=` takes precedence over `?line=`; the phone is normalized by the
    /// server.
    func conversationRoute(phone: String) async throws -> ConversationRoute? {
        let route: ConversationRoute = try await get("api/app/v1/inbox", encodedQuery: [("phone", phone)])
        return route.isKnown ? route : nil
    }

    /// One conversation, oldest → newest. `before` is an ISO-8601 string (a
    /// bubble's `sentAt`) to page backwards through an older conversation.
    func inboxThread(line: String, handle: String, before: String? = nil) async throws -> InboxThread {
        var query = [("line", line), ("h", handle)]
        if let before { query.append(("before", before)) }
        return try await get("api/app/v1/inbox/thread", encodedQuery: query)
    }

    /// Queues a text from this line with optional files. The line's Mac bridge
    /// picks the pending row up on its next poll (about ten seconds); no
    /// cold-outreach pacing applies to a text Lukas wrote himself.
    ///
    /// `parts` sends several texts in order as one outbox row; a single part is
    /// sent as `text` so older servers still take it.
    ///
    /// The server requires text whenever files are attached (the bridge can't
    /// send a message of nothing but files), and caps a request at 5 files and
    /// Vercel's ~4.5 MB body — hence `ConversationRouter.prepareAttachments`.
    /// `callerRecords`: true from the LeadFinder compose sheet, whose caller
    /// books the send itself once it reports `.sent` (like after the Messages
    /// sheet), so the server doesn't log it a second time.
    func sendInboxText(
        line: String,
        handle: String,
        text: String,
        attachments: [UploadAttachment]? = nil,
        callerRecords: Bool = false
    ) async throws {
        try await sendInboxText(
            line: line,
            handle: handle,
            parts: [text],
            attachments: attachments,
            callerRecords: callerRecords
        )
    }

    /// The same, for a template's full list of texts: one `/inbox/send` with
    /// `parts`, each text its own message. Blank parts are dropped.
    func sendInboxText(
        line: String,
        handle: String,
        parts: [String],
        attachments: [UploadAttachment]? = nil,
        callerRecords: Bool = false
    ) async throws {
        struct Body: Encodable, Sendable {
            let line: String
            let handle: String
            let text: String?
            let parts: [String]?
            let attachments: [UploadAttachment]?
            let callerRecords: Bool
        }
        let texts = parts.compactMap(\.nilIfBlank)
        let files = (attachments?.isEmpty ?? true) ? nil : attachments
        _ = try await send(
            "POST",
            "api/app/v1/inbox/send",
            body: Body(
                line: line,
                handle: handle,
                text: texts.count == 1 ? texts[0] : nil,
                parts: texts.count > 1 ? texts : nil,
                attachments: files,
                callerRecords: callerRecords
            ),
            as: OK.self
        )
    }

    /// Sends one of the thread's quick actions. **An email action sends real
    /// email** — call it only from the confirm button. A text or the portfolio
    /// link only queues an outbox row; the bridge sends it on its next poll.
    ///
    /// `presetId` must be one of `InboxThread.replyTools.quickActions`;
    /// `email` overrides the address on file and is only used by an email
    /// action.
    @discardableResult
    func sendInboxQuickAction(line: String, handle: String, presetId: String, email: String? = nil) async throws -> InboxQuickActionSend {
        struct Body: Encodable, Sendable {
            let line: String
            let handle: String
            let presetId: String
            let email: String?
        }
        return try await send(
            "POST",
            "api/app/v1/inbox/quick-action",
            body: Body(line: line, handle: handle, presetId: presetId, email: email),
            as: InboxQuickActionSend.self
        )
    }

    /// Opening a conversation clears its unread count.
    func markInboxSeen(line: String, handle: String) async throws {
        struct Body: Encodable, Sendable {
            let line: String
            let handle: String
        }
        _ = try await send("POST", "api/app/v1/inbox/seen", body: Body(line: line, handle: handle), as: OK.self)
    }

    // MARK: - Auto replies

    /// The conversation's auto-reply run, if one is awaiting approval, flagged
    /// or shadow; nil otherwise.
    func inboxAutoReply(line: String, handle: String) async throws -> InboxAutoReply.Run? {
        let res: InboxAutoReply = try await get("api/app/v1/inbox/auto-reply", encodedQuery: [("line", line), ("h", handle)])
        return res.run
    }

    /// Approves an awaiting-approval run: the server schedules it inside the
    /// line's send window and the bridge sends it. Only for the Approve button.
    func approveAutoReply(runId: String) async throws {
        struct Body: Encodable, Sendable { let runId: String }
        _ = try await send("POST", "api/app/v1/inbox/auto-reply/approve", body: Body(runId: runId), as: OK.self)
    }

    /// Cancels an awaiting-approval, scheduled or flagged run. Sends nothing.
    func dismissAutoReply(runId: String) async throws {
        struct Body: Encodable, Sendable { let runId: String }
        _ = try await send("POST", "api/app/v1/inbox/auto-reply/dismiss", body: Body(runId: runId), as: OK.self)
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
