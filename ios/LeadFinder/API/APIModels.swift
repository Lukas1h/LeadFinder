import Foundation

// Wire types for /api/app/v1. They mirror `src/app/api/app/v1/serialize.ts` on
// the server. Phase 2 is read-only, so this covers the GET responses only;
// the write payloads in the spec come with Phase 3.
//
// Everything here is a plain Sendable struct of value types, so decoding a
// 2.5 MB /agents payload off the main actor is safe.

/// The texts to send for one text message, in order.
///
/// Newer servers send the full rendered list (`messages`, first message
/// included, every link split into its own message); older ones only send the
/// body and its second message. Blank entries are dropped either way.
func textMessages(body: String, second: String?, messages: [String]?) -> [String] {
    let list = (messages ?? []).compactMap(\.nilIfBlank)
    if !list.isEmpty { return list }
    return [body, second].compactMap { $0?.nilIfBlank }
}

// MARK: - Shared

struct Agent: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var name: String?
    var phone: String?
    var email: String?
    var relationshipStatus: String?
    var lastContactedAt: String?
    var notes: String?
    var createdAt: String?
    /// The hand-entered brokerage (the edit form's field), not the one derived
    /// from their listings.
    var brokerage: String?
    /// Signals (all optional so older servers still decode): the agent saved
    /// Lukas's contact card; "Listed without you" (listed again N times after
    /// he contacted them, without booking him); portfolio "bounced"/"viewed".
    var savedContactAt: String?
    var relistedAfterContactAt: String?
    var relistedCount: Int?
    var portfolioEngagement: String?
    /// The web's listing averages (hand-entered or from listings): volume per
    /// year, average price in dollars, days between listings. Nil when unknown
    /// or from an older server.
    var avgListingsPerYear: Int?
    var avgListingPrice: Int?
    var avgDaysBetweenListings: Int?

    var displayName: String { name?.nilIfBlank ?? "Unknown agent" }
    var signals: AgentSignals {
        AgentSignals(savedContactAt: savedContactAt, relistedAfterContactAt: relistedAfterContactAt,
                     relistedCount: relistedCount, portfolioEngagement: portfolioEngagement)
    }
}

struct Listing: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var zpid: String?
    var address: String?
    var city: String?
    var state: String?
    var zipcode: String?
    var price: Int?
    var livingArea: Int?
    var homeType: String?
    var listingUrl: String?
    var listedAt: String?
    var foundAt: String?
    var photoCount: Int?
    var isComingSoon: Bool?
    var has3dTour: Bool?
    var priceCutAt: String?
    var priceCutAmount: Int?
    var priceCutCount: Int?
    var originalPrice: Int?
    var resurfacedAt: String?
    var brokerName: String?
    var agentName: String?
    var agentPhone: String?
    var agentId: String?
    var status: String?
    var contactedAt: String?
    var statusChangedAt: String?
    var bookingId: String?
    var followUpAt: String?
    var followUpNote: String?
    var leadSection: String?
    var score: Int?
    var scoreReasoning: String?
    var notes: String?
    var sourceLabel: String?
    var realtorUrl: String?
    var redfinUrl: String?
    var bedrooms: Double?
    var bathrooms: Double?
    /// "~1h 30m drive" from home; nil when the city isn't in the server's table.
    var driveTime: String?
    /// First photo on list endpoints, all of them on detail endpoints.
    var photos: [String]?

    var addressLine: String {
        [address, city].compactMap { $0?.nilIfBlank }.joined(separator: ", ")
    }

    var priceLine: String {
        guard let price else { return "Price unknown" }
        return "$" + price.formatted(.number.grouping(.automatic))
    }

    /// Home type is stored SCREAMING_SNAKE, which reads badly on a phone.
    var homeTypeLabel: String? {
        guard let homeType else { return nil }
        return homeType.split(separator: "_")
            .map { $0.capitalized }
            .joined(separator: " ")
    }
}

struct LeadBadge: Codable, Sendable, Hashable {
    var kind: String
    var label: String
    var detail: String?
}

// MARK: - GET /leads

struct LeadsResponse: Codable, Sendable {
    struct Counts: Codable, Sendable {
        var agents: Int
        var listings: Int
        var queued: Int
    }

    struct Group: Codable, Sendable, Identifiable, Hashable {
        var key: String
        var agent: Agent?
        var agentName: String?
        var agentPhone: String?
        var brokerName: String?
        var contactLine: String?
        /// When this agent was last texted. Separate from contactLine, which
        /// leads with "Never texted ·", a negative the phone has no use for.
        var textedAt: String?
        var knownGroup: String?
        var section: String
        var best: Listing
        var badges: [LeadBadge]
        var others: [Listing]
        /// Every listing in the group, so Pass covers the whole group as on the web.
        var listingIds: [String]

        var id: String { key }

        /// Only what has actually happened, for the card: "Texted Oct 5",
        /// else "Emailed Sep 27", else nothing. Silence is the right way to say
        /// an agent hasn't been contacted — "Never contacted" on every card is
        /// just noise repeated a hundred times.
        var contactSummary: String? {
            if let textedAt, !textedAt.isEmpty {
                return "Texted \(DateFormatting.monthDay.string(from: DateFormatting.parse(textedAt) ?? Date()))"
            }
            if let last = agent?.lastContactedAt.flatMap({ $0.nilIfBlank }),
               let date = DateFormatting.parse(last) {
                return "Emailed \(DateFormatting.monthDay.string(from: date))"
            }
            return nil
        }

