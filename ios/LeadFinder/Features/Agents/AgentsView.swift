import SwiftUI

/// The agent directory: every agent, searchable by name, brokerage or phone
/// digits, working offline off the cached copy.
///
/// This is the biggest screen in the app — around 8,900 rows — so the filtering
/// is one pass over the array in a computed property, never per row, and the
/// list is lazy.
struct AgentsView: View {
    @Environment(AppState.self) private var appState
    /// The debounced query the filter actually uses. The field's raw text lives
    /// in `search` so typing doesn't re-filter and rebuild 8,900 rows on every
    /// keystroke.
    @State private var query = ""
    @State private var search = SearchTextBuffer()
    @State private var filter: AgentFilter = .all
    @State private var openAgent: AgentsResponse.Row?
    @State private var path = NavigationPath()
    @State private var filterCache = DerivedCache<FilterKey, [AgentsResponse.Row]>()
    /// Pushed inside another tab's stack (the iPhone's Follow up tab) rather
    /// than standing as its own: no stack of its own, and no links back to
    /// Follow up. The Mac sidebar still shows it on its own.
    var embedded = false

    private struct FilterKey: Equatable {
        let query: String
        let filter: AgentFilter
        let loadedAt: Date?
        let count: Int
        let firstID: String?
        let lastID: String?
    }

    var body: some View {
        if embedded {
            page
        } else {
            NavigationStack(path: $path) {
                page
                    .navigationDestination(for: FollowUpRoute.self) { _ in
                        FollowUpView()
                    }
                    .navigationDestination(for: PortfolioLinksRoute.self) { _ in
                        PortfolioLinksView()
                    }
                    .toolbar {
                        ToolbarItem(placement: .trailingBar) {
                            NavigationLink(value: PortfolioLinksRoute()) {
                                Label("Portfolio links", systemImage: "link")
                            }
                        }
                    }
                    #if DEBUG
                    .task {
                        if DebugLaunchArguments.opensPortfolio { path.append(PortfolioLinksRoute()) }
                    }
                    #endif
            }
        }
    }

    private var page: some View {
        Group {
            if let agents = appState.agents.value {
                directory(agents.agents)
            } else if appState.agents.error != nil {
                loadFailure
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .skeuoBackground()
        .navigationTitle("Agents")
        // Detail is a sheet, not a push: it's a look at one agent, not a
        // place you keep navigating from.
        .sheet(item: $openAgent) { agent in
            AgentDirectoryDetail(agent: agent)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .task { await appState.agents.load() }
        .task {
            #if DEBUG
            guard DebugLaunchArguments.opensAgent else { return }
            for _ in 0..<60 {
                if let first = appState.agents.value?.agents.first {
                    openAgent = first
                    return
                }
                try? await Task.sleep(for: .milliseconds(250))
            }
            #endif
        }
        .searchField(
            text: searchBinding,
            prompt: "Name, brokerage or phone"
        )
        .onDisappear { search.task?.cancel() }
        .safeAreaInset(edge: .top) { filterBar }
    }

    private var searchBinding: Binding<String> {
        Binding(
            get: { search.text },
            set: { updateSearch($0) }
        )
    }

    private func updateSearch(_ value: String) {
        search.text = value
        search.task?.cancel()
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if !query.isEmpty { query = "" }
            return
        }
        search.task = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled else { return }
            if query != trimmed { query = trimmed }
        }
    }

    private func directory(_ all: [AgentsResponse.Row]) -> some View {
        let key = FilterKey(
            query: query,
            filter: filter,
            loadedAt: appState.agents.fetchedAt,
            count: all.count,
            firstID: all.first?.id,
            lastID: all.last?.id
        )
        let agents = filterCache.value(for: key) { filtered(all) }

        return VStack(spacing: 0) {
            ErrorBanner(
                message: appState.agents.error,
                onRetry: { Task { await appState.agents.load(force: true) } }
            )
            .padding(.horizontal, 16)
            .padding(.vertical, 6)

            if agents.isEmpty {
                EmptyStateView(
                    icon: "person.crop.circle.badge.questionmark",
                    title: "No agents match",
                    message: query.isEmpty ? "Try a different filter." : "Nothing matches “\(query)”."
                )
                Spacer(minLength: 0)
            } else {
                List(agents) { agent in
                    Button { openAgent = agent } label: {
                        AgentDirectoryRow(agent: agent).equatable()
                    }
                    .buttonStyle(.plain)
                    .skeuoRow()
                }
                .listStyle(.plain)
                .skeuoList()
                .refreshable { await appState.agents.load(force: true) }
            }
        }
    }

    // MARK: - Filtering

    /// One pass, in the server's order (by name, nulls last) — the order is
    /// already right and re-sorting it here would only risk disagreeing.
    private func filtered(_ all: [AgentsResponse.Row]) -> [AgentsResponse.Row] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let digits = trimmed.filter(\.isNumber)
        let isPhoneQuery = digits.count >= 3

        return all.filter { agent in
            guard filter.matches(agent.relationshipStatus) else { return false }
            guard !trimmed.isEmpty else { return true }

            if agent.displayName.localizedCaseInsensitiveContains(trimmed) { return true }
            if let brokerage = agent.brokerage, brokerage.localizedCaseInsensitiveContains(trimmed) { return true }
            // A number someone reads off a business card is typed with any
            // punctuation, so compare digits only — and only once there are
            // enough of them not to match half the directory.
            if isPhoneQuery {
                let phone = agent.phone?.filter(\.isNumber) ?? ""
                return !phone.isEmpty && phone.contains(digits)
            }
            return false
        }
    }

