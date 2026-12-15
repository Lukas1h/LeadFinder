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
                    link("Leads", icon: "sparkles", value: LeadsRoute())
                    link("Sent messages & templates", icon: "text.bubble", value: SentMessagesRoute())
                    link("Follow up", icon: "arrow.triangle.2.circlepath", value: FollowUpRoute())
                }

                Section("Money & jobs") {
                    link("Bookings", icon: "calendar.badge.checkmark", value: BookingsRoute())
                    link("Finances", icon: "dollarsign.circle", value: FinancesRoute())
                }

                Section("Tools") {
                    link("Flambient", icon: "camera.aperture", value: FlambientRoute())
                }

                Section("Settings") {
                    Button { showTextingLine = true } label: {
                        HStack {
                            row("Texting line", icon: "iphone.gen3")
                            Spacer()
                            if !textingMarkets.isEmpty {
                                Text(TextingLine.parse(textingMarkets).sorted().joined(separator: ", "))
                                    .font(.subheadline)
                                    .foregroundStyle(Theme.tertiaryText)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .skeuoRow()
                }
            }
            .listStyle(.insetGrouped)
            .skeuoList()
            .navigationTitle("More")
            .appDestinations()
            .sheet(isPresented: $showTextingLine) { TextingLineSettingsView() }
        }
        .environment(\.openRoute) { route in path.append(route) }
    }

    private func link<Route: Hashable>(_ title: String, icon: String, value: Route) -> some View {
        NavigationLink(value: value) {
            row(title, icon: icon)
        }
        .skeuoRow()
    }

    private func row(_ title: String, icon: String) -> some View {
        Label {
            Text(title).foregroundStyle(Theme.primaryText)
        } icon: {
            Image(systemName: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.secondaryText)
        }
    }
}

#endif