        /// The card never shows "New": everything on the Leads page is by
        /// definition a listing he hasn't acted on, so the badge is always true
        /// and carries no information.
        var cardBadges: [LeadBadge] {
            badges.filter { $0.kind != "new" }
        }
    }

    /// A brand-new licensee (CA DRE / OR OREA roster + skip trace), with no
    /// listing: the card is about the person, so it carries the "Newly
    /// licensed" template's text for the one-tap send. Optional on the
    /// response so a board cached before the section existed still decodes.
    struct NewAgentLead: Codable, Sendable, Identifiable, Hashable {
        var agent: Agent
        var licensedOn: String?
        var place: String?
        var market: String
        var presetId: String?
        var variantId: String?
        var text1: String?
        var text2: String?
        /// Chips and facts line, ready to draw ("New license"; "Licensed Nov 24", "Roseville, CA").
        var badges: [LeadBadge]?
        var facts: [String]?

        var id: String { agent.id }
    }

    struct Section: Codable, Sendable, Identifiable {
        var key: String
        var label: String
        var collapsed: Bool
        var groups: [Group]

        var id: String { key }
    }

    /// One tab per market (Local, Regional, Portland) with its open listing
    /// count. Nil from servers older than markets.
    struct Market: Codable, Sendable, Identifiable {
        var key: String
        var label: String
        var count: Int
        /// Brand-new agents (first seen today) in this market. Nil from older servers.
        var newAgents: Int? = nil

        var id: String { key }
    }

    var counts: Counts
    var sections: [Section]
    var markets: [Market]?
    /// Brand-new licensees, shown in their own section above the board.
    /// Nil from servers (and cached boards) older than the section.
    var newAgents: [NewAgentLead]? = nil
}

// MARK: - GET /follow-up

struct FollowUpResponse: Codable, Sendable {
    struct Entry: Codable, Sendable, Identifiable {
        var agent: Agent
        var lastReplyAt: String?

        var id: String { agent.id }
    }

    struct Group: Codable, Sendable, Identifiable {
        var label: String
        var entries: [Entry]

        var id: String { label }
    }

    /// One agent who is due, with the listing the reason is about, if any.
    struct JustListed: Codable, Sendable, Identifiable {
        var agent: Agent
        var lastReplyAt: String?
        var listing: Listing?
        /// Why they're here, in a line: "Just listed Oct 9", "Pending since
        /// Oct 5", "Samples sent Oct 3, no word since".
        var headline: String?
        /// weak_photos, samples, just_listed, news, price_cut or quiet.
        var reason: String?
        /// A text to start from, written by the server for this reason and
        /// agent. Fills Messages; nothing is sent until he sends it.
        var suggestion: String?
        /// Feed items only: a second text to send right after (the template's
        /// second message). Optional: older servers don't send it. Kept for
        /// older servers; `messages` is the full list when it's sent.
        var secondMessage: String?
        /// Feed items only: every text to send, first included, each link its
        /// own message. Optional: older servers only send `secondMessage`.
        var messages: [String]?
        /// Tracked listings, for the card's "12 listings". Optional: a response
        /// cached before the server sent it still decodes.
        var listingCount: Int?
        /// Their usual gap between listings, in days, when it can be worked out.
        var avgDaysBetweenListings: Int?

        var id: String { agent.id }
    }

    /// One tab of the page since 2026-10-21 (`src/app/follow-up/feeds`).
    struct Feed: Codable, Sendable, Identifiable {
        var key: String
        var title: String
        var blurb: String?
        /// How the feed has done lately (server's feeds/stats.ts); nil until anyone's been reached from it.
        var stats: FeedStats?
        var groups: [FeedGroup]
        /// Agents who never replied to his first text (server's `cold`). Missing from older servers.
        var cold: Bool?

        var id: String { key }
        var isCold: Bool { cold ?? false }
        var itemCount: Int { groups.reduce(0) { $0 + $1.items.count } }
    }

    /// Agents reached from a feed in the last `days`, how many replied within
    /// a week, how many were warm then, and how many of those turned
    /// interested since. `warm`/`converted` are optional for older servers.
    struct FeedStats: Codable, Sendable {
        var reached: Int
        var replied: Int
        var warm: Int?
        var converted: Int?
        /// Only the per-feed stats carry it; the Home funnel's followUp row doesn't.
        var days: Int?
    }

    struct FeedGroup: Codable, Sendable, Identifiable {
        var title: String
        var items: [JustListed]
        /// People this fits who heard from him too recently to ask.
        var heldBack: Int?

        var id: String { title }
    }

    /// The day/week counter: texts done against target, and the replies.
    struct Stats: Codable, Sendable {
        struct Count: Codable, Sendable {
            var done: Int
            var replied: Int
            var target: Int
        }

        var today: Count
        var week: Count
    }

    /// One tab per feed, in the web's order. Optional so a response cached
    /// before 2026-10-21 still decodes (and shows the old layout).
    var feeds: [Feed]?
    var stats: Stats?

    /// The page since 2026-10-11: today's few, then everyone else who is due,
    /// strongest reason first. Optional so a response cached from before the
    /// server sent them still decodes, and the sections below are shown instead.
    var today: [JustListed]?
    var later: [JustListed]?
    /// Follow-ups already done today, of `dailyTarget`.
    var doneToday: Int?
    var dailyTarget: Int?