    private var filterBar: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(AgentFilter.allCases) { option in
                    Button {
                        filter = option
                    } label: {
                        Text(option.title)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(filter == option ? Skeuo.ink : Theme.secondaryText)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background {
                                if filter == option {
                                    RaisedGloss(shape: Capsule())
                                } else {
                                    RaisedPanel(shape: Capsule())
                                }
                            }
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
        }
        .scrollIndicators(.hidden)
        .background(LinenBackground())
    }

    private var loadFailure: some View {
        VStack(spacing: 14) {
            EmptyStateView(
                icon: "wifi.exclamationmark",
                title: "Couldn't load the directory",
                message: appState.agents.error
            )
            Button("Try again") {
                Task { await appState.agents.load(force: true) }
            }
            .buttonStyle(.skeuo(prominent: true))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Which relationships the directory is showing. These are the statuses on the
/// wire; "Clients" is the two that mean work already happened.
enum AgentFilter: String, CaseIterable, Identifiable {
    case all
    case clients
    case interested
    case warm
    case declined
    case ignored
    case cold

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: "All"
        case .clients: "Clients"
        case .interested: "Interested"
        case .warm: "Warm"
        case .declined: "Declined"
        case .ignored: "Ignored"
        case .cold: "Cold"
        }
    }

    func matches(_ status: String?) -> Bool {
        switch self {
        case .all: true
        case .clients: status == "regular" || status == "worked_once"
        default: status == rawValue
        }
    }
}

/// One agent in the directory: the shared AgentRow with their brokerage.
struct AgentDirectoryRow: View, @MainActor Equatable {
    let agent: AgentsResponse.Row

    var body: some View {
        AgentRow(
            name: agent.displayName,
            phone: agent.phone?.nilIfBlank,
            subtitle: agent.brokerage?.nilIfBlank,
            relationshipStatus: agent.relationshipStatus,
            signals: agent.signals
        )
    }
}

/// One agent in full: who they are, what you've done with them, and the listings
/// and bookings that hang off them.
///
/// Presented as a sheet rather than pushed: it's a look, not a place you navigate
/// away from. Their listings and bookings reuse the shared ListingRow and
/// BookingRow so an agent, a listing and a job look the same everywhere.
struct AgentDirectoryDetail: View {
    /// What the opener knew. The loaded detail (and any edit) overrides it.
    private let initial: AgentsResponse.Row

    init(agent: AgentsResponse.Row, isInDetailColumn: Bool = false) {
        initial = agent
        self.isInDetailColumn = isInDetailColumn
    }

    private var agent: AgentsResponse.Row {
        guard let fresh = detail?.agent else { return initial }
        var row = initial
        row.name = fresh.name
        row.phone = fresh.phone
        row.email = fresh.email
        row.relationshipStatus = fresh.relationshipStatus
        row.savedContactAt = fresh.savedContactAt
        row.relistedAfterContactAt = fresh.relistedAfterContactAt
        row.relistedCount = fresh.relistedCount
        row.portfolioEngagement = fresh.portfolioEngagement
        row.brokerage = fresh.brokerage?.nilIfBlank ?? detail?.brokerage ?? initial.brokerage
        return row
    }

    @Environment(AppState.self) private var appState
    @State private var showEdit = false

