import Foundation

// Wire types for the iMessage inbox and the automated-outreach panel:
// src/app/api/app/v1/inbox/**, src/app/api/app/v1/auto-outreach/*, and the
// server types behind them (src/lib/imessageInbox.ts,
// src/lib/autoOutreach/status.ts, src/lib/autoOutreach/pick.ts).
//
// Dates stay ISO-8601 strings, as everywhere else in the app: the server sends
// JS Dates through NextResponse.json, with or without fractional seconds, and
// DateFormatting.parse reads both. Nothing here re-derives a day from a `Date`.
//
// Server enums (`state`, `direction`, `kind`, `badge`, `status`) are decoded as
// plain Strings with a small enum beside them: a value this build has never
// heard of has to decode, not throw.

// MARK: - GET auto-outreach?market=

/// One market's automation panel: its iMessage line (nil = the market isn't
/// automated), today's cold-text count and cap, why it isn't sending right
/// now, and the leads that would go out next.
struct AutoOutreachStatus: Codable, Sendable {
    struct Line: Codable, Sendable, Identifiable {
        var id: String
        var phone: String
        /// The line's own name ("Sacramento"), if it has one.
        var label: String?
        /// The switch. Off is why nothing goes out, whatever the other fields say.
        var autoSend: Bool
        /// Set when the server stopped sending on its own ("Bridge offline",
        /// "Send failed twice"). Cleared with Resume, not by toggling the switch.
        var pausedReason: String?
        /// A bridge checked in within the last three minutes.
        var online: Bool
        var lastSeenAt: String?

        var displayName: String { label?.nilIfBlank ?? phone }
    }

    /// Why a cold text isn't going out: "off", "paused", "outside_window",
    /// "cap_reached", "waiting_gap" or "due" (it is).
    enum State: String, Sendable {
        case off
        case paused
        case outsideWindow = "outside_window"
        case capReached = "cap_reached"
        case waitingGap = "waiting_gap"
        case due
    }

    /// One lead the automation would text, in board order (Photo, Video,
    /// Backup, with a newly licensed agent every third slot).
    struct QueueEntry: Codable, Sendable, Identifiable, Hashable {
        /// "listing" or "new_agent".
        var kind: String
        var agentId: String
        var agentName: String
        var phone: String
        var listingId: String?
        var address: String?
        var city: String?
        var price: Int?
        var photo: String?
        /// "Photo", "Video", "Backup", "Near shoot" or "New agent".
        var badge: String
        var score: Int?

        /// The queue holds one entry per agent and per phone, so the agent is
        /// the identity; a listing entry also carries its listing id.
        var id: String { listingId ?? agentId }

        var isNewAgent: Bool { kind == "new_agent" }

        var displayName: String { agentName.nilIfBlank ?? formattedHandle(phone) }

        var addressLine: String {
            [address, city].compactMap { $0?.nilIfBlank }.joined(separator: ", ")
        }

        var priceLine: String? {
            guard let price else { return nil }
            return "$" + price.formatted(.number.grouping(.automatic))
        }
    }

    /// Nil when the market has no automated line: show the normal Leads sections.
    var line: Line?
    /// Cold texts with status "sent" since local midnight.
    var sentToday: Int
    /// Today's allowance under the ramp; nil when the market has no line.
    var cap: Int?
    /// Raw, so a state this build doesn't know decodes. Read `phase`.
    var state: String
    /// The end of the current gap, while waiting on one.
    var nextSendAt: String?
    /// When a send window next opens, for "Sending tomorrow at 9:00 AM".
    var nextWindowStart: String?
    /// Up to 40 leads.
    var queue: [QueueEntry]

    /// Nil when the server sent a state this build doesn't know yet.
    var phase: State? { State(rawValue: state) }

    /// A line is configured for this market, so the panel's switch applies.
    var isAutomated: Bool { line != nil }

    /// Today's sends as a share of the cap, 0...1. Nil with no cap (or a cap of 0).
    var progress: Double? {
        guard let cap, cap > 0 else { return nil }
        return min(1, Double(sentToday) / Double(cap))
    }