    /// Someone who isn't due yet, and when they will be.
    struct Upcoming: Codable, Sendable, Identifiable {
        var agent: Agent
        /// Nil once only a listing or sale of theirs brings them back.
        var dueAt: String?
        /// Why then: "Last contact Sep 24", "Snoozed".
        var note: String?

        var id: String { agent.id }
    }

    /// Everyone else he knows, soonest first. Optional for cached responses.
    var upcoming: [Upcoming]?

    /// One place he'll be this week, and who there to offer free drone shots.
    struct DroneOfferGroup: Codable, Sendable, Identifiable {
        var title: String
        var items: [JustListed]
        /// People he knows there who heard from him too recently to ask.
        var heldBack: Int?

        var id: String { title }
    }

    /// The free drone shots trial: the page's top section. Optional, and may go away.
    var droneOffers: [DroneOfferGroup]?

    /// Agents with a listing that just went under contract or sold. Optional so
    /// a cached response from before the server sent it still decodes.
    var news: [JustListed]?
    var justListed: [JustListed]
    var groups: [Group]
}

// MARK: - GET /schedule

struct ScheduleResponse: Codable, Sendable {
    /// Reminders and listing follow-ups, the same items as the web Schedule.
    /// Hashable because the Mac shows them in a selectable `List`.
    struct Item: Codable, Sendable, Identifiable, Hashable {
        var key: String
        var kind: String
        var date: String
        var time: String?
        var durationMinutes: Int?
        var title: String
        var subtitle: String?
        var notes: String?
        var agent: Agent?
        var href: String?
        var bookingId: String?
        var done: Bool
        var reminderId: String?
        var listingId: String?
        var listing: Listing?

        var id: String { key }
    }

    var today: String
    var items: [Item]
}

// MARK: - GET /bookings

/// A booking's lifecycle, one state at a time (server's lib/bookingStages.ts):
///
///   tentative → scheduled → editing → invoice_sent → completed
///
/// `completed` means paid; Square sets it, cash and check jobs by hand.
enum BookingStage: String, Codable, CaseIterable, Sendable, Hashable {
    case tentative
    case scheduled
    case editing
    case invoiceSent = "invoice_sent"
    case completed

    var label: String {
        switch self {
        case .tentative: "Tentative"
        case .scheduled: "Scheduled"
        case .editing: "Editing"
        case .invoiceSent: "Invoice sent"
        case .completed: "Completed"
        }
    }

    /// Where it sits in the chain, 0 first.
    var index: Int {
        BookingStage.allCases.firstIndex(of: self) ?? 0
    }

    /// The stage before this one — what "Reopen" goes back to — or nil at the start.
    var previous: BookingStage? {
        let i = index
        return i > 0 ? BookingStage.allCases[i - 1] : nil
    }

    /// Still to shoot.
    var isUpcoming: Bool { self == .tentative || self == .scheduled }
}

struct BookingsResponse: Codable, Sendable {
    /// Everything still to shoot, including the ones with no settled date.
    var upcoming: [Booking]
    /// The part of `upcoming` whose date isn't settled, the one to chase
    /// first on top. Optional: a cached response from before the server sent it.
    var tentative: [Booking]?
    /// The part of `upcoming` whose day is settled, soonest job first. Optional:
    /// a cached response from before the server sent it.
    var scheduled: [Booking]?
    /// Shot, no invoice out yet: the photos are still being edited. Optional:
    /// a cached response from before the server sent it.
    var editing: [Booking]?
    var waitingForPayment: [Booking]
    var completed: [Booking]
}

struct Booking: Codable, Sendable, Identifiable, Hashable {
    struct LineItem: Codable, Sendable, Hashable {
        var description: String
        var amount: Int
    }

    var id: String
    var listingId: String?
    var contactAgentId: String?
    var address: String?
    var city: String?
    var state: String?
    var listing: Listing?
    var jobDate: String?
    /// Booked, but the day isn't settled: `jobDate` is a placeholder or nil.
    var dateTentative: Bool?
    /// Where the booking is: tentative | scheduled | editing | invoice_sent |
    /// completed. Optional so a cache written before the server sent it still
    /// decodes — `currentStage` fills the gap from the timestamps.
    var stage: BookingStage?
    /// When he last reached out to the contact, for chasing a date.
    var contactLastContactedAt: String?
    var lockboxCode: String?
    var notes: String?
    var invoiceNote: String?
    var completedAt: String?
    /// Paid, from the gateway or "Mark paid". Kept in step with `stage`.
    var paidAt: String?
    /// Shot, photos still being edited (the "Editing" section).
    var shotAt: String?
    var invoiceSentAt: String?
    /// Derived on the server since 2026-10-16: the job's share of its trips'
    /// drive time. Not an input any more.
    var driveHours: Double?
    var editingHours: Double?
    var shootingHours: Double?
    var logisticsHours: Double?
    /// Derived on the server: its share of the trips' gas plus its expenses,
    /// whole dollars, so `total − additionalCosts` is the profit. Since
    /// 2026-11-26 it also includes unpaid shooter pay and the editor cost.
    var additionalCosts: Int?
    /// The trips and expenses behind those two, for "Time & money". Missing
    /// from a cache written before 2026-10-16.
    var costs: BookingCosts?
    var createdAt: String
    var contactName: String?
    var contactPhone: String?
    var lineItems: [LineItem]
    var total: Int
    /// Line items minus contractor costs (shooter pay + photo editor) on a
    /// contracted job; equals `total` on Lukas's own shoots. Nil from an
    /// older server/cache.
    var realRevenue: Double?
    var driveTime: String?
    var invoiceNumber: Int?
    var invoicedAt: String?
    var dropboxFolderLink: String?
    var galleryUrl: String?
    var mapsQuery: String?
    /// Whether the drone needs ATC authorization at the address, checked by the
    /// server a few seconds after a booking is saved or its address changes
    /// (`src/lib/airspace.ts`). Nil with no street address, before the first
    /// check, or when the check failed — then `airspaceCheckedAt` is set.
    /// Optional so a response cached before this existed still decodes.
    var airspace: AirspaceCheck?
    var airspaceCheckedAt: String?
    /// The subcontracted photographer on the job, if one shot it. Optional so a
    /// cache written before the server sent it still decodes.
    var shooter: BookingShooter?
    /// A nice shoot he's happy to show other agents: cold follow-ups near it
    /// offer to share pics from it. Optional so an older cache decodes; nil = off.
    var showcase: Bool?