    @State private var detail: AgentDetailResponse?
    @State private var loadError: String?
    @State private var openListing: Listing?
    @State private var openBooking: Booking?
    @State private var contactError: String?
    @State private var logSheet: LogRequest?
    @State private var portfolio: PortfolioBuilderStart?
    /// Set when Call is tapped, so coming back from the phone call asks how it
    /// went — the web's "how did it go?" prompt.
    @State private var callTappedAt: Date?
    @State private var callStarted = false

    private struct LogRequest: Identifiable {
        let afterCall: Bool
        var id: Bool { afterCall }
    }

    /// True when this fills the Mac window's detail column rather than a phone
    /// sheet. Drops the `NavigationStack` and the Done button, which only mean
    /// anything in a sheet; the content is identical either way.
    var isInDetailColumn = false

    var body: some View {
        screen
            .navigationStackIfNeeded(isInDetailColumn)
    }

    private var screen: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                header
                if let error = loadError {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
                listings
                bookings
                timeline
                callerID
            }
            .padding(.vertical, 12)
        }
        .skeuoBackground()
        .navigationTitle(agent.displayName)
        .titleDisplay(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                if !isInDetailColumn { Button("Done") { close() } }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Edit") { showEdit = true }
                    .disabled(detail == nil)
            }
        }
        .task { await load() }
        .sheet(isPresented: $showEdit) {
            if let current = detail?.agent {
                EditAgentSheet(agent: current) { deleted in
                    Task {
                        if deleted {
                            await appState.agents.load(force: true)
                            dismiss()
                        } else {
                            await reload()
                            await appState.agents.load(force: true)
                        }
                    }
                }
            }
        }
        .sheet(item: $openListing) { listing in
            LeadListingSheet(listing: listing, agent: detail?.agent)
        }
        .sheet(item: $openBooking) { booking in
            BookingDetailView(booking: booking)
        }
        // "Create portfolio": the builder, prefilled for this agent.
        .sheet(item: $portfolio) { PortfolioBuilderView(start: $0) }
        .sheet(item: $logSheet) { request in
            LogInteractionSheet(agentId: agent.id, agentName: agent.displayName, afterCall: request.afterCall) {
                Task { await reload() }
            }
        }
        // iOS asks "Call…?" first. Only leaving the app right after the tap
        // means a call was really placed; cancelling that alert never does.
        .onReceive(NotificationCenter.default.publisher(for: Platform.didLeaveForeground)) { _ in
            if let callTappedAt, Date().timeIntervalSince(callTappedAt) < 20 { callStarted = true }
            callTappedAt = nil
        }
        .onReceive(NotificationCenter.default.publisher(for: Platform.didEnterForeground)) { _ in
            guard callStarted else { return }
            callStarted = false
            logSheet = LogRequest(afterCall: true)
        }
    }

@Environment(\.dismiss) private var dismiss
private func close() { dismiss() }

// MARK: - Header