    /// "12 of 15 sent today", or "12 sent today" without a cap.
    var sentLine: String {
        guard let cap else { return "\(sentToday) sent today" }
        return "\(sentToday) of \(cap) sent today"
    }

    /// The panel's one-line answer to "what happens next?".
    ///
    /// Window times are read in America/Los_Angeles, the time zone the lines
    /// text in (the server's default; "9am" has to mean 9am where the Mac is).
    func statusLine(now: Date = Date()) -> String {
        guard let line else { return "Automatic texting is off" }
        if !line.autoSend || phase == .off { return "Automatic texting is off" }
        if let reason = line.pausedReason?.nilIfBlank { return "Paused: \(reason)" }

        switch phase {
        case .due:
            return queue.isEmpty ? "Waiting for a lead that fits" : "Sending now"

        case .waitingGap:
            guard let next = DateFormatting.parse(nextSendAt) else { return "Waiting for the next gap" }
            let seconds = max(0, Int(next.timeIntervalSince(now).rounded(.down)))
            return "Next text in \(seconds / 60):" + String(format: "%02d", seconds % 60)

        case .capReached:
            return "Done for today — \(sentLine)"

        case .outsideWindow, .none:
            guard let start = DateFormatting.parse(nextWindowStart) else { return "Waiting to send" }
            return "Sending \(Self.dayPhrase(start, now: now)) at \(Self.clock(start))"

        case .paused:
            return "Paused"

        case .off:
            return "Automatic texting is off"
        }
    }

    // MARK: Window formatting

    /// The line's time zone: the server defaults `imessage_lines.time_zone` to
    /// Pacific, and the send window ("9:00") is a wall clock there.
    private static let pacific = TimeZone(identifier: "America/Los_Angeles") ?? .current

    private static let weekdayName: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = pacific
        formatter.dateFormat = "EEEE"
        return formatter
    }()

    private static let monthDay: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = pacific
        formatter.dateFormat = "MMM d"
        return formatter
    }()

    private static let clockTime: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = pacific
        formatter.dateFormat = "h:mm a"
        return formatter
    }()

    private static func clock(_ date: Date) -> String { clockTime.string(from: date) }

    /// "today", "tomorrow", "Monday" inside the next week, else "Nov 24".
    private static func dayPhrase(_ date: Date, now: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = pacific
        let start = calendar.startOfDay(for: now)
        let target = calendar.startOfDay(for: date)
        if calendar.isDate(target, inSameDayAs: start) { return "today" }
        if calendar.isDate(target, inSameDayAs: calendar.date(byAdding: .day, value: 1, to: start) ?? start) {
            return "tomorrow"
        }
        let days = calendar.dateComponents([.day], from: start, to: target).day ?? 0
        if days > 1, days < 7 { return weekdayName.string(from: date) }
        return monthDay.string(from: date)
    }
}

// MARK: - GET inbox

/// The inbox's two lists: conversations with at least one reply, and the
/// "cold" ones (texted, never heard back) as previews only.
struct InboxConversations: Codable, Sendable {
    struct Cold: Codable, Sendable {
        /// Every cold conversation on file, though only `recent` is sent.
        var count: Int
        /// The newest 50.
        var recent: [ColdConversation]
    }

    /// One (line, handle) with at least one inbound message.
    struct Conversation: Codable, Sendable, Identifiable {
        var lineId: String
        var linePhone: String
        var handle: String
        var agentId: String?
        var agentName: String?
        var lastAt: String
        /// First 80 characters of the newest message.
        var lastBody: String?
        /// "in" or "out": who sent the newest message.
        var lastDirection: String
        /// Inbound messages nobody has opened.
        var unread: Int

        var id: String { "\(lineId)/\(handle)" }

        var displayName: String { agentName?.nilIfBlank ?? formattedHandle(handle) }
        var preview: String { lastBody?.nilIfBlank ?? "No text" }
        var sentLast: Bool { lastDirection == "out" }
        var lastDate: Date? { DateFormatting.parse(lastAt) }
    }

    /// One conversation that never had an inbound message: the automated
    /// texts and one-off sends that went unanswered.
    struct ColdConversation: Codable, Sendable, Identifiable {
        /// Present so a cold row can open its thread even when /inbox isn't line-filtered.
        var lineId: String
        var linePhone: String
        var handle: String
        var agentId: String?
        var agentName: String?
        var lastSentAt: String
        var lastBody: String?