    var isShowcase: Bool { showcase ?? false }
    /// Client gallery switches: the "Request virtual staging" button, and
    /// hiding "Pay online" on the gallery and invoice. Nil from an older cache.
    var stagingRequestsEnabled: Bool?
    var hidePayOnline: Bool?

    var addressLine: String {
        [address, city, state].compactMap { $0?.nilIfBlank }.joined(separator: ", ")
    }
}

/// The shooter (subcontracted photographer) on a booking, as the server sends
/// it with every booking: who, what he pays them, and whether they've been paid.
/// `pay` is whole dollars; `paidAt` is "YYYY-MM-DD" Pacific, nil until paid.
struct BookingShooter: Codable, Sendable, Hashable {
    var id: String
    var name: String
    var pay: Int?
    var paid: Bool
    var paidAt: String?
    /// "hdr" or "flambient". Optional so an older cache decodes.
    var style: String?
    /// The editor cost recorded for this job, else the default ($18 HDR, $0 flambient).
    var editorCost: Double?
    var editorCostIsDefault: Bool?
    /// The photo editor on the job; nil = unnamed ("Photo editor").
    var editorName: String?
    var editorPaid: Bool?
    /// "YYYY-MM-DD" Pacific, nil until the editor is paid.
    var editorPaidAt: String?
}

/// One shooter to pick from the booking form (GET /shooters).
struct ShooterOption: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
}

extension Booking {
    /// The stage to branch on: the server's `stage` when it sent one, else
    /// read off the timestamps, exactly as the app used to before stages
    /// existed (so an old cache still lands in the right section).
    var currentStage: BookingStage {
        if let stage { return stage }
        if completedAt != nil { return .completed }
        if invoiceSentAt != nil { return .invoiceSent }
        if shotAt != nil { return .editing }
        if dateTentative == true { return .tentative }
        return .scheduled
    }

    /// What the job really brought in: line items minus contractor costs on a
    /// contracted job (the server's `realRevenue`), else the line items.
    var revenue: Int { realRevenue.map { Int($0.rounded()) } ?? total }

    /// What was billed (the invoice): its line items. Use for outstanding money.
    var billed: Int { total }

    /// True when real revenue differs from what was billed (a contracted job).
    var isContracted: Bool { revenue != total }
}

/// A shoot's drone airspace, as checked on the server against the FAA's class
/// airspace and UAS facility map layers (`AirspaceCheck` in src/db/schema.ts,
/// written by `checkAirspace` in src/lib/airspace.ts).
///
/// Part 107.41 needs ATC authorization — LAANC, or a DroneZone request where the
/// airport doesn't offer LAANC — to fly in Class B, C, D or a Class E surface
/// area. A Klamath Falls job sat in Class D next to the airport and nobody
/// noticed until he was on site.
struct AirspaceCheck: Codable, Sendable, Hashable {
    /// The surface airspace the spot is in, highest class first.
    struct Layer: Codable, Sendable, Hashable {
        var name: String
        /// "B", "C", "D", or "E2"/"E3"/"E4" for a Class E surface area.
        /// `class` is a Swift keyword, hence the mapping.
        var className: String

        enum CodingKeys: String, CodingKey {
            case name
            case className = "class"
        }
    }

    struct Airport: Codable, Sendable, Hashable {
        var name: String
        var id: String
    }

    /// "uncontrolled" (Class G: fly to 400 ft) or "controlled".
    var status: String
    var airspaces: [Layer]
    /// The facility map's ceiling in feet AGL — the most LAANC can approve here.
    /// 0 means only through DroneZone. Nil outside the facility map's grid.
    var ceilingFt: Double?
    /// Whether the airport takes LAANC requests. Nil outside the grid.
    var laanc: Bool?
    var airport: Airport?
    var lat: Double
    var lng: Double
    /// The street wasn't on the map, so this is the town's centre, not the house.
    var approximate: Bool
    /// The address that was checked, so a later save can tell whether it changed.
    var place: String
    /// The one-line answer, worded by the server so the web and the app agree.
    var summary: String

    /// "Class D airspace" for the booking card, nil when the drone can fly there
    /// freely — the badge the web's `airspaceBadgeLabel` puts on a card.
    var badgeLabel: String? {
        guard status == "controlled" else { return nil }
        guard let cls = airspaces.first?.className else { return "Controlled airspace" }
        return "Class \(cls) airspace"
    }
}

