#if os(iOS)

import SwiftUI

// The Outreach tab's dashboard sections (DashboardView; the classic HomeView
// was dropped 2026-12-09). Each is a header plus a card. The
// links push routes, so the stack showing them has to register
// PortfolioLinksRoute, BookingsRoute and FinancesRoute (`.appDestinations()`).

/// A section title with an optional "See ›" on the right.
struct HomeSectionHeader: View {
    let title: String
    var see: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            SkeuoSectionHeader(title)
            Spacer()
            if let see {
                HStack(spacing: 3) {
                    Text(see)
                    Image(systemName: "chevron.right")
                }
                .font(.subheadline)
                .foregroundStyle(Theme.primaryText)
            }
        }
    }
}

// MARK: - Portfolio links

/// How the pages he's sent are doing: how many get opened, how long and how
/// far down people read, then what just happened on them. Taps through to the
/// links. The numbers are the server's (`/portfolio-links/overview`).
struct PortfolioActivitySection: View {
    let overview: PortfolioOverview

    var body: some View {
        NavigationLink(value: PortfolioLinksRoute()) {
            VStack(alignment: .leading, spacing: 10) {
                HomeSectionHeader(title: "Portfolio links", see: "Links")
                content
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card(padding: 14)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 12) {
                StatTile(
                    "Opened",
                    overview.sent > 0 ? Self.percent(Double(overview.opened) / Double(overview.sent)) : "\u{2014}",
                    "\(overview.opened) of \(overview.sent) links"
                ).equatable()
                StatTile(
                    "Time on page",
                    overview.avgActiveSeconds.map { PortfolioFormat.duration(Int($0.rounded())) } ?? "\u{2014}",
                    "avg per visit"
                ).equatable()
                StatTile(
                    "Scrolled",
                    overview.avgScrollPct.map { "\(Int($0.rounded()))%" } ?? "\u{2014}",
                    "avg depth"
                ).equatable()
            }
            .skeuoWell(padding: 14)

            if !overview.events.isEmpty {
                SkeuoDivider()
                HStack(spacing: 6) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                    Text("Recent activity")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                    Text("\u{00B7} last \(overview.events.count)")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                }
                // Its own scroll area, so the card stays a fixed height.
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(overview.events) { PortfolioEventRow(event: $0) }
                    }
                }
                .frame(height: min(250, CGFloat(overview.events.count) * 66))
            }
        }
    }

    private static func percent(_ rate: Double) -> String {
        "\(Int((rate * 100).rounded()))%"
    }
}

// MARK: - To do

/// "Left to do today": today's texts and follow-ups, the next shoot, jobs to
/// edit, shot jobs without a trip. Reads messages, followUp, bookings and
/// financeJobs from AppState; the host screen loads them.
struct TodayToDoSection: View {
    @Environment(AppState.self) private var appState
    /// The Texts row: opens Leads.
    var onTexts: () -> Void
    /// The Follow-ups row: switches to the Follow up tab.
    var onFollowUps: () -> Void
    /// The next-shoot row: opens that booking.
    var onOpenBooking: (Booking) -> Void

