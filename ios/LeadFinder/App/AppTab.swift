import SwiftUI

/// The iPhone's tab bar: Home, Messages, Follow up, Schedule, Menu.
///
/// iOS only — the Mac app has a sidebar (`Mac/RootView.swift`) rather than tabs,
/// and a `TabView` is not what a Mac window wants.
///
/// Trimmed 2026-12-08 (Lukas: the app had got chaotic). Home is a calm
/// three-card dashboard; the old stat-heavy one lives on as "Classic dashboard"
/// under Menu, along with Leads and every page that used to hang off a tab's
/// toolbar. `-tab N` follows this order (0 = Home … 4 = Menu).
enum AppTab: Int, Hashable, CaseIterable {
    case home
    case messages
    case followUp
    case schedule
    case menu

    var title: String {
        switch self {
        case .home: "Home"
        case .messages: "Messages"
        case .followUp: "Follow up"
        case .schedule: "Schedule"
        case .menu: "Menu"
        }
    }

    var icon: String {
        switch self {
        case .home: "square.grid.2x2"
        case .messages: "paperplane"
        case .followUp: "arrow.triangle.2.circlepath"
        case .schedule: "calendar"
        case .menu: "line.3.horizontal"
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
    @State private var selection: AppTab = .home

    var body: some View {
        TabView(selection: $selection) {
            DashboardTab()
                .tabItem { Label(AppTab.home.title, systemImage: AppTab.home.icon) }
                .tag(AppTab.home)

            InboxView()
                .tabItem { Label(AppTab.messages.title, systemImage: AppTab.messages.icon) }
                .badge(appState.inbox.totalUnread)
                .tag(AppTab.messages)

            FollowUpTab()
                .tabItem { Label(AppTab.followUp.title, systemImage: AppTab.followUp.icon) }
                .tag(AppTab.followUp)

            ScheduleView()
                .tabItem { Label(AppTab.schedule.title, systemImage: AppTab.schedule.icon) }
                .tag(AppTab.schedule)

            MenuView()
                .tabItem { Label(AppTab.menu.title, systemImage: AppTab.menu.icon) }
                .tag(AppTab.menu)
        }
        .tint(Theme.accent)
        .environment(\.selectTab) { selection = $0 }
        // Whenever the schedule or the bookings reload, re-plan the alerts.
        .onChange(of: appState.schedule.fetchedAt) { Task { await appState.syncNotifications() } }
        .onChange(of: appState.bookings.fetchedAt) { Task { await appState.syncNotifications() } }
        // The Messages badge needs the inbox before that tab is ever opened.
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

/// The Home tab: the new dashboard in its own stack.
struct DashboardTab: View {
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            DashboardView()
                .appDestinations()
        }
        .environment(\.openRoute) { path.append($0) }
    }
}

// MARK: - Routes shared by Home and Menu

/// Leads, pushed (it left the tab bar on 2026-12-08). With a market, that
/// market is picked first.
struct LeadsRoute: Hashable {
    var market: String?
    init(market: String? = nil) { self.market = market }
}

/// The old Home, kept under Menu.
struct ClassicDashboardRoute: Hashable {
    init() {}
}

struct PhotoEditorRoute: Hashable {
    init() {}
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
    /// Every page Home, the classic dashboard and Menu can push. Register once
    /// per stack, at its root.
    func appDestinations() -> some View {
        self
            .navigationDestination(for: LeadsRoute.self) { LeadsDestination(route: $0) }
            .navigationDestination(for: ClassicDashboardRoute.self) { _ in HomeView() }
            .navigationDestination(for: AgentsRoute.self) { _ in AgentsView(embedded: true) }
            .navigationDestination(for: PortfolioLinksRoute.self) { _ in PortfolioLinksView() }
            .navigationDestination(for: BookingsRoute.self) { _ in BookingsView() }
            .navigationDestination(for: FinancesRoute.self) { FinancesView(tab: $0.tab) }
            .navigationDestination(for: FollowUpRoute.self) { _ in FollowUpView() }
            .navigationDestination(for: FlambientRoute.self) { _ in FlambientView() }
            .navigationDestination(for: PhotoEditorRoute.self) { _ in PhotoEditorView() }
            .navigationDestination(for: SentMessagesRoute.self) { _ in MessagesView(embedded: true) }
    }
}

/// The Follow up tab: the feed list, with the agent directory and portfolio
/// links a tap away in its header.
struct FollowUpTab: View {
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            FollowUpView()
                .navigationDestination(for: AgentsRoute.self) { _ in AgentsView(embedded: true) }
                .navigationDestination(for: PortfolioLinksRoute.self) { _ in PortfolioLinksView() }
                .toolbar {
                    ToolbarItemGroup(placement: .trailingBar) {
                        NavigationLink(value: PortfolioLinksRoute()) {
                            Label("Portfolio links", systemImage: "link")
                        }
                        NavigationLink(value: AgentsRoute()) {
                            Label("Agents", systemImage: "person.2")
                        }
                    }
                }
                #if DEBUG
                .task {
                    if DebugLaunchArguments.opensPortfolio { path.append(PortfolioLinksRoute()) }
                    if DebugLaunchArguments.opensAgent { path.append(AgentsRoute()) }
                }
                #endif
        }
    }
}

/// The agent directory, pushed from the Follow up tab.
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

    /// `-bookings` opens the Schedule tab's bookings page on arrival.
    static var opensBookings: Bool {
        ProcessInfo.processInfo.arguments.contains("-bookings")
    }

    private static func value(after flag: String) -> String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }

    /// `-home-section money` scrolls Home to a section (goal, money, funnel,
    /// bookings, todo), for screenshotting the parts below the fold.
    static var homeSection: String? { value(after: "-home-section") }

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

    /// `-follow-up [feed key]` opens Follow up from Home, on that tab.
    static var followUpTab: String? { value(after: "-follow-up") }

    /// `-portfolio` opens the portfolio links from the Agents tab; its value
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