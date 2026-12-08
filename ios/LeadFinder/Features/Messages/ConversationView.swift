import SwiftUI

/// One iMessage conversation on one of the texting lines, iMessage-style in the
/// app's dark theme: Lukas's texts trail in the accent colour, the agent's lead
/// in a neutral fill. Automated texts carry a small caption naming the template.
struct ConversationView: View {
    let line: String
    let handle: String
    /// The list row's title, until the thread has loaded.
    var fallbackTitle: String

    @Environment(AppState.self) private var appState
    @State private var draft = ""
    @State private var openAgent: AgentsResponse.Row?
    @State private var quickSheet: QuickActionSheetRoute?
    /// The suggestion card was dismissed for this reply (session only).
    @State private var dismissedSuggestionFor: String?
    @State private var toast: String?
    @FocusState private var composerFocused: Bool

    private var store: InboxStore { appState.inbox }

    /// The store's thread, only when it's this conversation.
    private var thread: InboxThread? {
        guard let thread = store.thread, thread.lineId == line, thread.handle == handle else { return nil }
        return thread
    }

    private var title: String {
        thread?.agent?.displayName ?? fallbackTitle
    }

    var body: some View {
        Group {
            if let thread {
                messages(thread)
            } else if let error = store.threadError {
                FullErrorView(title: "Couldn't load conversation", message: error) {
                    Task { await store.thread(line: line, handle: handle) }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.background)
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .navigationTitle(title)
        .titleDisplay(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { principal }
            if let agent = thread?.agent {
                ToolbarItem(placement: .trailingBar) {
                    Button { open(agent) } label: {
                        Label("Agent", systemImage: "person.crop.circle")
                    }
                }
            }
        }
        .sheet(item: $openAgent) { AgentDirectoryDetail(agent: $0) }
        .sheet(item: $quickSheet) { route in
            if let thread {
                QuickActionsSheet(thread: thread, route: route) { note in
                    showToast(note)
                }
            }
        }
        .overlay(alignment: .top) {
            if let toast {
                Label(toast, systemImage: "checkmark.circle.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.primaryText)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Theme.cardRaised, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.border, lineWidth: 0.5))
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .task {
            await store.thread(line: line, handle: handle)
            await store.markSeen()
        }
        .onDisappear { store.closeThread() }
    }

    private func showToast(_ text: String) {
        withAnimation(.snappy) { toast = text }
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            withAnimation(.snappy) { if toast == text { toast = nil } }
        }
    }

    // MARK: - Suggestion

    /// The suggested answer, when there's a preset to send it with and it
    /// hasn't been dismissed. Keyed on the newest inbound bubble.
    private var activeSuggestion: (suggestion: ThreadReplySuggestion, presetId: String, quote: String?, key: String)? {
        guard let thread, let suggestion = thread.suggestion,
              let presetId = suggestion.resolvedPresetId(in: thread.quickActions),
              thread.quickActions.contains(where: { $0.presetId == presetId })
        else { return nil }
        let inbound = thread.messages.last(where: \.isInbound)
        let key = inbound?.id ?? presetId
        guard dismissedSuggestionFor != key else { return nil }
        return (suggestion, presetId, inbound?.body?.nilIfBlank, key)
    }

    @ViewBuilder
    private var suggestionCard: some View {
        if let active = activeSuggestion {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: active.suggestion.isEmail ? "envelope.fill" : "hand.thumbsup.fill")
                        .font(.caption)
                        .foregroundStyle(Theme.accent)
                    Text(active.suggestion.label?.nilIfBlank
                         ?? (active.suggestion.isEmail ? "They sent an email address" : "They said yes"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                        .lineLimit(2)
                }
                if let quote = active.quote {
                    Text("\u{201C}\(quote)\u{201D}")
                        .font(.caption)
                        .italic()
                        .foregroundStyle(Theme.secondaryText)
                        .lineLimit(3)
                        .padding(.leading, 8)
                        .overlay(alignment: .leading) {
                            Rectangle().fill(Theme.border).frame(width: 2)
                        }
                }
                HStack(spacing: 8) {
                    Button {
                        quickSheet = .confirm(presetId: active.presetId, email: active.suggestion.action?.email?.nilIfBlank)
                    } label: {
                        Text(thread?.quickActions.first { $0.presetId == active.presetId }?.name ?? "Reply")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.background)
                            .lineLimit(1)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(Theme.accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    Button("Dismiss") {
                        withAnimation(.snappy) { dismissedSuggestionFor = active.key }
                    }
                    .font(.subheadline)
                    .foregroundStyle(Theme.secondaryText)
                    .buttonStyle(.plain)
                    Spacer(minLength: 0)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }
    }

    private func open(_ agent: ThreadAgent) {
        openAgent = AgentsResponse.Row(
            id: agent.id,
            name: agent.name,
            relationshipStatus: agent.relationshipStatus,
            brokerage: agent.brokerage
        )
    }

    // MARK: - Header

    private var principal: some View {
        Button {
            if let agent = thread?.agent { open(agent) }
        } label: {
            VStack(spacing: 1) {
                HStack(spacing: 5) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                        .lineLimit(1)
                    if thread?.agent?.relationshipStatus == "declined" {
                        BadgeChip(text: "Declined", tint: Theme.danger)
                    }
                }
                Text(subtitle)
                    .font(.caption2)
                    .foregroundStyle(Theme.tertiaryText)
                    .lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .disabled(thread?.agent == nil)
    }

    private var subtitle: String {
        var parts: [String] = []
        if let brokerage = thread?.agent?.brokerage?.nilIfBlank { parts.append(brokerage) }
        if let phone = thread?.linePhone { parts.append("from your \(formattedHandle(phone))") }
        return parts.isEmpty ? formattedHandle(handle) : parts.joined(separator: " · ")
    }

    // MARK: - Bubbles

    private func messages(_ thread: InboxThread) -> some View {
        let bubbles = thread.messages
        let lastOutgoing = bubbles.lastIndex { !$0.isInbound }
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if bubbles.isEmpty {
                        EmptyStateView(icon: "bubble.left", title: "No messages yet")
                    }
                    ForEach(Array(bubbles.enumerated()), id: \.element.id) { index, bubble in
                        let previous = index > 0 ? bubbles[index - 1] : nil
                        if let separator = separator(bubble, previous: previous) {
                            Text(separator)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Theme.tertiaryText)
                                .padding(.top, 14)
                                .padding(.bottom, 6)
                        }
                        if bubble.sentBy?.isAuto == true, previous?.sentBy?.isAuto != true {
                            autoCaption(bubble.sentBy)
                        }
                        BubbleView(
                            bubble: bubble,
                            tightTop: previous.map { $0.direction == bubble.direction } ?? false
                        )
                        if index == lastOutgoing {
                            deliveryStatus(bubble)
                        }
                    }
                    Color.clear.frame(height: 1).id(Self.bottomID)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await store.refresh() }
            .onChange(of: bubbles.last?.id) {
                withAnimation(.snappy) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
            }
            .onChange(of: composerFocused) {
                if composerFocused {
                    withAnimation(.snappy) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                }
            }
        }
    }

    private static let bottomID = "bottom"

    /// A day/time line before the first bubble and after any gap over an hour.
    private func separator(_ bubble: ThreadBubble, previous: ThreadBubble?) -> String? {
        guard let date = bubble.sentDate else { return nil }
        if let previous, let before = previous.sentDate, date.timeIntervalSince(before) < 3600 { return nil }
        let calendar = Calendar.current
        let time = DateFormatting.time.string(from: date)
        if calendar.isDateInToday(date) { return "Today \(time)" }
        if calendar.isDateInYesterday(date) { return "Yesterday \(time)" }
        return DateFormatting.dayTime.string(from: date)
    }

    private func autoCaption(_ sentBy: ThreadBubble.SentBy?) -> some View {
        let parts = ["Sent automatically", sentBy?.template?.nilIfBlank, sentBy?.variant?.nilIfBlank]
            .compactMap { $0 }
        return HStack(spacing: 4) {
            Image(systemName: "bolt.fill").font(.system(size: 8))
            Text(parts.joined(separator: " · ")).lineLimit(1)
        }
        .font(.caption2)
        .foregroundStyle(Theme.tertiaryText)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 8)
        .padding(.bottom, 3)
        .padding(.trailing, 4)
    }

    @ViewBuilder
    private func deliveryStatus(_ bubble: ThreadBubble) -> some View {
        Group {
            if bubble.didFail || bubble.error != 0 {
                Text(bubble.sendError?.nilIfBlank.map { "Not delivered · \($0)" } ?? "Not delivered")
                    .foregroundStyle(Theme.danger)
            } else if bubble.isWaiting {
                Text("Sending…").foregroundStyle(Theme.tertiaryText)
            } else if bubble.deliveredAt != nil {
                Text("Delivered").foregroundStyle(Theme.tertiaryText)
            } else {
                Text("Sent").foregroundStyle(Theme.tertiaryText)
            }
        }
        .font(.caption2.weight(.medium))
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 3)
        .padding(.trailing, 4)
    }

    // MARK: - Composer

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var composer: some View {
        VStack(spacing: 6) {
            suggestionCard
            if thread != nil, let error = store.threadError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(alignment: .bottom, spacing: 8) {
                if let thread, thread.agent != nil {
                    // Quick actions live here, like iMessage's apps button, so
                    // they're always one tap away; the sheet explains an empty list.
                    Button { quickSheet = .list } label: {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(thread.quickActions.isEmpty ? Theme.tertiaryText : Theme.accent)
                            .frame(width: 34, height: 34)
                            .background(Theme.card, in: Circle())
                            .overlay(Circle().strokeBorder(Theme.border, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Quick actions")
                    .padding(.bottom, 1)
                }
                TextField("Text message", text: $draft, axis: .vertical)
                    .font(.body)
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1...6)
                    .focused($composerFocused)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(Theme.card, in: RoundedRectangle(cornerRadius: 19, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 19, style: .continuous)
                            .strokeBorder(Theme.border, lineWidth: 0.5)
                    )
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(Theme.background)
                        .frame(width: 34, height: 34)
                        .background(
                            trimmedDraft.isEmpty || store.isSending ? Theme.tertiaryText : Theme.accent,
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .disabled(trimmedDraft.isEmpty || store.isSending || thread == nil)
                .padding(.bottom, 1)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(.bar)
    }

    private func send() {
        let text = trimmedDraft
        guard !text.isEmpty else { return }
        draft = ""
        Task {
            if !(await store.send(text: text)) && draft.isEmpty {
                draft = text
            }
        }
    }
}

/// One bubble: trailing accent for Lukas, leading neutral for the agent.
struct BubbleView: View {
    let bubble: ThreadBubble
    /// Same sender as the bubble above: sit closer to it.
    let tightTop: Bool

    private var outgoing: Bool { !bubble.isInbound }

    private var text: String {
        if let body = bubble.body?.nilIfBlank { return body }
        return bubble.hasAttachments ? "📎 Attachment" : "(no text)"
    }

    var body: some View {
        HStack {
            if outgoing { Spacer(minLength: 56) }
            Text(text)
                .font(.body)
                .foregroundStyle(outgoing ? Theme.background : Theme.primaryText)
                .padding(.horizontal, 13)
                .padding(.vertical, 8)
                .background(
                    outgoing ? Theme.accent : Theme.cardRaised,
                    in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                )
                .opacity(bubble.isWaiting ? 0.6 : 1)
                .overlay(alignment: .bottomTrailing) {
                    if bubble.didFail {
                        Image(systemName: "exclamationmark.circle.fill")
                            .foregroundStyle(Theme.danger)
                            .background(Circle().fill(Theme.background))
                            .offset(x: 6, y: 4)
                    }
                }
                .textSelection(.enabled)
            if !outgoing { Spacer(minLength: 56) }
        }
        .padding(.top, tightTop ? 2 : 8)
    }
}