    var body: some View {
        let messages = appState.messages.value
        let bookings = appState.bookings.value
        let next = bookings.flatMap(Self.nextShoot)
        let editing = bookings?.editing ?? []
        let untracked = (appState.financeJobs.value?.jobs ?? []).filter { $0.tripIds.isEmpty }

        VStack(alignment: .leading, spacing: 10) {
            HomeSectionHeader(title: "Left to do today")
            VStack(spacing: 0) {
                if let today = messages?.goal?.today {
                    row(icon: "paperplane", title: "Texts", detail: nil, done: today.texts, target: today.textsTarget, action: onTexts)
                }
                if let followUp = appState.followUp.value, let target = followUp.dailyTarget {
                    divider
                    row(icon: "heart", title: "Follow-ups", detail: nil, done: followUp.doneToday ?? 0, target: target, action: onFollowUps)
                }
                divider
                row(
                    icon: "camera",
                    title: next.flatMap { DateFormatting.parse($0.jobDate) }.map { "Next shoot \(Self.relativeLowercased(Self.day($0)))" } ?? "No shoot booked",
                    detail: next.map(Self.timeAndPlace) ?? "nothing on the calendar"
                ) {
                    if let next { onOpenBooking(next) }
                }
                .disabled(next == nil)
                if !editing.isEmpty {
                    divider
                    NavigationLink(value: BookingsRoute()) {
                        label(icon: "wand.and.stars", title: "\(editing.count) to edit and deliver", detail: "shot, not delivered")
                    }
                    .buttonStyle(.plain)
                }
                if !untracked.isEmpty {
                    divider
                    NavigationLink(value: FinancesRoute(tab: .jobs)) {
                        label(
                            icon: "car",
                            title: "\(untracked.count) shot job\(untracked.count == 1 ? "" : "s") without a trip",
                            detail: "log the drive so profit counts gas"
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .card(padding: 0)
        }
    }

    private var divider: some View {
        SkeuoDivider().padding(.leading, 48)
    }

    private func row(
        icon: String,
        title: String,
        detail: String?,
        done: Int? = nil,
        target: Int? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            label(icon: icon, title: title, detail: detail, done: done, target: target)
        }
        .buttonStyle(.plain)
    }

    /// One line of the card. With a target it reads "8 of 34" and turns green
    /// with a check once met.
    private func label(icon: String, title: String, detail: String?, done: Int? = nil, target: Int? = nil) -> some View {
        let met = done != nil && target != nil && done! >= target!
        return HStack(spacing: 12) {
            Image(systemName: met ? "checkmark.circle.fill" : icon)
                .font(.body)
                .foregroundStyle(met ? Theme.primaryText : Theme.secondaryText)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1)
                if let done, let target {
                    Text(met ? "done for today" : "\(target - done) more to go")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                } else if let detail {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let done, let target {
                Text("\(done) of \(target)")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(Theme.primaryText)
            }
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.tertiaryText)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    /// The soonest dated, confirmed job that hasn't been shot, from today on.
    private static func nextShoot(_ bookings: BookingsResponse) -> Booking? {
        let startOfToday = Calendar.current.startOfDay(for: Date())
        return bookings.upcoming
            .filter { $0.currentStage == .scheduled }
            .compactMap { booking -> (Booking, Date)? in
                guard let date = DateFormatting.parse(booking.jobDate), date >= startOfToday else { return nil }
                return (booking, date)
            }
            .min { $0.1 < $1.1 }?
            .0
    }

    /// "Today", "Tomorrow", or "Fri, Oct 16".
    private static func day(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "Today" }
        if calendar.isDateInTomorrow(date) { return "Tomorrow" }
        return date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    }

    /// "Today" -> "today" so it reads mid-sentence; dates stay as they are.
    private static func relativeLowercased(_ s: String) -> String {
        s == "Today" || s == "Tomorrow" ? s.lowercased() : s
    }

    /// "9:00 AM · Roseburg".
    private static func timeAndPlace(_ booking: Booking) -> String {
        let time = DateFormatting.parse(booking.jobDate).map { DateFormatting.time.string(from: $0) }
        return [time, booking.city?.nilIfBlank].compactMap { $0 }.joined(separator: " · ")
    }
}

/// One thing that happened on a portfolio link, laid out like a row of the
/// Messages tab's history: icon, who, what, when, and a badge for the
/// ones that matter.
struct PortfolioEventRow: View {
    let event: PortfolioOverview.Event

    private var info: (title: String, symbol: String, strong: Bool) {
        switch event.event {
        case "visit": ("Opened the page", "eye", false)
        case "save_contact": ("Saved your contact", "person.crop.circle.badge.plus", true)
        case "book_shoot": ("Tapped Book a shoot", "message", true)
        case "sound_on": ("Turned the sound on", "speaker.wave.2", false)
        case "sound_off": ("Turned the sound off", "speaker.slash", false)
        case "reviews": ("Opened your reviews", "star", false)
        case "reviews_scroll": ("Swiped through the reviews", "star", false)
        case "feed_carousel": ("Swiped a carousel in the feed", "photo.on.rectangle", false)
        case "feed_reel_play": ("Reel started playing in the feed", "play.circle", false)
        case "feed_reel_watch": ("Watched the reel in the feed", "play.rectangle", false)
        case "kit_posts_scroll": ("Swiped through the launch kit posts", "square.grid.2x2", false)
        case "kit_stories_scroll": ("Swiped through the launch kit stories", "square.stack", false)
        case "gallery_scroll": ("Swiped through the recent work gallery", "photo.on.rectangle", false)
        case "pricing_more": ("Opened all prices", "chevron.down", false)
        default: (event.event, "circle", false)
        }
    }

    var body: some View {
        let info = info
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: info.symbol)
                .font(.callout)
                .foregroundStyle(info.strong ? Theme.primaryText : Theme.tertiaryText)
                .frame(width: 22)

            VStack(alignment: .leading, spacing: 2) {
                Text(event.agentName?.nilIfBlank ?? "No agent attached")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1)
                Text(info.title)
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                    .lineLimit(1)
                Text(sub)
                    .font(.caption2)
                    .foregroundStyle(Theme.tertiaryText)
                    .lineLimit(1)
            }

            Spacer(minLength: 0)

            if info.strong {
                BadgeChip(text: event.event == "book_shoot" ? "Book" : "Saved", tint: Theme.emerald)
            }
        }
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// "Oct 24, 2:34 PM · 2s on page · scrolled 13%" for a visit, else when and where.
    private var sub: String {
        var parts = [PortfolioFormat.when(event.at)]
        if event.event == "visit" {
            if let seconds = event.activeSeconds { parts.append("\(PortfolioFormat.duration(seconds)) on page") }
            if let scroll = event.maxScrollPct { parts.append("scrolled \(scroll)%") }
        } else if let detail = event.detail?.nilIfBlank {
            parts.append(detail)
        }
        return parts.joined(separator: " \u{00B7} ")
    }
}

#endif
