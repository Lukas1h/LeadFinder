import SwiftUI

/// The full Leads list: same sections, order and badges as the web Leads page.
/// Read-only in Phase 2 — Text and Pass arrive with the texting phase.
struct LeadsView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.scenePhase) private var scenePhase

    /// Sections the server marked collapsed (just "Unlikely matches") start
    /// closed, matching the web page.
    @State private var collapsed: Set<String> = []
    /// Which "Agents you know" group is showing: "all", or clients, interested,
    /// warm, office (the web's tabs on that section).
    @State private var knownFilter = "all"
    @State private var didSetInitialCollapse = false
    @State private var openLead: LeadsResponse.Group?
    @State private var contactKey: String?
    @State private var marketCache = DerivedCache<MarketKey, [LeadsResponse.Market]>()

    private struct MarketKey: Equatable {
        let markets: [String]
        let textingMarkets: String
    }

    /// The markets this phone texts (TextingLine.swift), read raw so changing
    /// them in Settings re-renders the tabs here. Empty = every market.
    @AppStorage(TextingLine.marketsKey) private var textingMarkets = ""
    /// Pushed inside another stack (the iPhone's Menu or Home) rather than
    /// standing as its own tab: no NavigationStack of its own.
    var embedded = false

    var body: some View {
        Group {
            Group {
                if let auto = appState.autoOutreach.status(for: appState.leadsMarket), auto.isAutomated {
                    AutoOutreachPanel(
                        market: appState.leadsMarket,
                        marketLabel: marketList.first { $0.key == appState.leadsMarket }?.label ?? appState.leadsMarket,
                        footer: automatedNewAgents.isEmpty ? nil : AnyView(newAgentsSection(automatedNewAgents)),
                        onRefresh: { await appState.leads.load(force: true) }
                    )
                    .id(appState.leadsMarket)
                } else if let leads = appState.leads.value {
                    leadsList(leads)
                        .id(appState.leadsMarket)
                } else if appState.leads.error != nil {
                    loadFailure
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            // The tabs ride in a top safe-area bar instead of sitting in a
            // VStack above the list: the scroll view is then the screen's
            // primary scroll view, so the nav bar collapses with it and the
            // cards scroll under the bar rather than over or through it.
            // Outside the list, so a market switch only swaps the cards.
            .modifier(TopBar { marketTabs.padding(.top, 4).padding(.bottom, 10) })
            .skeuoBackground()
            .navigationTitle("Leads")
            // Inline, not large: the large title collapsing over the pinned
            // market picker made the top of the list jump (Lukas, 2026-11-19).
            // `titleDisplay` is the platform's version (a Mac has no such mode).
            .titleDisplay(.inline)
            .sheet(item: $openLead) { group in
                LeadDetailView(group: group)
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
            }
            .task {
                #if DEBUG
                // `-lead-detail` opens the first lead straight away, so the detail
                // screen can be screenshotted without anyone tapping. It waits for
                // the data, because at first appear there is nothing to push.
                guard DebugLaunchArguments.opensLeadDetail else { return }
                for _ in 0..<60 {
                    if let first = appState.leads.value?.sections.first?.groups.first {
                        if DebugLaunchArguments.opensContact {
                            contactKey = first.key
                        } else {
                            openLead = first
                        }
                        return
                    }
                    try? await Task.sleep(for: .milliseconds(250))
                }
                #endif
            }
            // Back in the app after a while: refetch the board on screen, so
            // a phone that kept the app alive for hours doesn't sit on an old
            // order (load() skips it when the copy is under two minutes old).
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await appState.leads.load() } }
            }
            .alert(
                "Text not recorded",
                isPresented: Binding(get: { appState.leadsAlert != nil }, set: { if !$0 { appState.leadsAlert = nil } })
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(appState.leadsAlert ?? "")
            }
            // The automated-texting panel replaces an automated market's
            // board; asked per market and polled while the tab is on screen.
            .task(id: appState.leadsMarket) {
                await appState.autoOutreach.refresh(market: appState.leadsMarket)
                appState.autoOutreach.startPolling(market: appState.leadsMarket)
            }
            .onDisappear { appState.autoOutreach.stopPolling() }
            .onReceive(NotificationCenter.default.publisher(for: .leadsDidChange)) { _ in
                Task { await appState.leads.load(force: true) }
            }
            .task {
                await appState.leads.load()
                // The other two markets in the background, so switching tabs
                // shows cards straight away instead of a spinner.
                await appState.preloadLeadMarkets()
            }
            .task {
                guard !didSetInitialCollapse else { return }
                didSetInitialCollapse = true
                collapsed = Set(
                    (appState.leads.value?.sections ?? [])
                        .filter(\.collapsed)
                        .map(\.key)
                )
            }
        }
        .navigationStackIfNeeded(embedded)
    }

    /// An automated market's new licensees, shown under its sending panel so
    /// they can still be texted by hand.
    private var automatedNewAgents: [LeadsResponse.NewAgentLead] {
        appState.leads.value?.newAgents ?? []
    }

    private func leadsList(_ leads: LeadsResponse) -> some View {
        let newAgents = leads.newAgents ?? []
        // The web puts "Newly licensed" right below "Agents you know"; with no
        // such section it leads the board.
        let hasKnown = leads.sections.contains { $0.key == "known" }

        return ScrollView {

            LazyVStack(spacing: 14, pinnedViews: []) {
                ErrorBanner(
                    message: appState.leads.error,
                    onRetry: { Task { await appState.leads.load(force: true) } }
                )
                .padding(.horizontal, 16)

                header(leads.counts)

                if !newAgents.isEmpty && !hasKnown {
                    newAgentsSection(newAgents)
                }

                // Every card is its own child of the LazyVStack. Wrapping a
                // section's cards in a VStack made the whole section one lazy
                // item, so opening Leads built all ~300 Backup cards at once.
                ForEach(leads.sections) { section in
                    sectionHeader(section)
                    if !collapsed.contains(section.key) {
                        if section.key == "known" { knownTabs(section.groups) }
                        let groups = section.key == "known" && knownFilter != "all"
                            ? section.groups.filter { $0.knownGroup == knownFilter }
                            : section.groups
                        ForEach(Array(groups.enumerated()), id: \.element.id) { offset, group in
                            card(group)
                                .onAppear { prefetchPhotos(after: offset, in: groups) }
                        }
                    }
                    if section.key == "known" && !newAgents.isEmpty {
                        newAgentsSection(newAgents)
                    }
                }

                if leads.sections.isEmpty && newAgents.isEmpty {
                    EmptyStateView(
                        icon: "sparkles",
                        title: "No open leads",
                        message: "Nothing is waiting on you right now."
                    )
                }
            }
            .padding(.vertical, 12)
        }
        .refreshable { await appState.leads.load(force: true) }
    }

    /// Brand-new licensees: agents with no listing of their own, one card each.
    /// Collapsed under its own key, like any server section.
    @ViewBuilder
    private func newAgentsSection(_ newAgents: [LeadsResponse.NewAgentLead]) -> some View {
        sectionHeader(label: "Newly licensed", count: newAgents.count, key: "new_agents")
        if !collapsed.contains("new_agents") {
            ForEach(newAgents) { lead in
                NewAgentCard(lead: lead).equatable()
                    .padding(.horizontal, 16)
            }
        }
    }

    /// The web's tabs over "Agents you know", in its order. Clients are people
    /// who have paid for a shoot; "Same office" are strangers at a client's
    /// brokerage. Only shown when there's more than one group to switch between.
    @ViewBuilder
    private func knownTabs(_ groups: [LeadsResponse.Group]) -> some View {
        let order: [(key: String, label: String)] = [
            ("clients", "Clients"), ("interested", "Interested"), ("warm", "Warm"), ("office", "Same office"),
        ]
        let present = order.filter { entry in groups.contains { $0.knownGroup == entry.key } }
        if present.count > 1 {
            let tabs = [("all", "All", groups.count)]
                + present.map { entry in (entry.key, entry.label, groups.filter { $0.knownGroup == entry.key }.count) }
            let active = tabs.contains { $0.0 == knownFilter } ? knownFilter : "all"
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(tabs, id: \.0) { key, label, count in
                        let selected = key == active
                        Button {
                            withAnimation(.snappy(duration: 0.2)) { knownFilter = key }
                        } label: {
                            HStack(spacing: 6) {
                                Text(label)
                                Text("\(count)")
                                    .font(.caption.weight(.semibold).monospacedDigit())
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1)
                                    .background(RecessedWell(shape: Capsule()))
                            }
                            .font(.subheadline.weight(.medium))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background {
                                if selected {
                                    RaisedGloss(shape: Capsule())
                                } else {
                                    RaisedPanel(shape: Capsule())
                                }
                            }
                            .foregroundStyle(selected ? Skeuo.ink : Theme.primaryText)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
            }
            .scrollClipDisabled()
        }
    }

    /// Local | Regional | each shooter market (Portland, Coast), as on the
    /// web (lib/markets.ts; the server's `markets` list drives the segments).
    /// A plain segmented control, like Home's funnel picker. Switching shows
    /// the market's cached board at once and refreshes it behind.
    @ViewBuilder
    private var marketTabs: some View {
        Group {
            if marketList.count <= 4 {
                Picker("Market", selection: marketBinding) {
                    ForEach(marketList) { market in
                        Text(market.label).tag(market.key)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .padding(.horizontal, 16)
            } else {
                // Many markets: a scrolling row of capsule chips (label + count).
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(marketList) { market in
                                marketChip(market).id(market.key)
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                    .onAppear { proxy.scrollTo(appState.leadsMarket, anchor: .center) }
                }
            }
        }
        .sensoryFeedback(.selection, trigger: appState.leadsMarket)
        .onAppear(perform: dropPausedMarket)
        .onChange(of: appState.leadMarkets.map(\.key)) { dropPausedMarket() }
        // Picking this phone's markets in Settings can drop the tab that's open.
        .onChange(of: textingMarkets) { dropPausedMarket() }
    }

    private var marketBinding: Binding<String> {
        Binding(
            get: { appState.leadsMarket },
            set: { selectMarket($0) }
        )
    }

    private func selectMarket(_ key: String) {
        guard key != appState.leadsMarket else { return }
        appState.leadsMarket = key
        Task { await appState.leads.load() }
    }

    /// A market that isn't a tab any more — paused server-side, or one this
    /// phone doesn't text (TextingLine) — falls back to the first tab it has.
    /// Before the server's list has landed there's nothing to judge against.
    private func dropPausedMarket() {
        guard !appState.leadMarkets.isEmpty else { return }
        let list = marketList
        guard let first = list.first?.key,
              !list.contains(where: { $0.key == appState.leadsMarket })
        else { return }
        selectMarket(first)
    }

    private func marketChip(_ market: LeadsResponse.Market) -> some View {
        let selected = market.key == appState.leadsMarket
        return Button {
            withAnimation(.snappy(duration: 0.2)) { selectMarket(market.key) }
        } label: {
            HStack(spacing: 5) {
                Text(market.label)
                if market.count > 0 {
                    Text("\(market.count)")
                        .foregroundStyle(selected ? Theme.primaryText.opacity(0.7) : Theme.tertiaryText)
                }
            }
            .font(.subheadline.weight(selected ? .semibold : .medium))
            .foregroundStyle(selected ? Theme.primaryText : Theme.secondaryText)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background {
                if selected {
                    RaisedGloss(shape: Capsule())
                } else {
                    RaisedPanel(shape: Capsule())
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    /// The server's markets (labels and counts are the same on every
    /// market's response, so use whichever is loaded), else the known four
    /// until the first board lands.
    ///
    /// On a phone with its markets picked (TextingLine), only those are tabs —
    /// the Sacramento phone has no business on the Portland board. A pick that
    /// matches nothing the server sent (a new market, a stale key) is ignored
    /// rather than leaving the screen with no tabs at all.
    private var marketList: [LeadsResponse.Market] {
        let source = appState.leadMarkets
        let key = MarketKey(
            markets: source.map { "\($0.key)|\($0.label)|\($0.count)|\($0.newAgents ?? -1)" },
            textingMarkets: textingMarkets
        )
        return marketCache.value(for: key) {
            let all = source.isEmpty
                ? [
                    LeadsResponse.Market(key: "local", label: "Local", count: 0),
                    LeadsResponse.Market(key: "regional", label: "Regional", count: 0),
                    LeadsResponse.Market(key: "portland", label: "Portland", count: 0),
                    LeadsResponse.Market(key: "central_coast", label: "Coast", count: 0),
                    LeadsResponse.Market(key: "sacramento", label: "Sacramento", count: 0),
                ]
                : source
            let picked = TextingLine.parse(textingMarkets)
            guard !picked.isEmpty else { return all }
            let own = all.filter { picked.contains($0.key) }
            return own.isEmpty ? all : own
        }
    }

    private func header(_ counts: LeadsResponse.Counts) -> some View {
        HStack(spacing: 6) {
            Text("\(counts.agents) agents · \(counts.listings) listings")
            if counts.queued > 0 {
                Text("·")
                HStack(spacing: 4) {
                    StatusLight(.attention, size: 6)
                    Text("\(counts.queued) queued").foregroundStyle(Theme.primaryText)
                }
            }
            if let fresh = marketList.first(where: { $0.key == appState.leadsMarket })?.newAgents, fresh > 0 {
                // Brand-new agents (first seen today) in this market.
                Text("·")
                Text("+\(fresh) new today").foregroundStyle(Theme.primaryText)
            }
            Spacer(minLength: 0)
        }
        .font(.footnote.weight(.medium))
        .foregroundStyle(Theme.secondaryText)
        .padding(.horizontal, 16)
    }

    private func sectionHeader(_ section: LeadsResponse.Section) -> some View {
        sectionHeader(label: section.label, count: section.groups.count, key: section.key)
    }

    /// A collapsible section header. Shared so the new-agent section (which
    /// isn't a server `Section`) looks and behaves exactly like the rest.
    private func sectionHeader(label: String, count: Int, key: String) -> some View {
        let isCollapsed = collapsed.contains(key)
        return Button {
            withAnimation(.snappy(duration: 0.22)) {
                if isCollapsed { collapsed.remove(key) } else { collapsed.insert(key) }
            }
        } label: {
            HStack(spacing: 6) {
                SkeuoSectionHeader(label)
                Text("\(count)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.tertiaryText)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(RecessedWell(shape: Capsule()))
                Spacer(minLength: 0)
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(Theme.tertiaryText)
                    .rotationEffect(.degrees(isCollapsed ? -90 : 0))
            }
            .contentShape(Rectangle())
            .padding(.horizontal, 16)
            .padding(.top, 6)
        }
        .buttonStyle(.plain)
    }

    private func card(_ group: LeadsResponse.Group) -> some View {
        Button { openLead = group } label: {
            LeadCard(
                group: group,
                openContactOnAppear: DebugLaunchArguments.opensContact && contactKey == group.key
            )
            .equatable()
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 16)
    }

    /// The first photo of the next few cards, so they're loaded by the time
    /// they scroll into view.
    private func prefetchPhotos(after offset: Int, in groups: [LeadsResponse.Group]) {
        let upcoming = groups.dropFirst(offset + 1).prefix(4)
        let urls = upcoming.compactMap { PhotoSampling.card($0.best.photos ?? []).first.flatMap(PhotoSize.card.url) }
        ImagePipeline.shared.prefetch(urls, maxPixel: PhotoSize.card.maxPixel)
    }

    private var loadFailure: some View {
        VStack(spacing: 14) {
            EmptyStateView(
                icon: "wifi.exclamationmark",
                title: "Couldn't load leads",
                message: appState.leads.error
            )
            Button("Try again") {
                Task { await appState.leads.load(force: true) }
            }
            .buttonStyle(.skeuo(prominent: true))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
/// Posted after a card's Save or Pass lands, so the list can refetch and drop
/// the card rather than leaving a row that no longer exists.
extension Notification.Name {
    static let leadsDidChange = Notification.Name("leadsDidChange")
}

/// Pins content below the navigation bar. On iOS 26+ a `safeAreaBar`, which
/// joins the nav bar's Liquid Glass scroll-edge effect; earlier, a safe-area
/// inset on the system bar material. The Mac has no safe-area bar, so it takes
/// the inset at every version.
private struct TopBar<Bar: View>: ViewModifier {
    @ViewBuilder var bar: () -> Bar

    func body(content: Content) -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            content.safeAreaBar(edge: .top, spacing: 0) { bar() }
        } else {
            inset(content)
        }
        #else
        inset(content)
        #endif
    }

    @ViewBuilder
    private func inset(_ content: Content) -> some View {
        content.safeAreaInset(edge: .top, spacing: 0) {
            bar().frame(maxWidth: .infinity).background(RaisedGloss(shape: Rectangle()))
        }
    }
}
