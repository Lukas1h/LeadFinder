#if os(iOS)

import SwiftUI

/// The Outreach tab (Home until 2026-12-09): three calm cards and nothing else.
///
/// 1. **Markets**: per market, today's texting (automated ones: progress
///    against the cap and when the next text goes) and the reply rate over the
///    last settled texts, with its change since a week ago. → Leads
/// 2. **Portfolio links**: the same section the classic dashboard shows.
/// 3. **Left to do today**: likewise shared.
///
/// The old stat-heavy classic dashboard (HomeView) was dropped 2026-12-09.
struct DashboardView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.openRoute) private var openRoute
    @State private var openBooking: Booking?
    @State private var showTextingLine = false
    @AppStorage(TextingLine.marketsKey) private var textingMarkets = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                ErrorBanner(message: appState.dashboard.error, onRetry: { Task { await appState.dashboard.refresh() } })

                marketsSection

                if let overview = appState.portfolioOverview.value {
                    PortfolioActivitySection(overview: overview)
                }

                TodayToDoSection(
                    onTexts: { openRoute(LeadsRoute()) },
                    onFollowUps: { openRoute(FollowUpRoute()) },
                    onOpenBooking: { openBooking = $0 }
                )
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .refreshable { await reload() }
        .skeuoBackground()
        .navigationTitle("Outreach")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { showTextingLine = true } label: {
                    Image(systemName: "iphone.gen3")
                }
                .accessibilityLabel(textingMarkets.isEmpty
                    ? "Texting line"
                    : "Texting line: \(TextingLine.parse(textingMarkets).sorted().joined(separator: ", "))")
            }
        }
        .sheet(isPresented: $showTextingLine) { TextingLineSettingsView() }
        .sheet(item: $openBooking) { booking in
            BookingDetailView(booking: booking)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .task {
            await appState.dashboard.refresh()
            appState.dashboard.startPolling()
        }
        .onDisappear { appState.dashboard.stopPolling() }
        .task { await appState.portfolioOverview.load() }
        .task { await appState.messages.load() }
        .task { await appState.bookings.load() }
        .task { await appState.followUp.load() }
        .task { await appState.financeJobs.load() }
    }

    private func reload() async {
        let state = appState
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await state.dashboard.refresh() }
            group.addTask { await state.portfolioOverview.load(force: true) }
            group.addTask { await state.messages.load(force: true) }
            group.addTask { await state.bookings.load(force: true) }
            group.addTask { await state.followUp.load(force: true) }
            group.addTask { await state.financeJobs.load(force: true) }
        }
    }

    // MARK: - Markets

    @ViewBuilder
    private var marketsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HomeSectionHeader(title: "Markets")
            Group {
                if let dashboard = appState.dashboard.value {
                    if dashboard.markets.isEmpty {
                        Text("No markets yet")
                            .font(.subheadline)
                            .foregroundStyle(Theme.tertiaryText)
                            .padding(14)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(dashboard.markets.enumerated()), id: \.element.id) { index, market in
                                if index > 0 {
                                    SkeuoDivider().padding(.leading, 14)
                                }
                                Button { openRoute(LeadsRoute(market: market.key)) } label: {
                                    MarketRow(market: market, sample: dashboard.replySample)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                } else if appState.dashboard.error != nil {
                    Text("Couldn't load markets")
                        .font(.subheadline)
                        .foregroundStyle(Theme.tertiaryText)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .padding(20)
                }
            }
            .card(padding: 0)
        }
    }
}

/// One market: its name, today's texting, and the reply rate.
private struct MarketRow: View {
    let market: DashboardResponse.Market
    let sample: Int

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(market.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.primaryText)
                if let auto = market.auto {
                    automated(auto)
                } else {
                    Text("\(market.textsSent) texts sent")
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            replyRate
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    private func automated(_ auto: AutoOutreachStatus) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(auto.cap.map { "\(auto.sentToday) / \($0)" } ?? "\(auto.sentToday)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(Theme.primaryText)
                Text("texts sent today")
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
            }
            if let progress = auto.progress {
                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Theme.cardRaised)
                        Capsule().fill(Theme.primaryText)
                            .frame(width: max(0, proxy.size.width * progress))
                    }
                }
                .frame(height: 3)
            }
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let line = auto.statusLine(now: context.date)
                HStack(spacing: 5) {
                    StatusLight(line.hasPrefix("Paused") ? .attention : .off, size: 7)
                    Text(line)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Theme.tertiaryText)
                        .lineLimit(1)
                }
            }
        }
    }

    private var replyRate: some View {
        VStack(alignment: .trailing, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                if let delta = market.replyDeltaPoints, delta != 0 {
                    HStack(spacing: 3) {
                        StatusLight(delta > 0 ? .ok : .error, size: 6)
                        Text("\(delta > 0 ? "\u{25B2}" : "\u{25BC}") \(abs(delta))%")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.secondaryText)
                    }
                }
                Text(market.replyRate.rate.map { "\(Int(($0 * 100).rounded()))%" } ?? "\u{2014}")
                    .font(.title3.weight(.semibold).monospacedDigit())
                    .foregroundStyle(Theme.primaryText)
            }
            Text("reply rate \u{00B7} last \(sample)")
                .font(.caption2)
                .foregroundStyle(Theme.tertiaryText)
        }
    }
}

#endif