// MARK: - GET /agents

struct AgentsResponse: Codable, Sendable {
    struct Row: Codable, Sendable, Identifiable, Hashable {
        var id: String
        var name: String?
        var phone: String?
        var email: String?
        var relationshipStatus: String?
        var lastContactedAt: String?
        var brokerage: String?
        /// E.164 as a JS number, e.g. 15415551234. Null when the phone isn't
        /// ten digits after stripping a leading 1.
        var callerNumber: Int?
        var callerLabel: String?
        /// Signals (all optional so older servers still decode): the agent saved
        /// Lukas's contact card; "Listed without you" (listed again N times after
        /// he contacted them, without booking him); portfolio "bounced"/"viewed".
        var savedContactAt: String?
        var relistedAfterContactAt: String?
        var relistedCount: Int?
        var portfolioEngagement: String?

        var displayName: String { name?.nilIfBlank ?? "Unknown agent" }
        var signals: AgentSignals {
            AgentSignals(savedContactAt: savedContactAt, relistedAfterContactAt: relistedAfterContactAt,
                         relistedCount: relistedCount, portfolioEngagement: portfolioEngagement)
        }
    }

    var agents: [Row]
}

// MARK: - GET /agents/by-phone
//
// Who a number belongs to and which market they're in, asked before the
// composer opens (TextingLine.swift). Everything is optional: a number with no
// agent row and no market area code answers nulls, which reads as "unknown".

struct PhoneMarketResponse: Codable, Sendable {
    var agentId: String?
    var name: String?
    var market: String?
    var marketLabel: String?
}

// MARK: - GET /listings/:id

struct ListingDetailResponse: Codable, Sendable {
    /// `photos` is the full set here ("all"), unlike the lead cards' sample.
    var listing: Listing
    var agent: Agent?
}

// MARK: - GET /messages
//
// Mirrors the web's /messaging page (MessagingStatsCard + MessageHistoryCard).
// The wording is the web's; only the transport is ours.

struct MessagesResponse: Codable, Sendable {
    struct SendCounts: Codable, Sendable {
        /// All-time.
        var sent: Int
        /// The last 30 days. Computed server-side; not recomputed here.
        var sentRecent: Int
        var replied: Int
        var booked: Int
    }

    struct Template: Codable, Sendable, Identifiable, Hashable {
        var presetId: String
        var name: String
        var channel: String
        var type: String
        var sent: Int
        var replied: Int
        var booked: Int
        var archived: Bool

        var id: String { presetId }
    }

    /// One weekday's sends and replies, Monday first, zero-filled server-side.
    struct DayBucket: Codable, Sendable, Hashable {
        var label: String
        var sent: Int
        var replied: Int
        /// The day's reply rate with the template mix taken out, 0...1: a day
        /// that only looks good because a strong template went out on it lands
        /// back at the average. Nil from a server that doesn't send it yet.
        var adjustedRate: Double?
    }

    struct ByDay: Codable, Sendable {
        var sms: [DayBucket]
        var email: [DayBucket]
    }

    /// The monthly goal worked backwards into this week's work (the web's
    /// GoalProgress, lib/goal.ts).
    struct Goal: Codable, Sendable {
        var goal: Double
        var month: String
        var booked: Double
        var jobs: Int
        /// Zero once the goal is met.
        var gap: Double
        var avgJob: Double
        var jobsNeeded: Int
        var rates: Rates
        var interested: Interested
        var thisWeek: ThisWeek
        /// The steady pace that reaches the goal. Optional so a copy cached
        /// before the server sent it still decodes.
        var plan: Plan?
        struct Plan: Codable, Sendable {
            var newClientsPerMonth: Double
            var newClientsThisMonth: Int
            var textsPerWeek: Int
            var repliesPerWeek: Int
            /// This month's work from people who had booked before.
            var `repeat`: Double?
            /// What new clients have to bring in a month.
            var newRevenue: Double?
            var firstJob: Double?
        }
        /// What `rates.book` rests on: booked of interested.
        var bookSample: BookSample?
        struct BookSample: Codable, Sendable {
            var booked: Int
            var of: Int
        }
        /// The estimate in a sentence, written by the server so it can't drift
        /// from the math. Optional for a response cached from before it existed.
        var note: String?

        struct Rates: Codable, Sendable {
            var reply: Double
            var interested: Double
            var book: Double
            var bookMeasured: Bool
        }

        struct Interested: Codable, Sendable {
            var live: Int
            var needed: Int
        }

        struct ThisWeek: Codable, Sendable {
            var textsToGo: Int
            var repliesToGo: Int
            var texts: Int
            var replies: Int
            var followUps: Int
            var followUpsDue: Int
        }

        /// Today's share of the week's texts: what was left this morning,
        /// spread over the days left (Mon–Sat). Optional for cached responses.
        var today: Today?
        struct Today: Codable, Sendable {
            var texts: Int
            var textsTarget: Int
        }

        /// The same week and today once for home, then once per shooter market
        /// (Portland, Central Coast, ...), each on top of it (the web's
        /// GoalProgress.quotas). Optional so a copy cached before the server
        /// sent it still decodes.
        var quotas: Quotas?
        struct Quotas: Codable, Sendable, Hashable {
            var home: MarketQuota
            /// The Portland entry of `markets`, kept for older builds.
            var portland: MarketQuota
            /// One per shooter market, in order. Nil from older servers.
            var markets: [MarketQuota]?
        }
    }

