import SwiftUI

/// The iPhone's tab bar: Inbox, Outreach, Agents, Jobs, More.
///
/// iOS only — the Mac app has a sidebar (`Mac/RootView.swift`) rather than tabs,
/// and a `TabView` is not what a Mac window wants.
///
/// Outreach-first since 2026-12-09 (same five sections as the web app): Inbox
/// is the default and carries Follow up as its second segment; Outreach is the
/// per-market auto-outreach dashboard with templates a push away; Agents holds
/// portfolio links; Jobs is the schedule with bookings; More lists the rest.
/// The classic dashboard (HomeView) is gone. `-tab N` follows this order
/// (0 = Inbox … 4 = More).
enum AppTab: Int, Hashable, CaseIterable {
    case inbox
    case outreach
    case agents
    case jobs
    case more

    var title: String {
        switch self {
        case .inbox: "Inbox"
        case .outreach: "Outreach"
        case .agents: "Agents"
        case .jobs: "Jobs"
        case .more: "More"
        }
    }

    var icon: String {
        switch self {
        case .inbox: "tray"
        case .outreach: "paperplane"
        case .agents: "person.2"
        case .jobs: "calendar"
        case .more: "ellipsis.circle"
        }
    }
}

extension EnvironmentValues {
    /// Switches the iPhone's tab bar. A no-op outside RootTabView.
    @Entry var selectTab: @MainActor (AppTab) -> Void = { _ in }
    /// Pushes a route onto the enclosing screen's NavigationStack path. A
    /// no-op where the stack has no path to append to.
    @Entry var openRoute: @MainActor (AnyHashable) -> Void = { _ in }
}

#if os(iOS)

struct RootTabView: View {
    @Environment(AppState.self) private var appState
    @State private var selection: AppTab = .inbox

    var body: some View {
        TabView(selection: $selection) {
            InboxTab()
                .tabItem { Label(AppTab.inbox.title, systemImage: AppTab.inbox.icon) }
                .badge(appState.inbox.totalUnread)
                .tag(AppTab.inbox)

            OutreachTab()
                .tabItem { Label(AppTab.outreach.title, systemImage: AppTab.outreach.icon) }
                .tag(AppTab.outreach)

            AgentsView()
                .tabItem { Label(AppTab.agents.title, systemImage: AppTab.agents.icon) }
                .tag(AppTab.agents)

            ScheduleView()
                .tabItem { Label(AppTab.jobs.title, systemImage: AppTab.jobs.icon) }
                .tag(AppTab.jobs)

            MenuView()
                .tabItem { Label(AppTab.more.title, systemImage: AppTab.more.icon) }
                .tag(AppTab.more)
        }
        .tint(Theme.accent)
        .environment(\.selectTab) { selection = $0 }
        // Whenever the schedule or the bookings reload, re-plan the alerts.
        .onChange(of: appState.schedule.fetchedAt) { Task { await appState.syncNotifications() } }
        .onChange(of: appState.bookings.fetchedAt) { Task { await appState.syncNotifications() } }
        // The Inbox badge needs the inbox before that tab is ever opened.
        .task { await appState.inbox.refresh() }
        .task {
            #if DEBUG
            // `-tab 2` or `-tab:2` opens straight to a tab, so a build can be
            // screenshotted without anyone tapping. Debug builds only.
            if let tab = DebugLaunchArguments.tab {
                selection = tab
            }
            #endif
        }
    }
}

/// The Inbox tab: the message threads, with Follow up as a second segment
/// ("Needs follow-up"). InboxView brings its own NavigationStack, so the
/// switch sits above it rather than in its toolbar.
struct InboxTab: View {
    enum Segment: Hashable { case messages, followUp }
    @State private var segment: Segment = .messages

    var body: some View {
        VStack(spacing: 0) {
            Picker("Inbox", selection: $segment) {
                Text("Messages").tag(Segment.messages)
                Text("Follow up").tag(Segment.followUp)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Theme.background)

            switch segment {
            case .messages: InboxView()
            case .followUp: FollowUpTab()
            }
        }
        .background(Theme.background)
        #if DEBUG
        .task { if DebugLaunchArguments.followUpTab != nil { segment = .followUp } }
        #endif
    }
}

/// The Outreach tab: per-market auto-outreach status, portfolio activity and
/// today's to-do (DashboardView), with sent messages and templates a push away.
struct OutreachTab: View {
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            DashboardView()
                .appDestinations()
                .toolbar {
                    ToolbarItem(placement: .trailingBar) {
                        NavigationLink(value: SentMessagesRoute()) {
                            Label("Sent & templates", systemImage: "doc.text")
                        }
                    }
                }
        }
        .environment(\.openRoute) { path.append($0) }
    }
}

// MARK: - Routes shared by Outreach and More

/// Leads, pushed (it left the tab bar on 2026-12-08). With a market, that
/// market is picked first.
struct LeadsRoute: Hashable {
    var market: String?
    init(market: String? = nil) { self.market = market }
}

