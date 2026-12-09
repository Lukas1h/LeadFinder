import Foundation

/// Result of one refresh: where the bytes came from, and how fresh they are.
struct Fetched<T: Sendable>: Sendable {
    let value: T
    let fetchedAt: Date
    let fromNetwork: Bool
}

actor APIClient {
    static let shared = APIClient()

    private let cache: CacheStore
    private let session: URLSession
    let decoder = JSONDecoder()

    init(cache: CacheStore = CacheStore()) {
        self.cache = cache

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        // The plan's whole premise: cached JSON first, refresh in the background.
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = true
        session = URLSession(configuration: config)
    }

    // MARK: - Reads

    /// Cached-then-network read. Returns the cache immediately when it has
    /// something, so a screen can paint without waiting for the network; a
    /// background refresh overwrites it when it lands.
    func cached<T: Decodable & Sendable>(_ path: String, key: CacheKey, as type: T.Type) async throws -> Fetched<T>? {
        guard let entry = await cache.entry(for: key),
              let value = try? decoder.decode(T.self, from: entry.data)
        else { return nil }
        return Fetched(value: value, fetchedAt: entry.fetchedAt, fromNetwork: false)
    }

    /// Network read with ETag revalidation. A 304 means nothing changed, so the
    /// cached copy stays and its fetch date rolls forward.
    func refresh<T: Decodable & Sendable>(_ path: String, key: CacheKey, as type: T.Type) async throws -> Fetched<T> {
        guard let base = AppConfig.baseURL else { throw APIError.notConfigured }
        guard let secret = AppConfig.apiSecret else { throw APIError.notConfigured }

        var request = URLRequest(url: Self.url(base, path))
        request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        // `/agents` is 2.5 MB; the ETag keeps repeat syncs at a few hundred bytes.
        let cachedEtag = await cache.entry(for: key)?.etag
        if let cachedEtag { request.setValue(cachedEtag, forHTTPHeaderField: "If-None-Match") }

        let (data, response) = try await send(request)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.http(-1, "No response")
        }

        if http.statusCode == 304, let entry = await cache.entry(for: key),
           let value = try? decoder.decode(T.self, from: entry.data) {
            return Fetched(value: value, fetchedAt: Date(), fromNetwork: true)
        }
        if http.statusCode == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw APIError.http(http.statusCode, message(from: data))
        }

        do {
            let value = try decoder.decode(T.self, from: data)
            await cache.write(data, etag: http.value(forHTTPHeaderField: "ETag"), for: key)
            return Fetched(value: value, fetchedAt: Date(), fromNetwork: true)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch let error as URLError where error.code == .notConnectedToInternet {
            throw APIError.http(0, "No connection")
        }
    }

    private func message(from data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = object["error"] as? String
        else { return nil }
        return error
    }

        /// One agent with their timeline, open listings and bookings — what the
    /// agent detail screen shows.
    func agentDetail(_ id: String) async throws -> AgentDetailResponse {
        try await read("api/app/v1/agents/\(id)")
    }

    /// The message history filtered to people matching `query` by name or
    /// phone digits, over all time (GET /messages/search). At most 100, newest first.
    func searchMessages(_ query: String) async throws -> [MessagesResponse.Send] {
        let response: MessageSearchResponse = try await read(
            "api/app/v1/messages/search",
            query: [URLQueryItem(name: "q", value: query)]
        )
        return response.sends
    }

    /// One message in full: the text as it reads for this agent and listing.
    func messageDetail(_ id: String) async throws -> MessageDetailResponse {
        try await read("api/app/v1/messages/\(id)")
    }

    /// Who a number belongs to and which market they're in, for the composer's
    /// "not this phone's market" check (GET /agents/by-phone). Formatting is
    /// the server's problem: it matches on the last ten digits.
    func marketForPhone(_ phone: String) async throws -> PhoneMarketResponse {
        try await read(
            "api/app/v1/agents/by-phone",
            query: [URLQueryItem(name: "phone", value: phone)]
        )
    }

    // MARK: - Writes

    // MARK: - Contacting a lead

    /// The presets the web's send dialog offers for this listing, plus the
    /// "AI Draft" placeholder that POST /listings/:id/ai-draft fills in.
    func messageOptions(listingId: String, type: String) async throws -> MessageOptionsResponse {
        try await read(
            "api/app/v1/listings/\(listingId)/message-options",
            query: [URLQueryItem(name: "type", value: type)]
        )
    }

    /// The contact sheet's templates for a lead: a listing's, or an agent-only
    /// lead's (GET /agents/:id/message-options: that section's templates, then Blank).
    func messageOptions(target: LeadTarget, type: String) async throws -> MessageOptionsResponse {
        switch target {
        case .listing(let id):
            return try await messageOptions(listingId: id, type: type)
        case .agent(let id):
            return try await read("api/app/v1/agents/\(id)/message-options")
        }
    }

    /// Records that a lead's text went out, with the template and the words
    /// sent. Called **only** when the Messages sheet reports `.sent`.
    func confirmTextSent(target: LeadTarget, type: String, presetId: String, variantId: String, text: String) async throws {
        switch target {
        case .listing(let id):
            try await confirmTextSent(listingId: id, type: type, presetId: presetId, variantId: variantId, text: text)
        case .agent(let id):
            struct Body: Encodable, Sendable {
                let presetId: String
                let variantId: String
                let text: String
            }
            struct OK: Decodable, Sendable { let ok: Bool }
            _ = try await send(
                "POST",
                "api/app/v1/agents/\(id)/texts",
                body: Body(presetId: presetId, variantId: variantId, text: text),
                as: OK.self
            )
        }
    }

    /// Asks Gemini for a one-off message for this listing.
    /// The server answers `{ option }`, the drafted AI preset.
    func aiDraft(listingId: String, type: String, instruction: String?) async throws -> MessageOption {
        struct Body: Encodable, Sendable {
            let type: String
            let instruction: String?
        }
        struct Response: Decodable, Sendable { let option: MessageOption }
        return try await send(
            "POST",
            "api/app/v1/listings/\(listingId)/ai-draft",
            body: Body(type: type, instruction: instruction),
            as: Response.self
        ).option
    }

    /// Records that the text went out. Called **only** when the Messages sheet
    /// reports `.sent` — the native composer reports back, so unlike the web
    /// there is no "did you send it?" prompt to answer afterwards.
    func confirmTextSent(listingId: String, type: String, presetId: String, variantId: String, text: String) async throws {
        struct Body: Encodable, Sendable {
            let type: String
            let presetId: String
            let variantId: String
            let text: String
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "POST",
            "api/app/v1/listings/\(listingId)/texts",
            body: Body(type: type, presetId: presetId, variantId: variantId, text: text),
            as: OK.self
        )
    }

    /// Records a text sent to an agent directly, with no listing behind it.
    /// Called only when the Messages sheet reports `.sent`.
    ///
    /// `followUpFeed` is the Follow up tab it was started from, for that
    /// feed's reply rate (the web's `startPendingInteraction`).
    func confirmAgentTextSent(agentId: String, followUpFeed: String? = nil) async throws {
        struct Body: Encodable, Sendable { let followUpFeed: String? }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/agents/\(agentId)/texts", body: Body(followUpFeed: followUpFeed), as: OK.self)
    }

    /// Records the text behind a "Newly licensed" card: one send for the
    /// template variant, with no listing. Called only when the Messages sheet
    /// reports `.sent`.
    func confirmNewAgentTextSent(agentId: String, variantId: String?) async throws {
        struct Body: Encodable, Sendable { let newAgentVariantId: String? }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "POST",
            "api/app/v1/agents/\(agentId)/texts",
            body: Body(newAgentVariantId: variantId),
            as: OK.self
        )
    }

    /// Pass on a "Newly licensed" card: takes the agent off the section until
    /// they're texted. Contacts nobody.
    func passNewAgent(agentId: String) async throws {
        struct Body: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/agents/\(agentId)/new-agent-pass", body: Body(), as: OK.self)
    }

    /// "Not now" on a Follow up card: takes the agent off Follow up for 7, 14
    /// or 28 days, the web's snooze. Something new from them (a listing, a
    /// sale) still brings them back sooner. Contacts nobody.
    /// Pass on a Follow up card: off that feed only (with a listing, just
    /// that listing in it). Nobody is contacted.
    func passFollowUp(agentId: String, feed: String, listingId: String?) async throws {
        struct Body: Encodable, Sendable { let agentId: String; let feed: String; let listingId: String? }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/follow-up/pass", body: Body(agentId: agentId, feed: feed, listingId: listingId), as: OK.self)
    }

    func snoozeFollowUp(agentId: String, days: Int) async throws {
        struct Body: Encodable, Sendable { let days: Int }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/agents/\(agentId)/snooze", body: Body(days: days), as: OK.self)
    }

    /// Logs a call, text or email that happened outside the app — the web's
    /// Add interaction dialog.
    func logInteraction(
        agentId: String,
        channel: String,
        direction: String,
        outcome: String?,
        note: String?,
        occurredAt: Date,
        followUpFeed: String? = nil
    ) async throws {
        struct Body: Encodable, Sendable {
            let channel: String
            let direction: String
            let outcome: String?
            let note: String?
            let occurredAt: String
            let followUpFeed: String?
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "POST",
            "api/app/v1/agents/\(agentId)/interactions",
            body: Body(
                channel: channel,
                direction: direction,
                outcome: outcome,
                note: note,
                occurredAt: occurredAt.formatted(.iso8601),
                followUpFeed: followUpFeed
            ),
            as: OK.self
        )
    }

    /// Save or Pass. Pass takes every listing in the group so dropping a card
    /// drops the whole agent group, as the web's "Pass all N" does.
    func setListingStatus(listingIds: [String], status: String) async throws {
        struct Body: Encodable, Sendable {
            let listingIds: [String]
            let status: String
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/listings/status", body: Body(listingIds: listingIds, status: status), as: OK.self)
    }

    /// Records how a message went: "keep_in_touch" or "declined". This is the
    /// web's `markSendReply`, which writes an interaction and moves the agent's
    /// and listing's status. **It sends nothing**; `sendQuickActionEmail` is the send.
    func recordMessageReply(id: String, outcome: String) async throws {
        struct Body: Encodable, Sendable { let outcome: String }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/messages/\(id)/reply", body: Body(outcome: outcome), as: OK.self)
    }

    // MARK: - Quick actions

    /// An email quick action: **a real send**, so the only caller is the
    /// email sheet's Send button. A given `email` is saved to the agent
    /// (replacing the one on file). Returns the server's note, if any.
    func sendQuickActionEmail(messageId: String, presetId: String, email: String?, portfolioLinkId: String? = nil, variantId: String? = nil) async throws -> String? {
        struct Body: Encodable, Sendable { let email: String?; let portfolioLinkId: String?; let variantId: String? }
        struct Result: Decodable, Sendable { let note: String? }
        return try await send(
            "POST",
            "api/app/v1/messages/\(messageId)/quick-actions/\(presetId)",
            body: Body(email: email, portfolioLinkId: portfolioLinkId, variantId: variantId),
            as: Result.self
        ).note
    }

    struct QuickActionEmailPreview: Decodable, Sendable {
        var to: String
        var subject: String
        var body: String
        var variantId: String
        var attachments: [String]
        var inlinePhotos: Int
    }

    /// Renders an email quick action exactly as it would go. **Sends and
    /// makes nothing.**
    func previewQuickActionEmail(messageId: String, presetId: String, email: String?, portfolioLinkId: String?) async throws -> QuickActionEmailPreview {
        struct Body: Encodable, Sendable { let email: String?; let portfolioLinkId: String? }
        return try await send(
            "POST",
            "api/app/v1/messages/\(messageId)/quick-actions/\(presetId)/preview",
            body: Body(email: email, portfolioLinkId: portfolioLinkId),
            as: QuickActionEmailPreview.self
        )
    }

    /// Records a text quick action. **It sends nothing**: called only when the
    /// Messages sheet reports `.sent`.
    func recordQuickActionText(messageId: String, presetId: String, variantId: String) async throws {
        struct Body: Encodable, Sendable { let variantId: String }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "POST",
            "api/app/v1/messages/\(messageId)/quick-actions/\(presetId)",
            body: Body(variantId: variantId),
            as: OK.self
        )
    }

    // MARK: - Templates

    /// Every template that isn't archived, with its variants and attachments.
    func presets() async throws -> [PresetSummary] {
        let response: PresetsResponse = try await read("api/app/v1/presets")
        return response.presets
    }

    /// Only the fields set are changed. `quickActionPresetIds` is the whole
    /// ordered list.
    struct PresetPatch: Encodable, Sendable {
        var name: String?
        var enabled: Bool?
        var quickActionPresetIds: [String]?
    }

    func patchPreset(id: String, _ patch: PresetPatch) async throws -> PresetSummary {
        struct Response: Decodable, Sendable { let preset: PresetSummary }
        return try await send("PATCH", "api/app/v1/presets/\(id)", body: patch, as: Response.self).preset
    }

    /// A variant's wording: `body` is the first text, `moreMessages` the ones
    /// sent after it, each its own message.
    func createVariant(presetId: String, label: String, body: String, moreMessages: [String]?, subject: String?) async throws {
        struct Body: Encodable, Sendable {
            let label: String
            let body: String
            let moreMessages: [String]?
            let subject: String?
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "POST",
            "api/app/v1/presets/\(presetId)/variants",
            body: Body(label: label, body: body, moreMessages: moreMessages, subject: subject),
            as: OK.self
        )
    }

    /// A variant's wording, all of it, and whether it's in the rotation.
    func updateVariant(id: String, label: String, body: String, moreMessages: [String]?, subject: String?, enabled: Bool) async throws {
        struct Body: Encodable, Sendable {
            let label: String
            let body: String
            let moreMessages: [String]?
            let subject: String?
            let enabled: Bool
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "PATCH",
            "api/app/v1/presets/variants/\(id)",
            body: Body(label: label, body: body, moreMessages: moreMessages, subject: subject, enabled: enabled),
            as: OK.self
        )
    }

    /// Attaches a file to a template. The body is the file itself; 4 MB at most.
    /// Returns the template's attachments afterwards.
    func uploadAttachment(presetId: String, data: Data, contentType: String, filename: String) async throws -> [PresetAttachment] {
        struct Response: Decodable, Sendable { let attachments: [PresetAttachment] }
        var request = try await authorizedRequest("api/app/v1/presets/\(presetId)/attachments")
        request.httpMethod = "POST"
        request.httpBody = data
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        // Headers are ASCII; the server decodes this with decodeURIComponent.
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        request.setValue(
            filename.addingPercentEncoding(withAllowedCharacters: allowed) ?? "file",
            forHTTPHeaderField: "X-Filename"
        )
        let bytes = try await checked(request)
        do {
            return try decoder.decode(Response.self, from: bytes).attachments
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }

    func deleteAttachment(presetId: String, attachmentId: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "DELETE",
            "api/app/v1/presets/\(presetId)/attachments/\(attachmentId)",
            body: Empty?.none,
            as: OK.self
        )
    }

    /// One attachment's bytes. An attachment never changes once uploaded, so
    /// it's kept on disk by id and only downloaded the first time.
    func attachmentData(presetId: String, attachmentId: String) async throws -> Data {
        let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("preset-attachments", isDirectory: true)
        let file = folder.appendingPathComponent(attachmentId)
        if let data = try? Data(contentsOf: file), !data.isEmpty { return data }

        var request = try await authorizedRequest("api/app/v1/presets/\(presetId)/attachments/\(attachmentId)")
        request.setValue("*/*", forHTTPHeaderField: "Accept")
        let data = try await checked(request)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? data.write(to: file, options: .atomic)
        return data
    }

    /// Runs a request and returns the body of a 2xx answer.
    func checked(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await send(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.http(-1, "No response") }
        if http.statusCode == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw APIError.http(http.statusCode, message(from: data))
        }
        return data
    }

    // MARK: - Editing agents

    struct AgentEdit: Encodable, Sendable {
        var name: String
        var phone: String
        var email: String
        var relationshipStatus: String
        var brokerage: String
        var notes: String
        /// The listing averages; nil clears one (sent as null).
        var avgListingsPerYear: Int?
        var avgListingPrice: Int?
        var avgDaysBetweenListings: Int?

        private enum CodingKeys: String, CodingKey {
            case name, phone, email, relationshipStatus, brokerage, notes
            case avgListingsPerYear, avgListingPrice, avgDaysBetweenListings
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(name, forKey: .name)
            try c.encode(phone, forKey: .phone)
            try c.encode(email, forKey: .email)
            try c.encode(relationshipStatus, forKey: .relationshipStatus)
            try c.encode(brokerage, forKey: .brokerage)
            try c.encode(notes, forKey: .notes)
            try c.encode(avgListingsPerYear, forKey: .avgListingsPerYear)
            try c.encode(avgListingPrice, forKey: .avgListingPrice)
            try c.encode(avgDaysBetweenListings, forKey: .avgDaysBetweenListings)
        }
    }

    /// The web's Edit form. The server validates (a phone or an email is
    /// required, formats, "another agent already has this number") and answers
    /// 400 with the reason, which surfaces as the error text.
    func updateAgent(id: String, _ edit: AgentEdit) async throws {
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("PATCH", "api/app/v1/agents/\(id)", body: edit, as: OK.self)
    }

    /// Deletes the agent. Their bookings and past sends stay, unlinked.
    func deleteAgent(id: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("DELETE", "api/app/v1/agents/\(id)", body: Empty?.none, as: OK.self)
    }

    // MARK: - Bookings

    /// Fields left nil are left alone by the server, except `jobDate`, where
    /// nil is sent as null: no date.
    struct BookingEdit: Encodable, Sendable {
        struct Item: Encodable, Sendable {
            var description: String
            var amount: Int
        }

        var address: String?
        var city: String?
        var state: String?
        var contactName: String
        var contactPhone: String
        var jobDate: String?
        var lockboxCode: String
        var notes: String
        var invoiceNote: String
        var lineItems: [Item]
        // No driveHours or additionalCosts: the server ignores them since
        // 2026-10-16 (they come from the job's trips and expenses).
        var editingHours: Double?
        var shootingHours: Double?
        var logisticsHours: Double?
        /// Nil leaves it as is.
        var showcase: Bool? = nil
        /// The date is a placeholder (tentative). Nil leaves it as is.
        var dateTentative: Bool? = nil
        /// Edit only; "" clears it, nil leaves it as is.
        var dropboxFolderLink: String? = nil
        /// Client gallery switches. Nil leaves them as they are.
        var stagingRequestsEnabled: Bool? = nil
        var hidePayOnline: Bool? = nil

        private enum CodingKeys: String, CodingKey {
            case address, city, state, contactName, contactPhone, jobDate, lockboxCode, notes, invoiceNote
            case lineItems, editingHours, shootingHours, logisticsHours, showcase
            case dateTentative, dropboxFolderLink, stagingRequestsEnabled, hidePayOnline
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encodeIfPresent(address, forKey: .address)
            try c.encodeIfPresent(city, forKey: .city)
            try c.encodeIfPresent(state, forKey: .state)
            try c.encode(contactName, forKey: .contactName)
            try c.encode(contactPhone, forKey: .contactPhone)
            if let jobDate {
                try c.encode(jobDate, forKey: .jobDate)
            } else {
                try c.encodeNil(forKey: .jobDate)
            }
            try c.encode(lockboxCode, forKey: .lockboxCode)
            try c.encode(notes, forKey: .notes)
            try c.encode(invoiceNote, forKey: .invoiceNote)
            try c.encode(lineItems, forKey: .lineItems)
            try c.encodeIfPresent(editingHours, forKey: .editingHours)
            try c.encodeIfPresent(shootingHours, forKey: .shootingHours)
            try c.encodeIfPresent(logisticsHours, forKey: .logisticsHours)
            try c.encodeIfPresent(showcase, forKey: .showcase)
            try c.encodeIfPresent(dateTentative, forKey: .dateTentative)
            try c.encodeIfPresent(dropboxFolderLink, forKey: .dropboxFolderLink)
            try c.encodeIfPresent(stagingRequestsEnabled, forKey: .stagingRequestsEnabled)
            try c.encodeIfPresent(hidePayOnline, forKey: .hidePayOnline)
        }
    }

    /// A job with no tracked listing behind it. Needs a city.
    func createBooking(_ edit: BookingEdit) async throws {
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/bookings", body: edit, as: OK.self)
    }

    func updateBooking(id: String, _ edit: BookingEdit) async throws {
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("PATCH", "api/app/v1/bookings/\(id)", body: edit, as: OK.self)
    }

    /// Cancels the job; its line items go with it.
    func deleteBooking(id: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("DELETE", "api/app/v1/bookings/\(id)", body: Empty?.none, as: OK.self)
    }

    /// Moves a booking to a lifecycle stage in one step (the PATCH's `stage`).
    func setBookingStage(id: String, _ stage: BookingStage) async throws {
        struct Body: Encodable, Sendable { let stage: String }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("PATCH", "api/app/v1/bookings/\(id)", body: Body(stage: stage.rawValue), as: OK.self)
    }

    /// The day is settled: tentative → scheduled.
    func confirmBookingDate(id: String) async throws {
        try await setBookingStage(id: id, .scheduled)
    }

    /// Finishes a job. Nil figures are "not recorded". Drive time and costs
    /// aren't sent: they come from the job's trips and expenses.
    func completeBooking(
        id: String,
        editingHours: Double?,
        shootingHours: Double?,
        logisticsHours: Double?
    ) async throws {
        struct Body: Encodable, Sendable {
            let editingHours: Double?
            let shootingHours: Double?
            let logisticsHours: Double?
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send(
            "POST",
            "api/app/v1/bookings/\(id)/complete",
            body: Body(
                editingHours: editingHours,
                shootingHours: shootingHours,
                logisticsHours: logisticsHours
            ),
            as: OK.self
        )
    }

    /// Shot, photos still being edited: the booking moves to Editing.
    func markBookingShot(bookingId: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/bookings/\(bookingId)/shot", body: Empty(), as: OK.self)
    }

    /// The invoice has gone out: the booking waits for payment.
    func markInvoiceSent(bookingId: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/bookings/\(bookingId)/invoice-sent", body: Empty(), as: OK.self)
    }

    /// Steps a booking back one state; the server decides which.
    func reopenBooking(id: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/bookings/\(id)/reopen", body: Empty(), as: OK.self)
    }

    /// Puts a shooter on the job, or changes their pay. An empty `name` takes
    /// the shooter off it. `pay` is sent as null when nil, so a PATCH can clear
    /// it (a field the body leaves out is left alone).
    func setBookingShooter(id: String, name: String, pay: Int?) async throws {
        struct Body: Encodable, Sendable {
            var shooterName: String
            var shooterPay: Int?

            private enum CodingKeys: String, CodingKey {
                case shooterName, shooterPay
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(shooterName, forKey: .shooterName)
                try c.encode(shooterPay, forKey: .shooterPay)
            }
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("PATCH", "api/app/v1/bookings/\(id)", body: Body(shooterName: name, shooterPay: pay), as: OK.self)
    }

    /// Sets the photo editor on a contracted job: `name` ("" clears it) and
    /// `cost` (nil resets to the default, $18 HDR / $0 flambient). Both are
    /// always sent, cost as null when nil, so a PATCH can clear it.
    func setBookingEditor(id: String, name: String, cost: Double?) async throws {
        struct Body: Encodable, Sendable {
            var editorName: String
            var editorCost: Double?
            private enum CodingKeys: String, CodingKey { case editorName, editorCost }
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(editorName, forKey: .editorName)
                try c.encode(editorCost, forKey: .editorCost)
            }
        }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("PATCH", "api/app/v1/bookings/\(id)", body: Body(editorName: name, editorCost: cost), as: OK.self)
    }

    /// Marks the photo editor paid (or unpaid) on a job.
    func setEditorPaid(bookingId: String, paid: Bool) async throws {
        struct Body: Encodable, Sendable { let paid: Bool }
        struct Response: Decodable, Sendable {
            let ok: Bool
            let booking: Booking
        }
        _ = try await send("POST", "api/app/v1/bookings/\(bookingId)/editor-paid", body: Body(paid: paid), as: Response.self)
    }

    /// Past photo editors' names, for the editor sheet's quick picks.
    func editors() async throws -> [String] {
        try await read("api/app/v1/editors")
    }

    /// Marks the shooter paid (or unpaid) on a job.
    func setShooterPaid(bookingId: String, paid: Bool) async throws {
        struct Body: Encodable, Sendable { let paid: Bool }
        struct Response: Decodable, Sendable {
            let ok: Bool
            let booking: Booking
        }
        _ = try await send("POST", "api/app/v1/bookings/\(bookingId)/shooter-paid", body: Body(paid: paid), as: Response.self)
    }

    /// The shooters to pick from on the booking form.
    func shooters() async throws -> [ShooterOption] {
        try await read("api/app/v1/shooters")
    }

    /// One booking, fresh — what the detail screen shows after an edit.
    func bookingDetail(_ id: String) async throws -> Booking {
        struct Response: Decodable, Sendable { let booking: Booking }
        let response: Response = try await read("api/app/v1/bookings/\(id)")
        return response.booking
    }

    /// "Check again" on a booking's drone airspace: re-runs the FAA check now,
    /// even when the address hasn't changed (see AirspaceCheck).
    ///
    /// The server answers `{ summary }` or `{ error }` — a failed lookup comes
    /// back as a 200 with `error`, so both land in the result rather than one
    /// of them throwing.
    struct AirspaceRecheck: Decodable, Sendable {
        var summary: String?
        var error: String?
    }

    func recheckBookingAirspace(bookingId: String) async throws -> AirspaceRecheck {
        struct Empty: Encodable, Sendable {}
        return try await send(
            "POST",
            "api/app/v1/bookings/\(bookingId)/airspace",
            body: Empty(),
            as: AirspaceRecheck.self
        )
    }

    // MARK: - Reminders

    struct ReminderInput: Encodable, Sendable {
        var title: String
        /// "YYYY-MM-DD"
        var date: String
        /// "HH:MM", nil for all day.
        var time: String?
        var durationMinutes: Int?
        var notes: String?
        var agentId: String?
        var bookingId: String?
    }

    func createReminder(_ input: ReminderInput) async throws {
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/reminders", body: input, as: OK.self)
    }

    func updateReminder(id: String, _ input: ReminderInput) async throws {
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("PUT", "api/app/v1/reminders/\(id)", body: input, as: OK.self)
    }

    /// Ticks a reminder off, or puts it back with `done: false`.
    func setReminderDone(id: String, done: Bool) async throws {
        struct Body: Encodable, Sendable { let done: Bool }
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("POST", "api/app/v1/reminders/\(id)/done", body: Body(done: done), as: OK.self)
    }

    func deleteReminder(id: String) async throws {
        struct Empty: Encodable, Sendable {}
        struct OK: Decodable, Sendable { let ok: Bool }
        _ = try await send("DELETE", "api/app/v1/reminders/\(id)", body: Empty?.none, as: OK.self)
    }

    // MARK: - Phase 3+ writes

    /// A single listing with its full photo set, used by the lead detail screen
    /// where the list endpoints' five-photo sample isn't enough.
    func listingDetail(_ id: String) async throws -> ListingDetailResponse {
        try await read("api/app/v1/listings/\(id)")
    }

    /// A plain GET with no cache. For one-off reads behind a screen the user
    /// opened deliberately — caching these would mean a disk entry per listing
    /// or per message the app has ever looked at.
    func read<T: Decodable & Sendable>(_ path: String) async throws -> T {
        try await read(path, query: [])
    }

    /// A cached endpoint's path may carry a query ("api/app/v1/leads?market=portland");
    /// `appendingPathComponent` would percent-encode its "?", so it's split off
    /// and attached as a real query.
    static func url(_ base: URL, _ path: String) -> URL {
        let parts = path.split(separator: "?", maxSplits: 1)
        let url = base.appendingPathComponent(String(parts.first ?? ""))
        guard parts.count == 2, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        components.percentEncodedQuery = String(parts[1])
        return components.url ?? url
    }

    /// `URL.appendingPathComponent` percent-encodes a "?", so a query string has
    /// to be attached as a real query — otherwise "?type=initial_outreach" ends
    /// up as part of the path and the route 404s.
    func read<T: Decodable & Sendable>(_ path: String, query: [URLQueryItem]) async throws -> T {
        let request = try await authorizedRequest(path, query: query)
        let (data, response) = try await send(request)

        guard let http = response as? HTTPURLResponse else { throw APIError.http(-1, "No response") }
        if http.statusCode == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw APIError.http(http.statusCode, message(from: data))
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }

    func authorizedRequest(_ path: String, query: [URLQueryItem] = []) async throws -> URLRequest {
        guard let base = AppConfig.baseURL else { throw APIError.notConfigured }
        guard let secret = AppConfig.apiSecret else { throw APIError.notConfigured }

        let url = query.isEmpty
            ? base.appendingPathComponent(path)
            : base.appendingPathComponent(path).appending(queryItems: query)

        var request = URLRequest(url: url)
        request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }

    /// POST/PATCH/PUT/DELETE. Nothing in Phase 2 sends a text or an email; the
    /// write endpoints used later are the ones in docs/ios-backend-spec.md B5.
    func send<Body: Encodable & Sendable, T: Decodable & Sendable>(
        _ method: String,
        _ path: String,
        body: Body?,
        as type: T.Type
    ) async throws -> T {
        guard let base = AppConfig.baseURL else { throw APIError.notConfigured }
        guard let secret = AppConfig.apiSecret else { throw APIError.notConfigured }

        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = method
        request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = try JSONEncoder().encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let (data, response) = try await send(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.http(-1, "No response") }
        if http.statusCode == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw APIError.http(http.statusCode, message(from: data))
        }
        return try decoder.decode(T.self, from: data)
    }
}