private var header: some View {
    VStack(alignment: .leading, spacing: 8) {
        AgentRow(
            name: agent.displayName,
            phone: agent.phone,
            subtitle: detail?.brokerage ?? agent.brokerage,
            relationshipStatus: agent.relationshipStatus,
            signals: agent.signals
        )

        contactButtons

        lookupButtons

        if let email {
            Text(email)
                .font(.footnote)
                .foregroundStyle(Theme.tertiaryText)
                .lineLimit(1)
                .textSelection(.enabled)
        }

        if let contactError {
            Text(contactError)
                .font(.caption)
                .foregroundStyle(Theme.danger)
        }
    }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .padding(.horizontal, 16)
    }

    // MARK: - Contact

    // The directory row may lack what the detail has (the follow-up board
    // opens this sheet without an email), so the loaded agent fills in.
    private var phoneDigits: String? {
        (agent.phone ?? detail?.agent.phone)?.filter(\.isNumber).nilIfBlank
    }

    private var email: String? {
        (agent.email ?? detail?.agent.email)?.nilIfBlank
    }

    /// Call, text, email — whichever the agent can be reached by.
    @ViewBuilder
    private var contactButtons: some View {
        if phoneDigits != nil || email != nil {
            HStack(spacing: 8) {
                if let digits = phoneDigits, let url = URL(string: "tel://\(digits)") {
                    Button {
                        callTappedAt = Date()
                        Platform.open(url)
                    } label: { contactLabel("Call", "phone.fill") }
                        .buttonStyle(.plain)
                    Button { text(digits) } label: { contactLabel("Text", "message.fill", prominent: true) }
                        .buttonStyle(.plain)
                }
                if let email, let url = URL(string: "mailto:\(email)") {
                    Link(destination: url) { contactLabel("Email", "envelope.fill") }
                }
            }
        }
    }

    /// The web's Google and Save contact buttons. Google is a plain link, so
    /// it opens in the browser rather than inside the app.
    @ViewBuilder
    private var lookupButtons: some View {
        let name = agent.name?.nilIfBlank
        let canSave = phoneDigits != nil || email != nil
        if name != nil || canSave {
            VStack(spacing: 8) {
            HStack(spacing: 8) {
                if let name, let url = Self.googleURL(for: name) {
                    Link(destination: url) { contactLabel("Google", "magnifyingglass") }
                }
                if canSave {
                    Button {
                        FileHandoff.saveContact(name: name, phone: agent.phone ?? detail?.agent.phone, email: email)
                    } label: { contactLabel("Save contact", "person.crop.circle.badge.plus") }
                        .buttonStyle(.plain)
                }
            }
            // Opens the builder prefilled for this agent; sends nothing.
            Button {
                portfolio = .new(agent: PortfolioAgentMatch(
                    id: agent.id,
                    name: agent.name,
                    phone: agent.phone ?? detail?.agent.phone,
                    email: email
                ))
            } label: { contactLabel("Create portfolio", "link") }
                .buttonStyle(.plain)
            }
        }
    }

    /// "<name> real estate oregon", as the web searches.
    private static func googleURL(for name: String) -> URL? {
        var components = URLComponents(string: "https://www.google.com/search")
        components?.queryItems = [URLQueryItem(name: "q", value: "\(name) real estate oregon")]
        return components?.url
    }

    private func contactLabel(_ title: String, _ symbol: String, prominent: Bool = false) -> some View {
        Label(title, systemImage: symbol)
            .font(.subheadline.weight(.semibold))
            .frame(maxWidth: .infinity)
            .frame(height: 44)
            .background {
                if prominent {
                    RaisedGloss(shape: RoundedRectangle(cornerRadius: 10, style: .continuous))
                } else {
                    RaisedPanel(shape: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .foregroundStyle(Theme.primaryText)
    }

    /// Opens Messages to this agent with nothing written. Only a text that
    /// actually went out is recorded, and then the timeline is refreshed.
    private func text(_ digits: String) {
        contactError = nil
        MessageComposer.present(recipients: [digits], body: "") { outcome in
            switch outcome {
            case .unavailable:
                contactError = "This iPhone can't send texts right now."
            case .cancelled:
                break
            case .sent:
                Task {
                    do {
                        try await APIClient.shared.confirmAgentTextSent(agentId: agent.id)
                        await reload()
                    } catch {
                        contactError = "The text went out, but recording it failed: "
                            + ((error as? APIError)?.errorDescription ?? error.localizedDescription)
                    }
                }
            }
        }
    }

    // MARK: - Listings and bookings

    @ViewBuilder
    private var listings: some View {
        let listings = detail?.listings ?? []
        if !listings.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                sectionTitle("Listings (\(listings.count))")
                ForEach(listings) { listing in
                    Button { openListing = listing } label: { ListingRow(listing: listing) }
                        .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
            .padding(.horizontal, 16)
        }
    }

    @ViewBuilder
    private var bookings: some View {
        let bookings = detail?.bookings ?? []
        if !bookings.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                sectionTitle("Bookings (\(bookings.count))")
                ForEach(bookings) { booking in
                    Button { openBooking = booking } label: { BookingRow(booking: booking) }
                        .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
            .padding(.horizontal, 16)
        }
    }

    // MARK: - Timeline

    @ViewBuilder
    private var timeline: some View {
        let entries = detail?.timeline ?? []
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                sectionTitle("History")
                Spacer(minLength: 0)
                Button {
                    logSheet = LogRequest(afterCall: false)
                } label: {
                    Label("Add interaction", systemImage: "plus")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 10)
                        .frame(height: 30)
                        .background(RaisedGloss(shape: Capsule()))
                        .foregroundStyle(Theme.primaryText)
                }
                .buttonStyle(.plain)
            }

            if entries.isEmpty, detail != nil {
                Text("Nothing logged yet.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.tertiaryText)
            }

            ForEach(entries) { entry in
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: icon(entry))
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                        .frame(width: 18)
                        .padding(.top, 3)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(summary(entry))
                            .font(.subheadline)
                            .foregroundStyle(Theme.primaryText)
                        if let note = (entry.note ?? entry.body)?.nilIfBlank {
                            Text(note)
                                .font(.caption)
                                .foregroundStyle(Theme.secondaryText)
                                .lineLimit(entry.kind == "queued" ? 1 : nil)
                        }
                        Text(detailLine(entry))
                            .font(.caption2)
                            .foregroundStyle(Theme.tertiaryText)
                    }
                    Spacer(minLength: 0)
                    if let badge = badge(entry) {
                        BadgeChip(text: badge)
                    }
                }
                .opacity(entry.kind == "queued" ? 0.7 : 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .padding(.horizontal, 16)
    }

    // The wording below is the web's (AgentDetailDialog.tsx): each row reads as
    // the thing that happened, not as the template that was used.

    private func summary(_ entry: AgentDetailResponse.Entry) -> String {
        let outbound = entry.direction != "inbound"
        switch entry.kind {
        case "send":
            let verb = entry.channel == "email" ? "Emailed them" : "Texted them"
            return entry.listingAddress?.nilIfBlank.map { "\(verb) about \($0)" } ?? verb
        case "queued":
            let what = entry.channel == "email" ? "Email queued" : "Text queued"
            return entry.listingAddress?.nilIfBlank.map { "\(what) about \($0)" } ?? what
        default:
            let base: String
            switch entry.channel {
            case "call": base = outbound ? "Called them" : "They called"
            case "text": base = outbound ? "Texted them" : "They texted"
            case "email": return outbound ? "Emailed them" : "They emailed"
            case "instagram_dm": return outbound ? "Sent them an Instagram DM" : "They sent an Instagram DM"
            case "in_person": return "Met in person"
            default: return "Other"
            }
            guard let outcome = entry.outcome?.nilIfBlank else { return base }
            return "\(base) · \(outcome.replacingOccurrences(of: "_", with: " "))"
        }
    }

    private func detailLine(_ entry: AgentDetailResponse.Entry) -> String {
        var parts: [String] = []
        if entry.kind == "send" {
            if let preset = entry.presetName?.nilIfBlank { parts.append(preset) }
            if let type = entry.type?.nilIfBlank {
                parts.append(type == "follow_up" ? "Follow-up" : "Initial outreach")
            }
        }
        parts.append(when(entry))
        if entry.kind == "interaction", let address = entry.listingAddress?.nilIfBlank { parts.append(address) }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func icon(_ entry: AgentDetailResponse.Entry) -> String {
        if entry.kind == "queued" { return "clock" }
        switch entry.channel {
        case "call": return entry.direction == "inbound" ? "phone.arrow.down.left" : "phone"
        case "text", "sms": return "message"
        case "email": return "envelope"
        case "instagram_dm": return "camera"
        default: return "person.2"
        }
    }

    private func badge(_ entry: AgentDetailResponse.Entry) -> String? {
        if entry.kind == "queued" { return "Queued" }
        if entry.pending ?? false { return "Unconfirmed" }
        guard entry.kind == "send" else { return nil }
        if let result = entry.result, result != "pending" { return result.relationshipLabel }
        return entry.respondedAt != nil ? "Replied" : nil
    }

    private func when(_ entry: AgentDetailResponse.Entry) -> String {
        guard let at = entry.at, let date = DateFormatting.parse(at) else { return "" }
        return DateFormatting.dayTime.string(from: date)
    }

    // MARK: - Caller ID

    @ViewBuilder
    private var callerID: some View {
        if let label = agent.callerLabel?.nilIfBlank {
            VStack(alignment: .leading, spacing: 4) {
                sectionTitle("Caller ID")
                Text(label)
                    .font(.subheadline)
                    .foregroundStyle(Theme.primaryText)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
            .padding(.horizontal, 16)
        }
    }

    private func sectionTitle(_ text: String) -> some View {
        SkeuoSectionHeader(text)
    }

    /// After something was logged: the timeline has a new row.
    private func reload() async {
        if let fresh = try? await APIClient.shared.agentDetail(agent.id) { detail = fresh }
    }

    private func load() async {
        guard detail == nil else { return }
        do {
            detail = try await APIClient.shared.agentDetail(agent.id)
        } catch let apiError as APIError {
            loadError = apiError.errorDescription
        } catch {
            loadError = error.localizedDescription
        }
    }
}