struct SentMessagesRoute: Hashable {
    init() {}
}

/// Pushes Leads after picking the route's market.
private struct LeadsDestination: View {
    @Environment(AppState.self) private var appState
    let route: LeadsRoute

    var body: some View {
        LeadsView(embedded: true)
            .onAppear {
                if let market = route.market { appState.leadsMarket = market }
            }
    }
}

extension View {
    /// Every page Outreach and More can push. Register once
    /// per stack, at its root.
    func appDestinations() -> some View {
        self
            .navigationDestination(for: LeadsRoute.self) { LeadsDestination(route: $0) }
            .navigationDestination(for: AgentsRoute.self) { _ in AgentsView(embedded: true) }
            .navigationDestination(for: PortfolioLinksRoute.self) { _ in PortfolioLinksView() }
            .navigationDestination(for: BookingsRoute.self) { _ in BookingsView() }
            .navigationDestination(for: FinancesRoute.self) { FinancesView(tab: $0.tab) }
            .navigationDestination(for: FollowUpRoute.self) { _ in FollowUpView() }
            .navigationDestination(for: FlambientRoute.self) { _ in FlambientView() }
            .navigationDestination(for: SentMessagesRoute.self) { _ in MessagesView(embedded: true) }
    }
}

/// Follow up, the Inbox tab's second segment: the feed list in its own stack.
/// Agents and portfolio links are the Agents tab now.
struct FollowUpTab: View {
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            FollowUpView()
                .navigationDestination(for: AgentsRoute.self) { _ in AgentsView(embedded: true) }
                .navigationDestination(for: PortfolioLinksRoute.self) { _ in PortfolioLinksView() }
        }
    }
}

/// The agent directory, pushed from More or the Outreach dashboard.
struct AgentsRoute: Hashable {
    init() {}
}

#endif

#if DEBUG
enum DebugLaunchArguments {
    /// Both `-tab 2` and `-tab:2`, because both read naturally and a build script
    /// shouldn't have to care which one it used.
    static var tab: AppTab? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(where: { $0.hasPrefix("-tab") }) else { return nil }

        let afterColon = arguments[flag].contains(":") ? arguments[flag].split(separator: ":").last.map(String.init) : nil
        let next = flag + 1 < arguments.count ? arguments[flag + 1] : nil
        let value = afterColon ?? next

        guard let value, let index = Int(value) else { return nil }
        return AppTab(rawValue: index)
    }

    static var opensLeadDetail: Bool {
        ProcessInfo.processInfo.arguments.contains("-lead-detail")
    }

    /// `-contact` opens the Contact sheet on the first lead, for screenshotting.
    static var opensContact: Bool {
        ProcessInfo.processInfo.arguments.contains("-contact")
    }

    /// `-agent` opens the first agent's detail sheet on arrival.
    static var opensAgent: Bool {
        ProcessInfo.processInfo.arguments.contains("-agent")
    }

    /// `-templates` opens the Messages tab's template list on arrival.
    static var opensTemplates: Bool {
        ProcessInfo.processInfo.arguments.contains("-templates")
    }

    /// `-bookings` opens the Jobs tab's bookings page on arrival.
    static var opensBookings: Bool {
        ProcessInfo.processInfo.arguments.contains("-bookings")
    }

    private static func value(after flag: String) -> String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }

    /// `-finances jobs` opens Finances from Home on that tab.
    static var financesTab: FinanceTab? { value(after: "-finances").flatMap(FinanceTab.init(rawValue:)) }

    /// `-finance-form expense|trip` opens that form over Finances.
    static var financeForm: String? { value(after: "-finance-form") }

    /// `-booking <id>` opens that booking's detail sheet from Home.
    static var bookingId: String? { value(after: "-booking") }

    /// `-scroll-bottom` opens the booking sheet scrolled to its end.
    static var scrollsToBottom: Bool {
        ProcessInfo.processInfo.arguments.contains("-scroll-bottom")
    }

    /// `-follow-up [feed key]` opens the Inbox tab's Follow up segment, on that feed.
    static var followUpTab: String? { value(after: "-follow-up") }

    /// `-portfolio` opens the portfolio links in the Agents tab; its value
    /// (`-portfolio-open edit|new`) opens the builder on top, for screenshots.
    static var opensPortfolio: Bool {
        ProcessInfo.processInfo.arguments.contains("-portfolio")
    }

    static var portfolioOpen: String? { value(after: "-portfolio-open") }

    /// `-portfolio-activity` opens the first link's activity.
    static var opensPortfolioActivity: Bool {
        ProcessInfo.processInfo.arguments.contains("-portfolio-activity")
    }

    /// `-no-alert-prompt` skips asking for notification permission, which
    /// would otherwise cover a fresh simulator's first screenshot.
    static var skipsAlertPrompt: Bool {
        ProcessInfo.processInfo.arguments.contains("-no-alert-prompt")
    }
}
#endif