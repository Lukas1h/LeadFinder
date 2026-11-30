import SwiftUI

/// One brand-new licensee on the Leads page ("Newly licensed"): the same agent
/// header as `LeadCard` without the listing behind it, plus Text / Call / Pass.
///
/// These agents have no listing — the state roster (CA DRE, OR OREA) gave
/// their license and a skip trace gave a cell — so the card is about the
/// person, and Text sends the "Newly licensed" template's first text, then its
/// second.
struct NewAgentCard: View {
    let lead: LeadsResponse.NewAgentLead

    @Environment(AppState.self) private var appState
    @State private var working: Action?

    private enum Action: String { case pass, text }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header

            FlowRow(spacing: 5) {
                BadgeChip(text: "New license", tint: Theme.accent)
            }

            actions
        }
        .card(padding: 14)
    }

    // MARK: - Agent

    private var header: some View {
        TappableAgentRow(
            agent: lead.agent,
            name: lead.agent.displayName,
            // "Licensed Nov 24 · Roseville, CA · Keller Williams…"
            subtitle: subtitle,
            hidesCold: true
        )
        .padding(.vertical, -6)
    }

    private var subtitle: String? {
        var parts: [String] = []
        if let licensed = DateFormatting.parseDay(lead.licensedOn) {
            parts.append("Licensed \(DateFormatting.monthDay.string(from: licensed))")
        }
        if let place = lead.place?.nilIfBlank {
            parts.append(place)
        }
        // From the state roster: CA's employing broker, OR's supervising firm.
        if let brokerage = lead.agent.brokerage?.nilIfBlank {
            parts.append(brokerage)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var digits: String? {
        lead.agent.phone?.filter(\.isNumber).nilIfBlank
    }

    private var firstName: String {
        lead.agent.name?.split(separator: " ").first.map(String.init) ?? "agent"
    }

    // MARK: - Actions

    private var actions: some View {
        HStack(spacing: 8) {
            // Same row as LeadCard: small icon, wide Text, Pass. A new agent has
            // no listing for the contact sheet, so Call takes the pencil's slot.
            Button {
                guard let digits, let url = URL(string: "tel://\(digits)") else { return }
                Platform.open(url)
            } label: {
                LeadActionIcon(symbol: "phone", tint: Theme.secondaryText)
            }
            .buttonStyle(.plain)
            .disabled(working != nil || digits == nil)
            .accessibilityLabel("Call \(lead.agent.displayName)")

            // One tap: Messages opens with the template's first text.
            Button {
                textAgent()
            } label: {
                LeadTextActionLabel(title: "Text \(firstName)", busy: working == .text)
            }
            .buttonStyle(.plain)
            .disabled(working != nil || digits == nil)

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

    /// The template's first text, then its second once the first is sent, then
    /// the send is recorded — the same hand-off as FollowUpView's `text`, and
    /// only a text the composer reports as sent is recorded.
    private func textAgent() {
        guard let digits else { return }
        working = .text
        MessageComposer.present(recipients: [digits], body: lead.text1 ?? "") { outcome in
            switch outcome {
            case .unavailable:
                working = nil
                appState.leadsAlert = "This device can't send texts right now."
            case .cancelled:
                working = nil
            case .sent:
                Task {
                    // Before the reload below, which takes this card away.
                    if let second = lead.text2?.nilIfBlank {
                        _ = await MessageComposer.present(recipients: [digits], body: second)
                    }
                    do {
                        try await APIClient.shared.confirmNewAgentTextSent(
                            agentId: lead.agent.id,
                            variantId: lead.variantId
                        )
                    } catch {
                        appState.leadsAlert = "The text went out, but recording it failed: "
                            + ((error as? APIError)?.errorDescription ?? error.localizedDescription)
                    }
                    working = nil
                    await appState.leads.load(force: true)
                }
            }
        }
    }

    private func pass() async {
        working = .pass
        defer { working = nil }

        do {
            try await APIClient.shared.passNewAgent(agentId: lead.agent.id)
            await appState.leads.load(force: true)
        } catch {
            // Leave the card in place: a failed action shouldn't look like it
            // worked. The error surfaces on the next pull-to-refresh.
        }
    }
}
