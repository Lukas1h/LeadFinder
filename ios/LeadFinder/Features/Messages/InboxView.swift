import SwiftUI

/// The Messages tab: the iMessage inbox across the texting lines. Replies come
/// first, newest on top; the texts nobody answered, and declined agents, sit behind "Cold & declined agents".
/// The old send history, stats and templates (MessagesView) are a push away
/// behind the toolbar button.
struct InboxView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        let store = appState.inbox
        NavigationStack {
            Group {
                if let inbox = store.conversations {
                    list(inbox)
                } else if let error = store.error {
                    FullErrorView(title: "Couldn't load messages", message: error) {
                        Task { await store.refresh() }
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(Theme.background)
            .navigationTitle("Messages")
            .navigationDestination(for: InboxRoute.self) { route in
                switch route {
                case .cold: ColdConversationsView()
                case .history: MessagesView(embedded: true)
                case let .thread(line, handle, title): ConversationView(line: line, handle: handle, fallbackTitle: title)
                }
            }
            .toolbar {
                ToolbarItem(placement: .trailingBar) {
                    NavigationLink(value: InboxRoute.history) {
                        Label("Sent & templates", systemImage: "doc.text")
                    }
                }
            }
            .task {
                await store.refresh()
                store.startPolling()
            }
            .onDisappear { store.stopPolling() }
        }
    }

    private func list(_ inbox: InboxConversations) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ErrorBanner(message: appState.inbox.error) {
                    Task { await appState.inbox.refresh() }
                }
                .padding(.bottom, 8)

                NavigationLink(value: InboxRoute.cold) {
                    HStack(spacing: 12) {
                        Image(systemName: "snowflake")
                            .font(.callout)
                            .foregroundStyle(Theme.slate)
                            .frame(width: 40, height: 40)
                            .background(Theme.cardRaised, in: Circle())
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Cold & declined agents")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.primaryText)
                            Text("No reply yet, or declined")
                                .font(.caption)
                                .foregroundStyle(Theme.tertiaryText)
                        }
                        Spacer(minLength: 0)
                        Text("\(inbox.cold.count)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.tertiaryText)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Theme.cardRaised, in: Capsule())
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(Theme.tertiaryText)
                    }
                    .contentShape(Rectangle())
                    .card()
                }
                .buttonStyle(.plain)
                .padding(.bottom, 12)

                if inbox.conversations.isEmpty {
                    EmptyStateView(
                        icon: "bubble.left.and.bubble.right",
                        title: "No replies yet",
                        message: "Conversations show up here once an agent texts back."
                    )
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(inbox.conversations.enumerated()), id: \.element.id) { offset, conversation in
                            if offset > 0 { Divider().overlay(Theme.hairline).padding(.leading, 64) }
                            NavigationLink(value: InboxRoute.thread(
                                line: conversation.lineId,
                                handle: conversation.handle,
                                title: conversation.displayName
                            )) {
                                ConversationRow(
                                    title: conversation.displayName,
                                    preview: conversation.sentLast ? "You: \(conversation.preview)" : conversation.preview,
                                    date: conversation.lastAt,
                                    unread: conversation.unread,
                                    status: conversation.agentId == nil ? nil : conversation.relationshipStatus,
                                    hint: hint(conversation)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .card(padding: 0)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .refreshable { await appState.inbox.refresh() }
    }
}

/// A short green note for a reply the classifier read as a yes or an address.
private func hint(_ conversation: InboxConversations.Conversation) -> String? {
    switch conversation.lastInboundIntent {
    case "yes": return "Said yes"
    case "email": return "Sent email"
    default: return nil
    }
}

enum InboxRoute: Hashable {
    case cold
    case history
    case thread(line: String, handle: String, title: String)
}

/// The conversations nobody answered plus declined agents' threads: newest 50.
struct ColdConversationsView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        let cold = appState.inbox.conversations?.cold
        ScrollView {
            LazyVStack(spacing: 0) {
                if let cold, !cold.recent.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(Array(cold.recent.enumerated()), id: \.element.id) { offset, conversation in
                            if offset > 0 { Divider().overlay(Theme.hairline).padding(.leading, 64) }
                            NavigationLink(value: InboxRoute.thread(
                                line: conversation.lineId,
                                handle: conversation.handle,
                                title: conversation.displayName
                            )) {
                                ConversationRow(
                                    title: conversation.displayName,
                                    preview: conversation.preview,
                                    date: conversation.lastSentAt,
                                    unread: conversation.replied == true ? (conversation.unread ?? 0) : 0,
                                    status: conversation.agentId == nil || conversation.relationshipStatus == "cold"
                                        ? nil : conversation.relationshipStatus
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .card(padding: 0)
                    if cold.count > cold.recent.count {
                        Text("Newest \(cold.recent.count) of \(cold.count)")
                            .font(.caption)
                            .foregroundStyle(Theme.tertiaryText)
                            .padding(.top, 10)
                    }
                } else {
                    EmptyStateView(icon: "snowflake", title: "No cold conversations")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(Theme.background)
        .navigationTitle(cold.map { "Cold & declined · \($0.count)" } ?? "Cold & declined agents")
        .titleDisplay(.inline)
        .refreshable { await appState.inbox.refresh() }
    }
}

/// One conversation in a list: initials, name, preview, time, unread count.
struct ConversationRow: View {
    let title: String
    let preview: String
    let date: String
    let unread: Int
    /// The agent's relationshipStatus; nil shows no chip.
    var status: String?
    var hint: String?

    private var isUnread: Bool { unread > 0 }

    var body: some View {
        HStack(spacing: 12) {
            InitialsCircle(name: title, size: 40)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(title)
                        .font(.subheadline.weight(isUnread ? .bold : .medium))
                        .foregroundStyle(Theme.primaryText)
                        .lineLimit(1)
                    if let status = status?.nilIfBlank {
                        BadgeChip(text: status.relationshipLabel, tint: status.relationshipTint)
                    }
                    Spacer(minLength: 0)
                    Text(DateFormatting.relative(date))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(isUnread ? Theme.accent : Theme.tertiaryText)
                }
                if let hint {
                    Label(hint, systemImage: "checkmark.circle.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.positive)
                        .lineLimit(1)
                }
                HStack(alignment: .top, spacing: 6) {
                    Text(preview)
                        .font(.caption)
                        .fontWeight(isUnread ? .semibold : .regular)
                        .foregroundStyle(isUnread ? Theme.primaryText : Theme.secondaryText)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    if isUnread {
                        Text("\(unread)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(Theme.background)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .frame(minWidth: 18)
                            .background(Theme.accent, in: Capsule())
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}

/// A round placeholder with someone's initials (or a person glyph for a number).
struct InitialsCircle: View {
    let name: String
    var size: CGFloat = 36

    private var initials: String {
        let words = name.split(separator: " ").filter { $0.first?.isLetter == true }
        return words.prefix(2).compactMap { $0.first.map(String.init) }.joined().uppercased()
    }

    var body: some View {
        ZStack {
            Circle().fill(Theme.cardRaised)
            if initials.isEmpty {
                Image(systemName: "person.fill")
                    .font(.system(size: size * 0.4))
                    .foregroundStyle(Theme.tertiaryText)
            } else {
                Text(initials)
                    .font(.system(size: size * 0.38, weight: .semibold))
                    .foregroundStyle(Theme.secondaryText)
            }
        }
        .frame(width: size, height: size)
        .overlay(Circle().strokeBorder(Theme.border, lineWidth: 0.5))
    }
}