    /// One market's texting quota: the week's pace, the reply rate it was
    /// worked back from, and what's been done so far. Home's numbers match the
    /// goal's own thisWeek / today / plan; each shooter market's are extra.
    struct MarketQuota: Codable, Sendable, Hashable {
        /// The shooter market's key ("portland", "central_coast"). Nil on home.
        var key: String?
        /// "Local + Regional" | "Portland" | "Central Coast".
        var label: String
        var textsPerWeek: Int
        var repliesPerWeek: Int
        var replyRate: Double
        /// False while the market's reply rate is the overall one, for want of
        /// sends to measure.
        var replyRateMeasured: Bool
        var week: Week
        var today: Today
        /// One sentence on what the quota is worked back from.
        var note: String

        struct Week: Codable, Sendable, Hashable {
            var texts: Int
            var textsToGo: Int
            var replies: Int
        }

        struct Today: Codable, Sendable, Hashable {
            var texts: Int
            var textsTarget: Int
        }
    }

    struct Stats: Codable, Sendable {
        var sms: SendCounts
        var email: SendCounts
        var revenue: Double
        /// Already trimmed to the top three per channel, texts first, by the server.
        var templates: [Template]
        var byDay: ByDay
    }

    /// One row of the history list. The web's RecentSend.
    struct Send: Codable, Sendable, Identifiable, Hashable {
        var id: String
        var channel: String
        var type: String
        var presetName: String
        var sentAt: String
        var respondedAt: String?
        /// "pending" | "quoted" | "booked" | "declined"
        var result: String?
        var agentId: String?
        var agentName: String?
        var agentPhone: String?
        var agentEmail: String?
        var listingAddress: String?

        /// Who the message went to, in the web's fallback order.
        var recipient: String {
            agentName?.nilIfBlank
                ?? agentPhone?.nilIfBlank
                ?? agentEmail?.nilIfBlank
                ?? "Unknown recipient"
        }

        /// The web's RESULT_LABELS, with "Replied" standing in when a reply came
        /// back but no result was recorded. Returns nil when there's nothing to
        /// say. The colour lives with the view, so the model stays plain data.
        var outcomeLabel: String? {
            if let result, result != "pending" { return result.capitalized }
            if respondedAt != nil { return "Replied" }
            return nil
        }
    }

    /// Optional so a copy cached before the server sent it still decodes.
    var goal: Goal?
    /// Home's funnel card split two ways (server's lib/funnelSplit.ts), last `days`:
    /// cold first texts, and agents reached from a Follow Up card. Nil from older servers.
    var funnel: FunnelSplit?

    struct FunnelSplit: Codable, Sendable {
        struct Cold: Codable, Sendable {
            var reached: Int
            var replied: Int
            var interested: Int
        }

        /// The same two rows for one market (server's lib/markets.ts).
        struct MarketSplit: Codable, Sendable {
            var cold: Cold
            var followUp: FollowUpResponse.FeedStats
            /// Cold follow-ups (one nudge to agents who never replied). Nil from older servers.
            var coldFollowUp: FollowUpResponse.FeedStats?
        }

        var days: Int
        var cold: Cold
        var followUp: FollowUpResponse.FeedStats
        /// Cold follow-ups (one nudge to agents who never replied). Nil from older servers.
        var coldFollowUp: FollowUpResponse.FeedStats?
        /// Keyed by market: "local", "regional", then each shooter market
        /// ("portland", "central_coast", ...). Nil from older servers.
        var byMarket: [String: MarketSplit]?
    }
    var stats: Stats
    var sends: [Send]
}

// MARK: - GET /messages/:id

struct MessageDetailResponse: Codable, Sendable {
    /// What was sent. Sends from before 2026-10-19 didn't store it, so for
    /// those it's the template re-rendered.
    var text: String
    /// Who the message greeted. Can be someone other than `agent` when two
    /// people share a number (a teammate's cell). Missing from an older server.
    var recipientName: String?
    var agent: Agent?
    var listing: Listing?
    /// The first email quick action, kept by the server for older builds.
    var followUpEmail: FollowUpEmail?
    /// The template's quick actions, in the order to show them. Missing from
    /// an older server, which reads as none.
    var quickActions: [QuickAction]?

    struct FollowUpEmail: Codable, Sendable, Hashable {
        var presetId: String
        var name: String
    }
}

// MARK: - Quick actions and templates (GET /presets)

/// A file on a template. The bytes come one at a time from
/// /presets/:id/attachments/:attachmentId.
struct PresetAttachment: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var filename: String
    var contentType: String?
    var size: Int?
}

/// One button on a sent message: another template, ready to go to the same
/// agent. An email is sent by the server; a text opens Messages filled in.
struct QuickAction: Codable, Sendable, Identifiable, Hashable {
    var presetId: String
    var name: String
    /// "sms" | "email"
    var channel: String
    var variantId: String
    /// The body as it reads for this agent and listing.
    var text: String
    /// Every text to send (first included, links split) for sms actions on
    /// newer servers; older ones send only `text`.
    var messages: [String]?
    var subject: String?
    var attachments: [PresetAttachment]
    /// Set for "Portfolio link": the button makes the agent's portfolio link
    /// (PortfolioQuickSendView) instead of opening a text.
    var builderHref: String?
    /// True for an email whose template has {{portfolioLink}}: the email
    /// sheet makes the link first. Missing on older servers.
    var usesPortfolioLink: Bool?
    /// Set when the template couldn't render for this agent; sending is refused.
    var error: String?