        var id: String { "\(lineId)/\(handle)" }

        var displayName: String { agentName?.nilIfBlank ?? formattedHandle(handle) }
        var preview: String { lastBody?.nilIfBlank ?? "No reply" }
        var lastDate: Date? { DateFormatting.parse(lastSentAt) }
    }

    var cold: Cold
    /// Newest first.
    var conversations: [Conversation]

    var totalUnread: Int { conversations.reduce(0) { $0 + $1.unread } }
}

// MARK: - GET inbox/thread

/// One conversation, oldest → newest, at most 100 messages, plus the manual
/// texts still waiting for the line's bridge as pending bubbles.
struct InboxThread: Codable, Sendable {
    var lineId: String
    var linePhone: String
    var handle: String
    var messages: [ThreadBubble]
    var agent: ThreadAgent?

    /// The next text is still waiting to go out.
    var hasPending: Bool { messages.contains(where: \.pending) }
}

struct ThreadBubble: Codable, Sendable, Identifiable {
    /// Who sent an outbound bubble: the automation (with the template and the
    /// variant it rendered) or Lukas from the inbox. Absent for texts typed on
    /// the line's iPhone and for inbound bubbles.
    struct SentBy: Codable, Sendable {
        /// "auto" or "inbox".
        var kind: String
        var template: String?
        var variant: String?

        var isAuto: Bool { kind == "auto" }
    }

    var id: String
    /// "in" or "out".
    var direction: String
    /// U+FFFC (the attachment placeholder) is already stripped by the server.
    var body: String?
    var sentAt: String
    var deliveredAt: String?
    /// chat.db's error code on a stored row; 0 on a pending bubble.
    var error: Int
    var hasAttachments: Bool
    /// Still in the outbox: nobody knows yet whether it went out.
    var pending: Bool
    /// A pending bubble's outbox status: "pending", "sending" or "failed".
    var status: String?
    /// The outbox row's error text when a pending bubble failed.
    var sendError: String?
    var sentBy: SentBy?

    var isInbound: Bool { direction == "in" }

    /// Sending (or waiting) — not yet a delivered message.
    var isWaiting: Bool { pending && status != "failed" }

    /// The outbox gave up. `sendError` says why.
    var didFail: Bool { pending && status == "failed" }

    var sentDate: Date? { DateFormatting.parse(sentAt) }

    var displayBody: String {
        if let body = body?.nilIfBlank { return body }
        return hasAttachments ? "Sent an attachment" : "(no text)"
    }

    /// A bubble to show before the server has answered: the same shape the
    /// server sends for an outbox row it hasn't seen delivered yet.
    static func optimistic(_ text: String, at date: Date = Date()) -> ThreadBubble {
        ThreadBubble(
            id: "optimistic-\(UUID().uuidString)",
            direction: "out",
            body: text,
            sentAt: date.formatted(.iso8601),
            deliveredAt: nil,
            error: 0,
            hasAttachments: false,
            pending: true,
            status: "pending",
            sendError: nil,
            sentBy: SentBy(kind: "inbox", template: nil, variant: nil)
        )
    }
}

struct ThreadAgent: Codable, Sendable, Identifiable {
    var id: String
    var name: String?
    var brokerage: String?
    var relationshipStatus: String?

    var displayName: String { name?.nilIfBlank ?? "Unknown agent" }
}

// MARK: - Shared

/// "+15551234567" as "(555) 123-4567" for a row's title; an email handle and
/// anything unparseable are shown as they came.
func formattedHandle(_ handle: String) -> String {
    guard !handle.contains("@") else { return handle }
    let digits = handle.filter(\.isNumber)
    let ten = digits.count == 11 && digits.hasPrefix("1") ? String(digits.dropFirst()) : digits
    guard ten.count == 10 else { return handle }
    let area = ten.prefix(3)
    let middle = ten.dropFirst(3).prefix(3)
    let last = ten.suffix(4)
    return "(\(area)) \(middle)-\(last)"
}
