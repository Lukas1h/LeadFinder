#if os(iOS)

import SwiftUI

/// The More tab: everything that isn't one of the four main tabs (Inbox,
/// Outreach, Agents, Jobs), as a plain grouped list, so nothing is unreachable.
struct MenuView: View {
    @State private var path = NavigationPath()
    @State private var showTextingLine = false
    @AppStorage(TextingLine.marketsKey) private var textingMarkets = ""

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section("Outreach") {
                    link("Leads", icon: "sparkles", tint: Theme.emerald, value: LeadsRoute())
                    link("Sent messages & templates", icon: "text.bubble", tint: Theme.slate, value: SentMessagesRoute())
                    link("Follow up", icon: "arrow.triangle.2.circlepath", tint: Theme.violet, value: FollowUpRoute())
                }

                Section("Money & jobs") {
                    link("Bookings", icon: "calendar.badge.checkmark", tint: Theme.amber, value: BookingsRoute())
                    link("Finances", icon: "dollarsign.circle", tint: Theme.emerald, value: FinancesRoute())
                }

                Section("Tools") {
                    link("Flambient", icon: "camera.aperture", tint: Theme.orange, value: FlambientRoute())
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
            .navigationTitle("More")
            .appDestinations()
            .sheet(isPresented: $showTextingLine) { TextingLineSettingsView() }
        }
        .environment(\.openRoute) { route in path.append(route) }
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
