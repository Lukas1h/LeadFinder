import SwiftUI

/// Schedule page: today first (past-due items stay visible under an "Earlier"
/// group), then the next ~30 days grouped by day, then the three booking
/// buckets. Reminders can be added (+), ticked off (the circle) and edited
/// (tap the row).
struct ScheduleView: View {
    @Environment(AppState.self) private var appState
    @State private var path = NavigationPath()
    @State private var openBooking: Booking?
    @State private var reminderSheet: ReminderTarget?
    @State private var openAgent: AgentsResponse.Row?
    @State private var openListing: Listing?
    /// Pushed inside the Jobs tab's stack rather than standing as its own: no
    /// stack of its own then, no Bookings link back (the bookings list is the
    /// root), and a small bar title.
    var embedded = false
    /// Reminders whose tick is in flight, so a second tap doesn't undo the first.
    @State private var toggling: Set<String> = []
    /// Filtered/sorted/grouped schedule cache, recomputed only when the loaded
    /// data or the current day changes.
    @State private var cache = DerivedCache<ScheduleKey, ScheduleDerived>()

    private struct ReminderTarget: Identifiable {
        let id = UUID()
        /// Nil to add a new reminder.
        let item: ScheduleResponse.Item?
    }

    var body: some View {
        if embedded {
            page
        } else {
            NavigationStack(path: $path) { page }
        }
    }

    @ViewBuilder
    private var page: some View {
        if embedded {
            pageContent
        } else {
            pageContent
                .navigationDestination(for: BookingsRoute.self) { _ in
                    BookingsView()
                }
        }
    }