    var id: String { presetId }
    var isEmail: Bool { channel == "email" }
    var opensPortfolio: Bool { builderHref != nil }
}

struct PresetsResponse: Codable, Sendable {
    var presets: [PresetSummary]
}

/// The web's PresetSummary (src/app/messaging/actions.ts), same fields.
struct PresetSummary: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var name: String
    /// "initial_outreach" | "follow_up"
    var type: String
    /// "sms" | "email"
    var channel: String
    var enabled: Bool
    var aiGenerated: Bool
    var protected: Bool
    var secondMessage: String?
    /// "outreach" | "outreach_follow_up" | "reply" | "follow_up". Optional:
    /// older servers don't send it (the list falls back to `type`).
    var category: String?
    var quickActionPresetIds: [String]
    /// Only ever a quick action (the vCard, the photos), never in a send dialog.
    var quickActionOnly: Bool
    var attachments: [PresetAttachment]
    /// Empty for an AI draft.
    var variants: [Variant]

    struct Variant: Codable, Sendable, Identifiable, Hashable {
        var id: String
        var label: String
        var subject: String?
        var body: String
        /// The texts after `body`, each sent as its own message. Optional:
        /// older servers only send `body`.
        var moreMessages: [String]?
        var enabled: Bool
    }

    /// The web's rule for what can be picked as a quick action
    /// (messaging/page.tsx). The caller leaves out the template itself.
    var canBeQuickAction: Bool {
        enabled && !aiGenerated && !protected && (type == "follow_up" || quickActionOnly)
    }
}

// MARK: - GET /listings/:id/message-options, POST /listings/:id/ai-draft
//
// The web's PresetOption (src/app/messageActions.ts), same fields.

struct MessageOptionsResponse: Codable, Sendable {
    var presets: [MessageOption]
}

struct MessageOption: Codable, Sendable, Hashable {
    var presetId: String
    var presetName: String
    var variantId: String
    var variantLabel: String
    var text: String
    var recommended: Bool?
    /// The "Blank"/"type your own" preset, which the send dialogs default to
    /// over the recommended one.
    var blank: Bool?
    /// Copied to the clipboard on send so a second text can be pasted after.
    var secondMessage: String?
    /// Every text to send, first included, each link its own message. Optional:
    /// older servers only send `text` and `secondMessage`.
    var messages: [String]?
    var subject: String?

    /// The AI draft placeholder: variantId "draft" with empty text, filled in
    /// by POST /listings/:id/ai-draft.
    var aiDraft: Bool { variantId == "draft" }

    /// Identity for ForEach and for tracking the selection. variantId is only
    /// unique within a preset, so the pair is what distinguishes two options.
    var key: String { "\(presetId)::\(variantId)" }
}

// MARK: - GET /agents/:id

struct AgentDetailResponse: Codable, Sendable {
    struct Entry: Codable, Sendable, Identifiable {
        var kind: String
        var id: String
        var at: String?
        var presetName: String?
        var channel: String?
        var type: String?
        var respondedAt: String?
        var result: String?
        var listingAddress: String?
        var outcome: String?
        var note: String?
        var pending: Bool?
        /// Interactions only: "outbound" or "inbound".
        var direction: String?
        /// Queued messages only: what's waiting to go out.
        var body: String?
    }

    var agent: Agent
    var brokerage: String?
    /// Sends and logged interactions, newest first.
    var timeline: [Entry]
    var listings: [Listing]
    var bookings: [Booking]
}

// MARK: - Portfolio links (personalized agent pages)
//
// The web's /portfolio-links (src/app/portfolio-links/actions.ts) over
// /api/app/v1/portfolio-links. The public page is r.lukashahn.media/<slug>;
// `?preview=1` on it means no tracking, no view count, no push.

enum PortfolioSite {
    /// Where an image's stored path ("/api/portfolio-image/<id>") is served.
    static let origin = "https://r.lukashahn.media"

    /// A stored image path or catalog src as something to load.
    static func imageURL(_ src: String?) -> URL? {
        guard let src = src?.nilIfBlank else { return nil }
        if src.hasPrefix("http") { return URL(string: src) }
        return URL(string: origin + src)
    }

    /// The link as it opens for Lukas himself: not a visit.
    static func previewURL(_ url: String) -> URL? {
        URL(string: url + (url.contains("?") ? "&" : "?") + "preview=1")
    }
}

/// GET /portfolio-links
struct PortfolioLinksResponse: Codable, Sendable {
    var links: [PortfolioLinkSummary]
}

struct PortfolioLinkSummary: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var slug: String
    /// The plain link to send; never carries `?preview`.
    var url: String
    var agentName: String?
    var createdAt: String
    var viewCount: Int
    var lastViewedAt: String?
    var visits: Int
    var activeSeconds: Int
    var contactSaves: Int
    var bookTaps: Int
}

/// GET /portfolio-links/:id
struct PortfolioActivityResponse: Codable, Sendable {
    var activity: PortfolioActivity
}

struct PortfolioActivity: Codable, Sendable {
    var id: String
    var slug: String
    var url: String
    var agentId: String?
    var agentName: String?
    var createdAt: String
    var area: String?
    var viewCount: Int
    /// Newest first.
    var visits: [PortfolioVisit]
}

