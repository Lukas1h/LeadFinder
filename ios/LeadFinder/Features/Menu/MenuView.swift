#if os(iOS)

import SwiftUI

/// The Menu tab: everything that isn't one of the four main tabs, as a plain
/// grouped list, so trimming the tab bar (2026-12-08) left nothing unreachable.
struct MenuView: View {
    @State private var path = NavigationPath()
    @State private var showTextingLine = false
    @AppStorage(TextingLine.marketsKey) private var textingMarkets = ""

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section("Dashboards") {
                    link("Classic dashboard", icon: "chart.bar.xaxis", tint: Theme.sky, value: ClassicDashboardRoute())
                }

                Section("Outreach") {
                    link("Leads", icon: "sparkles", tint: Theme.emerald, value: LeadsRoute())
                    link("Agents", icon: "person.2", tint: Theme.violet, value: AgentsRoute())
                    link("Portfolio links", icon: "link", tint: Theme.sky, value: PortfolioLinksRoute())
                    link("Sent messages & templates", icon: "text.bubble", tint: Theme.slate, value: SentMessagesRoute())
                }

                Section("Money & jobs") {
                    link("Bookings", icon: "calendar.badge.checkmark", tint: Theme.amber, value: BookingsRoute())
                    link("Finances", icon: "dollarsign.circle", tint: Theme.emerald, value: FinancesRoute())
                }

                Section("Tools") {
                    link("Flambient", icon: "camera.aperture", tint: Theme.orange, value: FlambientRoute())
                    link("Photo editor", icon: "wand.and.stars", tint: Theme.rose, value: PhotoEditorRoute())
                }

                Section("Settings") {
                    Button { showTextingLine = true } label: {
                        HStack {
                            row("Texting line", icon: "iphone.gen3", tint: Theme.slate)
                            Spacer()
                            if !textingMarkets.isEmpty {
                                Text(TextingLine.parse(textingMarkets).sorted().joined(separator: ", "))
                                    .font(.subheadline)
                                    .foregroundStyle(Theme.tertiaryText)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .listRowBackground(Theme.card)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Theme.background)
            .navigationTitle("Menu")
            .appDestinations()
            .sheet(isPresented: $showTextingLine) { TextingLineSettingsView() }
        }
        .environment(\.openRoute) { path.append($0) }
    }

    private func link<Route: Hashable>(_ title: String, icon: String, tint: Color, value: Route) -> some View {
        NavigationLink(value: value) {
            row(title, icon: icon, tint: tint)
        }
        .listRowBackground(Theme.card)
    }

    private func row(_ title: String, icon: String, tint: Color) -> some View {
        Label {
            Text(title).foregroundStyle(Theme.primaryText)
        } icon: {
            Image(systemName: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tint)
        }
    }
}

#endif