    private var pageContent: some View {
        Group {
            if appState.schedule.value != nil || appState.bookings.value != nil {
                content
            } else if appState.schedule.error != nil || appState.bookings.error != nil {
                errorState
            } else {
                ProgressView()
                    .tint(Skeuo.ink)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .skeuoBackground()
        .navigationTitle(embedded ? "Schedule" : "Jobs")
        .titleDisplay(embedded ? .inline : .automatic)
        .sheet(item: $openBooking) { booking in
            BookingDetailView(booking: booking)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(item: $reminderSheet) { target in
            ReminderSheet(existing: target.item) {
                Task { await appState.schedule.load(force: true) }
            }
        }
        .sheet(item: $openAgent) { AgentDirectoryDetail(agent: $0) }
        .sheet(item: $openListing) { LeadListingSheet(listing: $0) }
        .toolbar {
            ToolbarItem(placement: .leadingBar) {
                Button {
                    reminderSheet = ReminderTarget(item: nil)
                } label: {
                    Label("Add reminder", systemImage: "plus")
                }
            }
            if !embedded {
                ToolbarItem(placement: .trailingBar) {
                    NavigationLink(value: BookingsRoute()) {
                        Label("Bookings", systemImage: "list.bullet.rectangle")
                    }
                }
            }
        }
        .task { await appState.schedule.load() }
        .task { await appState.bookings.load() }
    }

    // MARK: - Derived data

    private func derived(schedule: ScheduleResponse?, bookings: BookingsResponse?) -> ScheduleDerived {
        let key = ScheduleKey(
            scheduleAt: appState.schedule.fetchedAt,
            bookingsAt: appState.bookings.fetchedAt,
            day: Calendar.current.startOfDay(for: Date())
        )
        return cache.value(for: key) {
            ScheduleDerived(schedule: schedule, bookings: bookings, dayStart: key.day)
        }
    }

    // MARK: - Content

    @ViewBuilder
    private var content: some View {
        let derived = derived(schedule: appState.schedule.value, bookings: appState.bookings.value)
        VStack(alignment: .leading, spacing: 0) {
            ErrorBanner(
                message: appState.schedule.error ?? appState.bookings.error,
                onRetry: { Task { await appState.schedule.load(force: true); await appState.bookings.load(force: true) } }
            )
            .padding(.horizontal, 16)
            .padding(.top, 8)

            if !derived.hasContent {
                EmptyStateView(
                    icon: "calendar",
                    title: "Nothing scheduled",
                    message: "Reminders, listing follow-ups and jobs will show up here."
                )
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        if appState.schedule.value != nil {
                            todaySection(derived)
                        }
                        upcomingSection(derived)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 28)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .refreshable {
                    await appState.schedule.load(force: true)
                    await appState.bookings.load(force: true)
                }
            }
        }
    }

    // MARK: - Today (with the overdue leftovers under "Earlier")

    @ViewBuilder
    private func todaySection(_ derived: ScheduleDerived) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                SkeuoSectionHeader("Today")
                if let day = DateFormatting.parseDay(appState.schedule.value?.today) {
                    Text(DateFormatting.weekday.string(from: day))
                        .font(.subheadline)
                        .foregroundStyle(Theme.secondaryText)
                }
                Spacer(minLength: 0)
                if !derived.todayItems.isEmpty {
                    BadgeChip(text: "\(derived.todayItems.count)", tint: Theme.secondaryText)
                }
            }

            if derived.todayItems.isEmpty && derived.earlierItems.isEmpty {
                Text("Nothing today")
                    .font(.caption)
                    .foregroundStyle(Theme.tertiaryText)
            }

            ForEach(derived.todayItems) { item in
                itemRow(item, overdue: false)
            }

            if !derived.earlierItems.isEmpty {
                HStack(spacing: 6) {
                    StatusLight(.attention)
                    SkeuoSectionHeader("Earlier")
                }
                .padding(.top, 6)
                ForEach(derived.earlierItems) { item in
                    itemRow(item, overdue: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Upcoming

    @ViewBuilder
    private func upcomingSection(_ derived: ScheduleDerived) -> some View {
        if !derived.upcomingBuckets.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                sectionHeader("Upcoming", count: derived.upcomingCount)
                ForEach(derived.upcomingBuckets) { bucket in
                    VStack(alignment: .leading, spacing: 8) {
                        SkeuoSectionHeader(DateFormatting.relativeDay(bucket.date).nilIfBlank ?? bucket.date)
                        ForEach(bucket.items) { item in
                            itemRow(item, overdue: false)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if derived.truncated {
                    Text("Showing the next 30 days.")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: - Schedule item rows

    /// A tap on the row does what the row is: a job opens its booking, a
    /// reminder opens to edit, a listing follow-up opens the listing. A gesture
    /// rather than a Button so the agent link and the tick inside still work.
    private func itemRow(_ item: ScheduleResponse.Item, overdue: Bool) -> some View {
        ScheduleItemRow(
            item: item,
            overdue: overdue,
            isToggling: toggling.contains(item.key),
            onTap: { open($0) },
            onOpenAgent: { openAgent = $0 },
            onToggle: { item in Task { await toggleDone(item) } }
        )
        .equatable()
    }

    private func open(_ item: ScheduleResponse.Item) {
        if let bookingId = item.bookingId, let bookings = appState.bookings.value,
           let booking = Self.bookingMap(bookings)[bookingId] {
            openBooking = booking
        } else if item.kind == "reminder", item.reminderId != nil {
            reminderSheet = ReminderTarget(item: item)
        } else if let listing = item.listing {
            openListing = listing
        }
    }

    private static func bookingMap(_ bookings: BookingsResponse) -> [String: Booking] {
        var map: [String: Booking] = [:]
        for booking in bookings.upcoming + (bookings.editing ?? []) + bookings.waitingForPayment + bookings.completed {
            map[booking.id] = booking
        }
        return map
    }

    private func toggleDone(_ item: ScheduleResponse.Item) async {
        guard let id = item.reminderId, !toggling.contains(item.key) else { return }
        toggling.insert(item.key)
        defer { toggling.remove(item.key) }
        do {
            try await APIClient.shared.setReminderDone(id: id, done: !item.done)
            await appState.schedule.load(force: true)
        } catch {
            // The row stays as it was, which is what happened.
        }
    }

    // MARK: - Shared bits

    private func sectionHeader(_ title: String, count: Int) -> some View {
        HStack(spacing: 8) {
            SkeuoSectionHeader(title)
            BadgeChip(text: "\(count)", tint: Theme.secondaryText)
            Spacer(minLength: 0)
        }
    }

    private var errorState: some View {
        VStack(spacing: 14) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(Theme.tertiaryText)
            Text("Couldn't load the schedule")
                .font(.headline)
                .foregroundStyle(Theme.secondaryText)
            if let error = appState.schedule.error ?? appState.bookings.error {
                Text(error)
                    .font(.subheadline)
                    .foregroundStyle(Theme.tertiaryText)
                    .multilineTextAlignment(.center)
            }
            Button("Try again") {
                Task {
                    await appState.schedule.load(force: true)
                    await appState.bookings.load(force: true)
                }
            }
            .buttonStyle(.skeuo(prominent: true))
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Derived cache

private struct ScheduleKey: Equatable {
    let scheduleAt: Date?
    let bookingsAt: Date?
    let day: Date
}

/// The schedule's filtered, sorted and grouped buckets, computed once per data
/// load / calendar day instead of being rebuilt on every body evaluation.
private struct ScheduleDerived {
    let todayItems: [ScheduleResponse.Item]
    let earlierItems: [ScheduleResponse.Item]
    let upcomingBuckets: [DayBucket]
    let upcomingCount: Int
    let truncated: Bool
    let hasContent: Bool

    init(schedule: ScheduleResponse?, bookings: BookingsResponse?, dayStart: Date) {
        let items = schedule?.items ?? []
        var today: [ScheduleResponse.Item] = []
        var earlier: [ScheduleResponse.Item] = []
        var future: [ScheduleResponse.Item] = []
        // One parse per item instead of three separate filter passes.
        for item in items {
            guard let day = DateFormatting.parseDay(item.date) else {
                future.append(item)
                continue
            }
            if Calendar.current.isDate(day, inSameDayAs: dayStart) {
                today.append(item)
            } else if day < dayStart {
                if !item.done { earlier.append(item) }
            } else {
                future.append(item)
            }
        }

        // Items arrive date-sorted; a plain group-by keeps each day's order,
        // anything past the 30-day horizon is dropped and flagged.
        let horizon = Calendar.current.date(byAdding: .day, value: 30, to: dayStart)
        var kept: [ScheduleResponse.Item] = []
        var truncated = false
        for item in future {
            if let horizon, let day = DateFormatting.parseDay(item.date), day > horizon {
                truncated = true
            } else {
                kept.append(item)
            }
        }
        var grouped: [String: [ScheduleResponse.Item]] = [:]
        for item in kept {
            grouped[item.date, default: []].append(item)
        }
        let buckets = grouped.keys.sorted().map { DayBucket(date: $0, items: grouped[$0] ?? []) }

        self.todayItems = today
        self.earlierItems = earlier
        self.upcomingBuckets = buckets
        self.upcomingCount = buckets.reduce(0) { $0 + $1.items.count }
        self.truncated = truncated
        self.hasContent = !items.isEmpty || !(bookings.map { BookingsView.sections(from: $0) } ?? []).isEmpty
    }
}

// MARK: - Schedule item row

/// One row of the schedule. Equatable (callbacks excluded) so toggling a
/// reminder, opening a sheet or any parent state change doesn't rebuild every
/// other row's date parsing and formatting.
private struct ScheduleItemRow: View, Equatable {
    let item: ScheduleResponse.Item
    let overdue: Bool
    let isToggling: Bool
    let onTap: (ScheduleResponse.Item) -> Void
    let onOpenAgent: (AgentsResponse.Row) -> Void
    let onToggle: (ScheduleResponse.Item) -> Void

    nonisolated static func == (lhs: ScheduleItemRow, rhs: ScheduleItemRow) -> Bool {
        lhs.item == rhs.item && lhs.overdue == rhs.overdue && lhs.isToggling == rhs.isToggling
    }

    var body: some View {
        row
            .contentShape(Rectangle())
            .onTapGesture { onTap(item) }
    }

    private var row: some View {
        HStack(alignment: .top, spacing: 10) {
            leadingIcon

            VStack(alignment: .leading, spacing: 3) {
                Text(timeLine)
                    .font(.caption)
                    .foregroundStyle(Theme.tertiaryText)
                Text(item.title)
                    .font(.subheadline.weight(.semibold))
                    .strikethrough(item.done)
                    .foregroundStyle(item.done ? Theme.tertiaryText : Theme.primaryText)
                if let subtitle = item.subtitle?.nilIfBlank {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                }
                if let notes = item.notes?.nilIfBlank {
                    Text(notes)
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                        .lineLimit(2)
                }
                if let agent = item.agent {
                    Button {
                        onOpenAgent(AgentsResponse.Row(agent: agent))
                    } label: {
                        Label(agent.displayName, systemImage: "person")
                            .font(.caption)
                            .foregroundStyle(Theme.secondaryText)
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            rowTrailing
        }
        .card()
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A reminder's circle ticks it off; the other kinds are just a picture.
    @ViewBuilder
    private var leadingIcon: some View {
        if item.kind == "reminder", item.reminderId != nil {
            Button {
                onToggle(item)
            } label: {
                kindIcon
                    .font(.title3)
                    .foregroundStyle(iconTint)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
                    .opacity(isToggling ? 0.4 : 1)
            }
            .buttonStyle(.plain)
            .frame(width: 26)
            .accessibilityLabel(item.done ? "Mark not done" : "Mark done")
        } else {
            kindIcon
                .font(.title3)
                .foregroundStyle(iconTint)
                .frame(width: 26)
        }
    }

    private var kindIcon: Image {
        switch item.kind {
        case "booking":
            return Image(systemName: "camera")
        case "followUp":
            return Image(systemName: "bell")
        default:
            return item.done ? Image(systemName: "checkmark.circle.fill") : Image(systemName: "circle")
        }
    }

    private var iconTint: Color {
        item.kind == "reminder" && item.done ? Theme.primaryText : Theme.tertiaryText
    }

    @ViewBuilder
    private var rowTrailing: some View {
        if overdue || item.kind != "reminder" {
            VStack(alignment: .trailing, spacing: 5) {
                if overdue {
                    BadgeChip(text: "Overdue", tint: Theme.warning, filled: true)
                }
                if item.kind == "booking" || item.kind == "followUp" {
                    Text(item.kind == "booking" ? "BOOKING" : "FOLLOW-UP")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.tertiaryText)
                }
            }
        }
    }

    private var timeLine: String {
        let clock = ScheduleClock.label(item.time, durationMinutes: item.durationMinutes)
        return overdue ? "\(DateFormatting.relativeDay(item.date)) · \(clock)" : clock
    }
}

// MARK: - Helpers

/// The API sends schedule times as "HH:MM" wall-clock strings; formatted by
/// hand so no shared formatter grows a schedule-only date format.
private enum ScheduleClock {
    static func label(_ time: String?, durationMinutes: Int?) -> String {
        guard let start = parse(time) else { return "All day" }
        let open = clock(start.0, start.1)
        guard let durationMinutes, durationMinutes > 0 else { return open }
        let end = (start.0 * 60 + start.1 + durationMinutes) % (24 * 60)
        return "\(open) – \(clock(end / 60, end % 60))"
    }

    private static func parse(_ time: String?) -> (Int, Int)? {
        guard let time else { return nil }
        let parts = time.split(separator: ":")
        guard parts.count == 2, let hour = Int(parts[0]), let minute = Int(parts[1]) else { return nil }
        return (hour, minute)
    }

    private static func clock(_ hour: Int, _ minute: Int) -> String {
        let hour12 = hour % 12 == 0 ? 12 : hour % 12
        return "\(hour12):\(String(format: "%02d", minute)) \(hour < 12 ? "AM" : "PM")"
    }
}

private struct DayBucket: Identifiable {
    let date: String
    let items: [ScheduleResponse.Item]

    var id: String { date }
}
