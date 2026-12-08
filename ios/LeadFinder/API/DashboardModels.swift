import Foundation

/// GET /api/app/v1/dashboard: the new Home's Markets card. One row per market,
/// automated ones first (the server's order).
struct DashboardResponse: Codable, Sendable {
    /// How many settled texts each reply rate is taken over ("last 100").
    var replySample: Int
    /// How long a text has to sit before it counts as settled.
    var replySettleHours: Int?
    var markets: [Market]

    struct Market: Codable, Sendable, Identifiable {
        var key: String
        var label: String
        var textsSent: Int
        var replyRate: ReplyRate
        var replyRateWeekAgo: ReplyRate?
        /// The automated-texting status (same shape as GET auto-outreach), or
        /// nil for a market texted by hand.
        var auto: AutoOutreachStatus?

        var id: String { key }
        var isAutomated: Bool { auto != nil }

        /// Percentage points between now and a week ago, rounded; nil when
        /// either rate is unknown.
        var replyDeltaPoints: Int? {
            guard let now = replyRate.rate, let then = replyRateWeekAgo?.rate else { return nil }
            return Int(((now - then) * 100).rounded())
        }
    }

    struct ReplyRate: Codable, Sendable {
        var texts: Int
        var replied: Int
        /// 0...1; nil with no settled texts.
        var rate: Double?
    }
}
