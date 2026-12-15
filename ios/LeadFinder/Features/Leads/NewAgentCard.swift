import SwiftUI

/// A lead that is an agent with no listing behind them (the "Newly licensed"
/// section; any later agent-only lead source can use it too). It's `LeadCard`
/// without the listing: the same header (brokerage on the subtitle, as a
/// listing card shows it), the badges and a facts line where the listing's
/// would be, and the same action row: pencil for the full contact sheet,
/// one-tap "Text {name}" with the recommended template, and Pass.
struct NewAgentCard: View, @MainActor Equatable {
    let lead: LeadsResponse.NewAgentLead

    static func == (lhs: NewAgentCard, rhs: NewAgentCard) -> Bool {
        lhs.lead == rhs.lead
    }

    @Environment(AppState.self) private var appState
    @State private var showContact = false
    @State private var working: Action?

    private enum Action: String { case pass, text }

    private var target: LeadTarget { .agent(lead.agent.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            details
            actions
        }
        .card(padding: 14)
        // So tapping Text or the pencil opens on the message, not a spinner.
        .onAppear { MessageOptionsCache.shared.prefetch(target: target, type: "initial_outreach") }
        .sheet(isPresented: $showContact) {
            ContactSheet(
                target: target,
                type: "initial_outreach",
                agentName: lead.agent.name,
                agentPhone: lead.agent.phone,
                agentSubtitle: lead.agent.brokerage?.nilIfBlank,
                agent: lead.agent
            )
        }
    }

    // MARK: - Agent

    private var header: some View {
        TappableAgentRow(
            agent: lead.agent,
            name: lead.agent.displayName,
            subtitle: lead.agent.brokerage?.nilIfBlank,
            brokerage: lead.agent.brokerage,
            hidesCold: true
        )
        .padding(.vertical, -6)
    }

    /// Where a listing card has its badges and facts.
    @ViewBuilder
    private var details: some View {
        let badges = lead.badges ?? []
        let facts = lead.facts ?? []
        if !badges.isEmpty || !facts.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                if !badges.isEmpty {
                    FlowRow(spacing: 5) {
                        ForEach(badges, id: \.kind) { badge in
                            BadgeChip(text: badge.label, tint: Theme.accent)
                        }
                    }
                }
                if !facts.isEmpty {
                    Text(facts.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                }
            }
        }
    }

    // MARK: - Actions (LeadCard's row)

    private var actions: some View {
        HStack(spacing: 8) {
            Button {
                showContact = true
            } label: {
                LeadActionIcon(symbol: "square.and.pencil", tint: Theme.secondaryText)
            }
            .buttonStyle(.plain)
            .disabled(working != nil)
            .accessibilityLabel("Contact \(firstName)")

            Button {
                Task { await textAgent() }
            } label: {
                LeadTextActionLabel(title: "Text \(firstName)", busy: working == .text)
            }
            .buttonStyle(.plain)
            .disabled(working != nil)

            Button {
                Task { await pass() }
            } label: {
                LeadActionIcon(symbol: "xmark", tint: Theme.tertiaryText, busy: working == .pass)
            }
            .buttonStyle(.plain)
            .disabled(working != nil)
            .accessibilityLabel("Pass on \(lead.agent.displayName)")
        }
    }

    private var firstName: String {
        lead.agent.name?.split(separator: " ").first.map(String.init) ?? "agent"
    }

    /// Same as LeadCard: the recommended template straight into Messages,
    /// else the contact sheet.
    private func textAgent() async {
        let digits = (lead.agent.phone ?? "").filter(\.isNumber)
        guard !digits.isEmpty else { showContact = true; return }
        working = .text
        let options = try? await MessageOptionsCache.shared.options(target: target, type: "initial_outreach")
        working = nil
        guard let option = options.flatMap(LeadTexter.autoOption(in:)) else {
            showContact = true
            return
        }
        switch await MessageComposer.present(
            recipients: [digits],
            messages: textMessages(body: option.text, second: option.secondMessage, messages: option.messages)
        ) {
        case .sent:
            LeadTexter.finishSend(
                appState: appState,
                target: target,
                type: "initial_outreach",
                body: option.text,
                option: option,
                recipient: digits,
                // Already opened with the whole list above.
                remaining: []
            )
        case .cancelled:
            break
        case .unavailable:
            showContact = true
        }
    }

    private func pass() async {
        working = .pass
        defer { working = nil }
        do {
            try await APIClient.shared.passNewAgent(agentId: lead.agent.id)
            await appState.leads.load(force: true)
        } catch {
            // Leave the card in place; a failed pass shouldn't look like it worked.
        }
    }
}
