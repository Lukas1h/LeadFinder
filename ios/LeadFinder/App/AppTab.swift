import SwiftUI

/// The iPhone's tab bar: Inbox, Outreach, Agents, Jobs, More.
///
/// iOS only — the Mac app has a sidebar (`Mac/RootView.swift`) rather than tabs,
/// and a `TabView` is not what a Mac window wants.
///
/// Outreach-first since 2026-12-09 (same five sections as the web app): Inbox
/// is the default and carries Follow up as its second segment; Outreach is the
/// per-market auto-outreach dashboard with templates a push away; Agents holds
/// portfolio links; Jobs is the booked jobs list with the schedule a push
/// away; More lists the rest.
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
    /// no-op where the stack has no path to append to. The route is `any
    /// Hashable` so callers can pass their own route type: `path.append`
    /// opens the existential and appends the concrete value, which is what a
    /// `.navigationDestination(for:)` matches on. An `AnyHashable` box would
    /// match nothing and draw SwiftUI's yellow warning.
    @Entry var openRoute: @MainActor (any Hashable) -> Void = { _ in }
    /// Whether the enclosing tab is the selected one. Lets per-second
    /// TimelineViews and skeuo flap animations pause while a tab is hidden.
    @Entry var isTabActive: Bool = true
}

/// Gates motion to the visible, active app: when a tab is off screen (or the
/// app is in the background) transactions in that tab disable animations so
/// value refreshes don't run dozens of 3D flap animations for a screen nobody
/// can see. The look and values on screen are identical.
private struct ScreenVisibilityGate: ViewModifier {
    let active: Bool
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .environment(\.isTabActive, active)
            .transaction { transaction in
                if !active || scenePhase != .active {
                    transaction.disablesAnimations = true
                }
            }
    }
}

extension View {
    func screenVisibility(_ active: Bool) -> some View {
        modifier(ScreenVisibilityGate(active: active))
    }
}

#if os(iOS)

struct RootTabView: View {
    @Environment(AppState.self) private var appState
    @State private var selection: AppTab = .inbox

    var body: some View {
        TabView(selection: $selection) {
            InboxTabItem()
                .screenVisibility(selection == .inbox)
                .tabItem { Label(AppTab.inbox.title, systemImage: AppTab.inbox.icon) }
                .tag(AppTab.inbox)

            OutreachTab()
                .screenVisibility(selection == .outreach)
                .tabItem { Label(AppTab.outreach.title, systemImage: AppTab.outreach.icon) }
                .tag(AppTab.outreach)

            AgentsView()
                .screenVisibility(selection == .agents)
                .tabItem { Label(AppTab.agents.title, systemImage: AppTab.agents.icon) }
                .tag(AppTab.agents)

            JobsTab()
                .screenVisibility(selection == .jobs)
                .tabItem { Label(AppTab.jobs.title, systemImage: AppTab.jobs.icon) }
                .tag(AppTab.jobs)

            MenuView()
                .screenVisibility(selection == .more)
                .tabItem { Label(AppTab.more.title, systemImage: AppTab.more.icon) }
                .tag(AppTab.more)
        }
        .tint(Theme.accent)
        .environment(\.selectTab) { selection = $0 }
        // Isolate the alert re-planning (and the unread badge) in their own
        // views so schedule/bookings/inbox publishes don't re-evaluate the
        // whole TabView and every tab's root view.
        .background { AlertSyncTrigger() }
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

/// The Inbox tab plus its unread badge, kept separate so the unread count
/// invalidating on each inbox fetch doesn't re-evaluate RootTabView.
private struct InboxTabItem: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        InboxTab()
            .badge(appState.inbox.totalUnread)
    }
}

/// Re-plans reminder and booking alerts whenever either resource reloads,
/// without making RootTabView itself observe their fetchedAt timestamps.
private struct AlertSyncTrigger: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        Color.clear
            .onChange(of: appState.schedule.fetchedAt) { Task { await appState.syncNotifications() } }
            .onChange(of: appState.bookings.fetchedAt) { Task { await appState.syncNotifications() } }
    }
}

/// The Inbox tab: the message threads, with Follow up a title-menu switch
/// rather than a second toolbar. One NavigationStack owns both so the bar and
/// the scroll stay put when switching; the title carries the chevron.
struct InboxTab: View {
    enum Segment: String, Hashable { case messages, followUp }

    /// The last segment, so a relaunch lands where it was left.
    @SceneStorage("inboxSegment") private var segmentRaw = Segment.messages.rawValue

    private var activeSegment: Segment { Segment(rawValue: segmentRaw) ?? .messages }

    var body: some View {
        let active = activeSegment

        NavigationStack {
            Group {
                switch active {
                case .messages: InboxView()
                case .followUp: FollowUpView()
                }
            }
            .navigationTitle(active == .messages ? "Messages" : "Follow up")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarTitleMenu {
                Picker("Show", selection: $segmentRaw) {
                    Label("Messages", systemImage: "tray").tag(Segment.messages.rawValue)
                    Label("Follow up", systemImage: "arrow.uturn.forward").tag(Segment.followUp.rawValue)
                }
            }
            .navigationDestination(for: AgentsRoute.self) { _ in AgentsView(embedded: true) }
            .navigationDestination(for: PortfolioLinksRoute.self) { _ in PortfolioLinksView() }
        }
        .skeuoBackground()
        #if DEBUG
        .task { if DebugLaunchArguments.followUpTab != nil { segmentRaw = Segment.followUp.rawValue } }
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
        .environment(\.openRoute) { route in path.append(route) }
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

/// The Jobs tab: the booked jobs list, with the schedule a tap away in the
/// header (the reverse of before 2026-12-09, when Jobs opened the schedule).
struct JobsTab: View {
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            BookingsView(title: "Jobs")
                .navigationDestination(for: ScheduleRoute.self) { _ in ScheduleView(embedded: true) }
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        NavigationLink(value: ScheduleRoute()) {
                            Label("Schedule", systemImage: "calendar")
                        }
                    }
                }
        }
        .environment(\.openRoute) { route in path.append(route) }
    }
}

/// Value pushed from the Jobs tab's header to reach the schedule page.
struct ScheduleRoute: Hashable {
    init() {}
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