struct PortfolioVisit: Codable, Sendable, Identifiable {
    struct Event: Codable, Sendable, Identifiable {
        var id: String
        /// save_contact, book_shoot, sound_on, sound_off, listing_prev,
        /// listing_next, reviews, reviews_scroll, feed_carousel,
        /// feed_reel_play, feed_reel_watch, kit_posts_scroll,
        /// kit_stories_scroll, gallery_scroll or pricing_more.
        var event: String
        var detail: String?
        var at: String
    }

    var id: String
    var startedAt: String
    var lastSeenAt: String
    var activeSeconds: Int
    var maxScrollPct: Int
    /// Seconds per page section: hero, before_after, photos, video, why,
    /// listings, testimonial, pricing, book.
    var sectionSeconds: [String: Int]
    var screen: String?
    var device: String
    var browser: String
    var location: String?
    var ip: String?
    var events: [Event]
}

/// A job as a listing card on the page. Its photos aren't stored: the page
/// picks them from the gallery on each view.
struct PortfolioListing: Codable, Sendable, Hashable, Identifiable {
    var bookingId: String
    /// "Sold", "Pending", "Just listed": the badge on the photo.
    var status: String
    var price: String
    var beds: String
    var baths: String
    var sqft: String
    var type: String
    var address: String
    var city: String
    /// The listing agent and brokerage line under the card.
    var agent: String
    var brokerage: String

    var id: String { bookingId }
}

/// The page's settings (`PortfolioContent` in src/db/schema.ts).
struct PortfolioContent: Codable, Sendable, Hashable {
    var area: String?
    var agentFirstName: String?
    var brokerage: String?
    /// A key of the catalog's videos.
    var video: String?
    /// A key of the catalog's photos.
    var leadPhoto: String?
    var showTourOfHomes: Bool?
    var showOffer: Bool?
    var listings: [PortfolioListing]?
    /// The link preview image, from an area template; nil = the lead photo.
    var ogImage: String?
    /// The shoot the page opens with ("I just shot one down the road").
    var featuredBookingId: String?
}

struct PortfolioAgentMatch: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var name: String?
    var phone: String?
    var email: String?
}

/// GET /portfolio-links/:id/edit
struct PortfolioEditResponse: Codable, Sendable {
    var linkId: String
    var url: String
    var agent: PortfolioAgentMatch?
    var content: PortfolioContent
}

/// GET /portfolio-links/prefill?agent=
struct PortfolioPrefill: Codable, Sendable {
    var agent: PortfolioAgentMatch
    var firstName: String
    var area: String
    var brokerage: String
    var listings: [PortfolioListing]
    /// The area template covering their area, if any (set on the web's Portfolio settings).
    var template: PortfolioTemplate?
    /// The shoot the page leads with: the one the cold follow-up was about.
    var featured: PortfolioFeatured?
}

struct PortfolioFeatured: Codable, Sendable, Hashable {
    var bookingId: String
    var address: String
    var city: String?
}

/// An area template's defaults (`PortfolioTemplateContent` in src/db/schema.ts).
struct PortfolioTemplate: Codable, Sendable {
    struct Content: Codable, Sendable {
        var listings: [PortfolioListing]?
        var showTourOfHomes: Bool?
        var showOffer: Bool?
        var video: String?
        var leadPhoto: String?
        var ogImage: String?
    }

    var id: String
    var name: String
    var content: Content
}

/// GET /portfolio-links/catalog: the builder's fixed choices.
struct PortfolioCatalog: Codable, Sendable {
    struct Video: Codable, Sendable, Identifiable, Hashable {
        var key: String
        var id: String
        var title: String
    }

    struct Photo: Codable, Sendable, Identifiable, Hashable {
        var key: String
        var alt: String
        /// Absolute.
        var src: String

        var id: String { key }
    }

    var videos: [Video]
    /// Strongest first; the last always closes the page's photo section, so
    /// it can't be the lead photo.
    var photos: [Photo]

    var leadPhotoChoices: [Photo] { Array(photos.dropLast()) }
}

/// GET /portfolio-links/overview: Home's portfolio card.
struct PortfolioOverview: Codable, Sendable {
    struct Event: Codable, Sendable, Identifiable {
        var id: String
        var linkId: String
        var agentName: String?
        /// "visit" (a visit as it started), or a tap: save_contact, book_shoot,
        /// sound_on, sound_off, reviews, pricing_more.
        var event: String
        var detail: String?
        var at: String
        /// Visits only.
        var activeSeconds: Int?
        var maxScrollPct: Int?
    }

    /// The 50 newest links, which is what the list shows.
    var sent: Int
    /// Of those, the ones with at least one visit.
    var opened: Int
    var visits: Int
    /// Per visit; nil until there is one.
    var avgActiveSeconds: Double?
    var avgScrollPct: Double?
    /// Newest first.
    var events: [Event]
}

/// GET /bookings/gallery-visits: Home's recent client-gallery activity across
/// every job, link-preview bots left out. Newest first.
struct GalleryVisitsResponse: Codable, Sendable {
    struct Visit: Codable, Sendable, Identifiable {
        var id: String
        var bookingId: String
        var address: String?
        var contactName: String?
        /// view, download_all, download_video, invoice_view or staging_request.
        var event: String
        var detail: String?
        var at: String
        var location: String?
        var device: String
        var browser: String
    }

    var visits: [Visit]
}

/// GET /messages/search.
struct MessageSearchResponse: Codable, Sendable {
    var sends: [MessagesResponse.Send]
}
