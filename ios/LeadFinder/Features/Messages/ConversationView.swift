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
    @State private var openAgent: AgentsResponse.Row?
    @State private var quickSheet: QuickActionSheetRoute?
    @State private var toast: String?
    /// The auto-reply engine's run for this conversation, if any is showing.
    @State private var autoReply: InboxAutoReply.Run?
    @State private var isActingOnAutoReply = false
    /// Scheduled parts whose countdown already fired, so each reloads once
    /// even if the server still lists it while dispatch catches up.
    @State private var pendingDueKeys: Set<String> = []
    /// Bumped by the composer when its field gains focus, so the list scrolls
    /// to the newest bubble without the composer's draft living here.
    @State private var scrollToBottomToken = 0
    @State private var timelineCache = DerivedCache<ThreadSignature, ConversationDerived>()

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
        .skeuoBackground()
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ConversationComposer(
                autoReply: autoReply,
                isActingOnAutoReply: isActingOnAutoReply,
                hasThread: thread != nil,
                hasAgent: thread?.agent != nil,
                quickActionsEmpty: thread?.quickActions.isEmpty ?? true,
                threadError: store.threadError,
                onApprove: { actOnAutoReply(approve: true) },
                onDismiss: { actOnAutoReply(approve: false) },
                onQuickActions: { quickSheet = .list },
                onFocus: { scrollToBottomToken &+= 1 }
            )
        }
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
        // An address tapped in a bubble: pick an email quick action to send there.
        .environment(\.openURL, OpenURLAction { url in
            if let email = BubbleView.email(from: url) {
                quickSheet = .emailTo(email: email)
                return .handled
            }
            return .systemAction
        })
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
                    .background(RaisedGloss(shape: Capsule()))
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .task {
            await store.thread(line: line, handle: handle)
            await store.markSeen()
        }
        // Re-read the auto reply whenever the thread gains a message (a new
        // inbound reply is what creates a run).
        .task(id: "\(line)|\(handle)|\(thread?.messages.count ?? -1)") {
            await loadAutoReply()
        }
        .onDisappear { store.closeThread() }
    }

    private func loadAutoReply() async {
        guard let run = try? await APIClient.shared.inboxAutoReply(line: line, handle: handle) else {
            autoReply = nil
            return
        }
        autoReply = run
    }

    private func actOnAutoReply(approve: Bool) {
        guard let run = autoReply, !isActingOnAutoReply else { return }
        isActingOnAutoReply = true
        let wasScheduled = run.phase == .scheduled
        Task {
            defer { isActingOnAutoReply = false }
            do {
                if approve {
                    try await APIClient.shared.approveAutoReply(runId: run.id)
                } else {
                    try await APIClient.shared.dismissAutoReply(runId: run.id)
                }
                showToast(
                    approve
                        ? "Approved, it will send shortly"
                        : wasScheduled ? "Canceled, it won't send" : "Dismissed"
                )
                withAnimation(.snappy) { autoReply = nil }
                _ = await store.thread(line: line, handle: handle)
                await loadAutoReply()
            } catch {
                showToast(error.localizedDescription)
            }
        }
    }

    private func showToast(_ text: String) {
        withAnimation(.snappy) { toast = text }
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            withAnimation(.snappy) { if toast == text { toast = nil } }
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

    /// A bubble or a tracked note, in time order.
    private enum ConversationItem: Identifiable {
        case bubble(ThreadBubble)
        case activity(ThreadActivity)

        var id: String {
            switch self {
            case .bubble(let bubble): return "bubble-\(bubble.id)"
            case .activity(let activity): return "activity-\(activity.id)"
            }
        }
    }

    /// One row of the merged conversation timeline, with the layout facts
    /// worked out once when the thread changes instead of on every body pass.
    private struct TimelineRow: Identifiable {
        let item: ConversationItem
        let date: Date
        let separator: String?
        let tightTop: Bool
        let showsAutoCaption: Bool
        let showsDelivery: Bool

        var id: String { item.id }
    }

    private struct ConversationDerived {
        let rows: [TimelineRow]
        let pending: [PendingPartRow]
        let lastOutgoingID: String?
    }

    /// Everything the timeline derivation reads from the thread. Used as the
    /// cache key so unrelated view state changes keep the previous rows.
    private struct ThreadSignature: Equatable {
        struct Bubble: Equatable {
            let id: String
            let direction: String
            let body: String?
            let sentAt: String
            let deliveredAt: String?
            let error: Int
            let hasAttachments: Bool
            let pending: Bool
            let status: String?
            let sendError: String?
            let sentByKind: String?
            let sentByTemplate: String?
            let sentByVariant: String?

            init(_ bubble: ThreadBubble) {
                id = bubble.id
                direction = bubble.direction
                body = bubble.body
                sentAt = bubble.sentAt
                deliveredAt = bubble.deliveredAt
                error = bubble.error
                hasAttachments = bubble.hasAttachments
                pending = bubble.pending
                status = bubble.status
                sendError = bubble.sendError
                sentByKind = bubble.sentBy?.kind
                sentByTemplate = bubble.sentBy?.template
                sentByVariant = bubble.sentBy?.variant
            }
        }

        struct Activity: Equatable {
            let id: String
            let at: String
            let text: String

            init(_ activity: ThreadActivity) {
                id = activity.id
                at = activity.at
                text = activity.text
            }
        }

        struct Pending: Equatable {
            struct Part: Equatable {
                let text: String
                let sendAt: String
                let email: Bool?
            }

            let id: String
            let parts: [Part]

            init(_ message: PendingThreadMessage) {
                id = message.id
                parts = message.parts.map { Part(text: $0.text, sendAt: $0.sendAt, email: $0.email) }
            }
        }

        let lineId: String
        let linePhone: String
        let handle: String
        let bubbles: [Bubble]
        let activities: [Activity]
        let pending: [Pending]

        init(_ thread: InboxThread) {
            lineId = thread.lineId
            linePhone = thread.linePhone
            handle = thread.handle
            bubbles = thread.messages.map(Bubble.init)
            activities = thread.activityLog.map(Activity.init)
            pending = thread.scheduledMessages.map(Pending.init)
        }
    }

    /// One scheduled part, flattened out of its message so each gets its own
    /// bubble and countdown.
    private struct PendingPartRow: Identifiable {
        let messageID: String
        /// Position within its message; 0 opens a new scheduled group.
        let index: Int
        let text: String
        let isEmail: Bool
        let date: Date

        var id: String { "\(messageID)-\(index)" }
    }

    /// Every scheduled-but-unsent part, in send order (the server sorted them).
    private func pendingParts(_ thread: InboxThread) -> [PendingPartRow] {
        thread.scheduledMessages.flatMap { message in
            message.parts.enumerated().compactMap { index, part in
                guard let date = part.sendDate else { return nil }
                return PendingPartRow(
                    messageID: message.id,
                    index: index,
                    text: part.text,
                    isEmail: part.isEmail,
                    date: date
                )
            }
        }
    }

    /// Bubbles and tracked notes in one oldest → newest list, with each row's
    /// separator, spacing and caption facts resolved once. A message wins a tie,
    /// so a note that shares a timestamp with its text sits just below it.
    private func buildDerived(_ thread: InboxThread) -> ConversationDerived {
        var entries: [(item: ConversationItem, date: Date, order: Int)] = []
        for (order, bubble) in thread.messages.enumerated() {
            entries.append((.bubble(bubble), bubble.sentDate ?? Date(), order))
        }
        for (offset, activity) in thread.activityLog.enumerated() {
            guard let date = activity.date else { continue }
            entries.append((.activity(activity), date, thread.messages.count + offset))
        }
        let sorted = entries.sorted { $0.date == $1.date ? $0.order < $1.order : $0.date < $1.date }
        let lastOutgoingID = sorted.last { entry in
            if case .bubble(let bubble) = entry.item { return !bubble.isInbound }
            return false
        }?.item.id

        var rows: [TimelineRow] = []
        var lastBubble: ThreadBubble?
        var previousItem: ConversationItem?
        var previousDate: Date?
        for entry in sorted {
            let separator = separator(entry.date, previous: previousDate)
            switch entry.item {
            case .activity:
                rows.append(TimelineRow(
                    item: entry.item,
                    date: entry.date,
                    separator: separator,
                    tightTop: false,
                    showsAutoCaption: false,
                    showsDelivery: false
                ))
            case .bubble(let bubble):
                var tightTop = false
                if let previousItem, case .bubble(let previous) = previousItem {
                    tightTop = previous.direction == bubble.direction
                }
                let showsAutoCaption = bubble.sentBy?.isAuto == true && lastBubble?.sentBy?.isAuto != true
                rows.append(TimelineRow(
                    item: entry.item,
                    date: entry.date,
                    separator: separator,
                    tightTop: tightTop,
                    showsAutoCaption: showsAutoCaption,
                    showsDelivery: entry.item.id == lastOutgoingID
                ))
                lastBubble = bubble
            }
            previousItem = entry.item
            previousDate = entry.date
        }
        return ConversationDerived(rows: rows, pending: pendingParts(thread), lastOutgoingID: lastOutgoingID)
    }

    private func messages(_ thread: InboxThread) -> some View {
        let signature = ThreadSignature(thread)
        let derived = timelineCache.value(for: signature) { buildDerived(thread) }
        let rows = derived.rows
        let pending = derived.pending
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if rows.isEmpty {
                        EmptyStateView(icon: "bubble.left", title: "No messages yet")
                    }
                    ForEach(rows) { row in
                        if let separator = row.separator {
                            Text(separator)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Theme.tertiaryText)
                                .padding(.top, 14)
                                .padding(.bottom, 6)
                        }
                        switch row.item {
                        case .activity(let activity):
                            activityNote(activity)
                        case .bubble(let bubble):
                            if row.showsAutoCaption {
                                autoCaption(bubble.sentBy)
                            }
                            BubbleView(
                                bubble: bubble,
                                tightTop: row.tightTop,
                                linksEmails: linksEmails
                            )
                            .equatable()
                            if row.showsDelivery {
                                deliveryStatus(bubble)
                            }
                        }
                    }
                    // Scheduled template messages, still unsent: after the real
                    // messages, where their send instants belong.
                    ForEach(pending) { part in
                        if part.index == 0 {
                            pendingCaption
                        }
                        PendingMessageBubble(
                            text: part.text,
                            sendAt: part.date,
                            isEmail: part.isEmail,
                            tightTop: part.index > 0,
                            sendDue: { pendingSendDue(part) }
                        )
                        .equatable()
                    }
                    Color.clear.frame(height: 1).id(Self.bottomID)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await store.refresh() }
            .onChange(of: rows.last?.id) {
                withAnimation(.snappy) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
            }
            .onChange(of: pending.count) {
                withAnimation(.snappy) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
            }
            .onChange(of: scrollToBottomToken) {
                withAnimation(.snappy) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
            }
        }
    }

    private static let bottomID = "bottom"

    /// A scheduled part's countdown hit zero: re-read the thread so the real
    /// message replaces the placeholder. Once per part; the poll covers the
    /// few seconds dispatch takes after the scheduled instant.
    private func pendingSendDue(_ part: PendingPartRow) {
        let key = part.id
        guard !pendingDueKeys.contains(key) else { return }
        pendingDueKeys.insert(key)
        Task {
            _ = await store.thread(line: line, handle: handle)
        }
    }

    /// The small "Scheduled" line above a run of pending bubbles.
    private var pendingCaption: some View {
        HStack(spacing: 4) {
            Image(systemName: "clock").font(.system(size: 8))
            Text("Scheduled").lineLimit(1)
        }
        .font(.caption2)
        .foregroundStyle(Theme.tertiaryText)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 10)
        .padding(.bottom, 3)
        .padding(.trailing, 4)
    }

    /// A tracked thing the agent did, like iMessage's own centered system lines.
    private func activityNote(_ activity: ThreadActivity) -> some View {
        Text(activity.text)
            .font(.caption2)
            .foregroundStyle(Theme.tertiaryText)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 32)
            .padding(.top, 10)
            .padding(.bottom, 2)
    }

    /// A day/time line before the first row and after any gap over an hour.
    private func separator(_ date: Date, previous: Date?) -> String? {
        if let previous, date.timeIntervalSince(previous) < 3600 { return nil }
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

    /// Addresses in bubbles are tappable when an email quick action can go to them.
    private var linksEmails: Bool {
        guard let thread, thread.agent != nil else { return false }
        return thread.quickActions.contains(where: \.isEmail)
    }
}

/// The composer bar, with its own draft and focus state. Keeping the draft
/// here means typing re-renders only the text field and send button, not the
/// conversation body and its message bubbles.
private struct ConversationComposer: View {
    let autoReply: InboxAutoReply.Run?
    let isActingOnAutoReply: Bool
    let hasThread: Bool
    let hasAgent: Bool
    let quickActionsEmpty: Bool
    let threadError: String?
    let onApprove: () -> Void
    let onDismiss: () -> Void
    let onQuickActions: () -> Void
    let onFocus: () -> Void

    @Environment(AppState.self) private var appState
    @State private var draft = ""
    @FocusState private var focused: Bool

    private var store: InboxStore { appState.inbox }

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(spacing: 6) {
            if hasThread, let autoReply {
                AutoReplyCard(
                    run: autoReply,
                    isBusy: isActingOnAutoReply,
                    approve: onApprove,
                    dismiss: onDismiss
                )
            }
            if hasThread, let threadError {
                Text(threadError)
                    .font(.caption)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(alignment: .bottom, spacing: 8) {
                if hasThread, hasAgent {
                    // Quick actions live here, like iMessage's apps button, so
                    // they're always one tap away; the sheet explains an empty list.
                    Button { onQuickActions() } label: {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(quickActionsEmpty ? Theme.tertiaryText : Theme.primaryText)
                            .frame(width: 34, height: 34)
                            .background(RaisedGloss(shape: Circle()))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Quick actions")
                    .padding(.bottom, 1)
                }
                TextField("Text message", text: $draft, axis: .vertical)
                    .font(.body)
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1...6)
                    .focused($focused)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(RecessedWell(shape: RoundedRectangle(cornerRadius: 19, style: .continuous)))
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(trimmedDraft.isEmpty || store.isSending ? Theme.tertiaryText : Theme.primaryText)
                        .frame(width: 34, height: 34)
                        .background {
                            if trimmedDraft.isEmpty || store.isSending {
                                RecessedWell(shape: Circle())
                            } else {
                                RaisedGloss(shape: Circle())
                            }
                        }
                }
                .buttonStyle(.plain)
                .disabled(trimmedDraft.isEmpty || store.isSending || !hasThread)
                .padding(.bottom, 1)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(RaisedGloss(shape: Rectangle()))
        .onChange(of: focused) { _, isFocused in
            if isFocused { onFocus() }
        }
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

/// The auto-reply engine's view of the open conversation, as on the web
/// inbox: a reply waiting for one tap, a live-mode run already scheduled (still
/// cancellable), a flagged run that needs Lukas, or a muted note of what shadow
/// mode would have sent.
private struct AutoReplyCard: View {
    let run: InboxAutoReply.Run
    let isBusy: Bool
    let approve: () -> Void
    let dismiss: () -> Void

    var body: some View {
        switch run.phase {
        case .shadow:
            if let chosen = run.chosen {
                (Text("Would have sent (\(chosen.label)): ").fontWeight(.medium)
                    + Text(chosen.steps.map(\.summary).joined(separator: " · ")))
                    .font(.caption)
                    .foregroundStyle(Theme.tertiaryText)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .flagged:
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                StatusLight(.attention)
                Image(systemName: "exclamationmark.bubble.fill")
                    .foregroundStyle(Theme.secondaryText)
                (Text("Needs you: ").fontWeight(.semibold)
                    + Text(run.flagReason?.nilIfBlank ?? "the auto reply couldn't decide"))
                    .font(.footnote)
                    .foregroundStyle(Theme.primaryText)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("Dismiss", action: dismiss)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.secondaryText)
                    .buttonStyle(.plain)
                    .disabled(isBusy)
            }
            .skeuoWell()
        case .awaitingApproval:
            if let chosen = run.chosen {
                awaiting(chosen)
            }
        case .scheduled:
            scheduled(run.chosen)
        case nil:
            EmptyView()
        }
    }

    /// A live-mode run already on its way: the chosen texts, when they go out,
    /// and the one thing left to do — cancel it before dispatch sends.
    private func scheduled(_ chosen: InboxAutoReply.Candidate?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label {
                Text("Scheduled to send" + scheduledWhen + (chosen.map { " · \($0.label)" } ?? ""))
            } icon: {
                Image(systemName: "clock")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.secondaryText)

            if let chosen {
                ForEach(Array(chosen.steps.enumerated()), id: \.offset) { _, step in
                    stepView(step)
                }
            }

            if let reason = run.aiReason?.nilIfBlank {
                Text(reason)
                    .font(.caption2)
                    .foregroundStyle(Theme.tertiaryText)
            }

            HStack(spacing: 8) {
                Spacer()
                Button(action: dismiss) {
                    Text("Cancel")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(RaisedGloss(shape: Capsule()))
                }
                .buttonStyle(.plain)
            }
            .disabled(isBusy)
            .opacity(isBusy ? 0.6 : 1)
        }
        .card(padding: 12)
    }

    /// " · Today 3:42 PM", or the full day-time when it isn't today.
    private var scheduledWhen: String {
        guard let date = DateFormatting.parse(run.scheduledFor) else { return "" }
        if Calendar.current.isDateInToday(date) {
            return " · Today \(DateFormatting.time.string(from: date))"
        }
        return " · \(DateFormatting.dayTime.string(from: date))"
    }

    private func awaiting(_ chosen: InboxAutoReply.Candidate) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label {
                Text("Reply ready to approve · \(chosen.label)" + (run.intent.map { " · \($0)" } ?? ""))
            } icon: {
                Image(systemName: "sparkles")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.secondaryText)

            ForEach(Array(chosen.steps.enumerated()), id: \.offset) { _, step in
                stepView(step)
            }

            if let reason = run.aiReason?.nilIfBlank {
                Text(reason)
                    .font(.caption2)
                    .foregroundStyle(Theme.tertiaryText)
            }

            HStack(spacing: 8) {
                Spacer()
                Button(action: dismiss) {
                    Text("Dismiss")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(RaisedGloss(shape: Capsule()))
                }
                .buttonStyle(.plain)
                Button(action: approve) {
                    Text("Approve")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(RaisedGloss(shape: Capsule()))
                }
                .buttonStyle(.plain)
            }
            .disabled(isBusy)
            .opacity(isBusy ? 0.6 : 1)
        }
        .card(padding: 12)
    }

    @ViewBuilder
    private func stepView(_ step: InboxAutoReply.Step) -> some View {
        switch step.type {
        case "text":
            VStack(alignment: .trailing, spacing: 6) {
                ForEach(Array(textParts(step).enumerated()), id: \.offset) { _, part in
                    Text(part)
                        .font(.subheadline)
                        .foregroundStyle(Theme.primaryText)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 7)
                        .background(RaisedGloss(shape: RoundedRectangle(cornerRadius: 14, style: .continuous)))
                        .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case "email":
            VStack(alignment: .leading, spacing: 3) {
                Label("Email to \(step.to ?? "")", systemImage: "envelope")
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                Text(step.subject ?? "")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.primaryText)
                Text(step.body ?? "")
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                    .lineLimit(6)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RecessedWell(shape: RoundedRectangle(cornerRadius: 12, style: .continuous)))
        case "wait":
            Label("Waits \(step.minutes ?? 0) min", systemImage: "clock")
                .font(.caption)
                .foregroundStyle(Theme.secondaryText)
        case "set_status":
            Label("Status → \(step.relationshipStatus ?? step.type)", systemImage: "tag")
                .font(.caption)
                .foregroundStyle(Theme.secondaryText)
        default:
            Text(step.type)
                .font(.caption)
                .foregroundStyle(Theme.tertiaryText)
        }
    }

    /// A text step's messages, one bubble each. The server sends the rendered
    /// parts joined with a blank line (`text`), so a template that sends more
    /// than one text reads here as separate bubbles, exactly as it goes out.
    private func textParts(_ step: InboxAutoReply.Step) -> [String] {
        guard let text = step.text?.nilIfBlank else { return [] }
        let parts = text.components(separatedBy: "\n\n").compactMap(\.nilIfBlank)
        return parts.isEmpty ? [text] : parts
    }
}

/// One bubble: trailing accent for Lukas, leading neutral for the agent.
struct BubbleView: View, @MainActor Equatable {
    let bubble: ThreadBubble
    /// Same sender as the bubble above: sit closer to it.
    let tightTop: Bool
    /// Turn email addresses into links the conversation handles (email quick actions).
    var linksEmails = false

    static func == (lhs: BubbleView, rhs: BubbleView) -> Bool {
        lhs.tightTop == rhs.tightTop && lhs.linksEmails == rhs.linksEmails
            && lhs.bubble.id == rhs.bubble.id
            && lhs.bubble.direction == rhs.bubble.direction
            && lhs.bubble.body == rhs.bubble.body
            && lhs.bubble.sentAt == rhs.bubble.sentAt
            && lhs.bubble.deliveredAt == rhs.bubble.deliveredAt
            && lhs.bubble.error == rhs.bubble.error
            && lhs.bubble.hasAttachments == rhs.bubble.hasAttachments
            && lhs.bubble.pending == rhs.bubble.pending
            && lhs.bubble.status == rhs.bubble.status
            && lhs.bubble.sendError == rhs.bubble.sendError
            && lhs.bubble.sentBy?.kind == rhs.bubble.sentBy?.kind
            && lhs.bubble.sentBy?.template == rhs.bubble.sentBy?.template
            && lhs.bubble.sentBy?.variant == rhs.bubble.sentBy?.variant
    }

    private static let emailScheme = "leadfinder-email"
    private static let emailPattern = try? NSRegularExpression(
        pattern: "[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}",
        options: .caseInsensitive
    )

    /// The address behind a link made by `linkedText`, if that's what the URL is.
    static func email(from url: URL) -> String? {
        guard url.scheme == emailScheme else { return nil }
        return URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "to" })?.value?.nilIfBlank
    }

    private var linkedText: AttributedString {
        var attributed = AttributedString(text)
        guard linksEmails, text.contains("@"), let regex = Self.emailPattern else { return attributed }
        let ns = text as NSString
        for match in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            var email = ns.substring(with: match.range)
            while email.hasSuffix(".") { email.removeLast() }
            guard let range = Range(NSRange(location: match.range.location, length: (email as NSString).length), in: text),
                  let lower = AttributedString.Index(range.lowerBound, within: attributed),
                  let upper = AttributedString.Index(range.upperBound, within: attributed)
            else { continue }
            var components = URLComponents()
            components.scheme = Self.emailScheme
            components.host = "compose"
            components.queryItems = [URLQueryItem(name: "to", value: email)]
            attributed[lower..<upper].link = components.url
            attributed[lower..<upper].underlineStyle = .single
            attributed[lower..<upper].foregroundColor = Theme.primaryText
        }
        return attributed
    }

    private var outgoing: Bool { !bubble.isInbound }

    private var text: String {
        if let body = bubble.body?.nilIfBlank { return body }
        return bubble.hasAttachments ? "📎 Attachment" : "(no text)"
    }

    var body: some View {
        HStack {
            if outgoing { Spacer(minLength: 56) }
            Text(linkedText)
                .font(.body)
                .foregroundStyle(Theme.primaryText)
                .padding(.horizontal, 13)
                .padding(.vertical, 8)
                .background {
                    if outgoing {
                        RaisedGloss(shape: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    } else {
                        RecessedWell(shape: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    }
                }
                .opacity(bubble.isWaiting ? 0.6 : 1)
                .overlay(alignment: .bottomTrailing) {
                    if bubble.didFail {
                        Image(systemName: "exclamationmark.circle.fill")
                            .foregroundStyle(Theme.danger)
                            .background(RecessedWell(shape: Circle()))
                            .offset(x: 6, y: 4)
                    }
                }
                .textSelection(.enabled)
            if !outgoing { Spacer(minLength: 56) }
        }
        .padding(.top, tightTop ? 2 : 8)
    }
}

/// A template message the automation has scheduled but not sent: a faded,
/// dashed bubble trailing like an outgoing one, with a live countdown to this
/// part's own send instant. When the countdown reaches zero, `sendDue` asks the
/// thread to reload so the real message replaces it.
struct PendingMessageBubble: View, @MainActor Equatable {
    let text: String
    /// The exact instant this part goes out.
    let sendAt: Date
    /// An email step: `text` is the subject line.
    var isEmail = false
    /// Follows the bubble above in the same group: sit closer to it.
    var tightTop = false
    /// Called once when the countdown reaches zero.
    var sendDue: () -> Void = {}

    static func == (lhs: PendingMessageBubble, rhs: PendingMessageBubble) -> Bool {
        lhs.text == rhs.text && lhs.sendAt == rhs.sendAt
            && lhs.isEmail == rhs.isEmail && lhs.tightTop == rhs.tightTop
    }

    var body: some View {
        HStack {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 0) {
                bubble
                ScheduledCountdown(sendAt: sendAt)
            }
        }
        .padding(.top, tightTop ? 2 : 8)
        // Sleeps until the scheduled instant (cancelled when the bubble goes
        // away); an already-due part tells the thread at once.
        .task(id: sendAt) {
            let remaining = sendAt.timeIntervalSinceNow
            if remaining > 0 {
                try? await Task.sleep(for: .seconds(remaining))
            }
            guard !Task.isCancelled else { return }
            sendDue()
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel((isEmail ? "Scheduled email: " : "Scheduled text: ") + text)
    }

    private var bubble: some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            if isEmail {
                Image(systemName: "envelope")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Theme.secondaryText)
            }
            Text(text)
                .font(.body)
                .foregroundStyle(Theme.primaryText)
                .opacity(0.55)
                .multilineTextAlignment(.leading)
                .textSelection(.enabled)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 8)
        .background(RecessedWell(shape: RoundedRectangle(cornerRadius: 18, style: .continuous)))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(
                    Theme.secondaryText.opacity(0.7),
                    style: StrokeStyle(lineWidth: 1.5, dash: [6, 4])
                )
        )
    }
}

/// The live countdown below a scheduled bubble. Isolated in its own view so
/// TimelineView's one-second tick re-evaluates only this label.
private struct ScheduledCountdown: View {
    let sendAt: Date

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(countdown(at: context.date))
                .font(.caption2.weight(.medium).monospacedDigit())
                .foregroundStyle(Theme.tertiaryText)
                .padding(.top, 3)
                .padding(.trailing, 4)
        }
    }

    /// "Sending…" once due, else the time left as m:ss (h:mm:ss past an hour).
    private func countdown(at now: Date) -> String {
        let remaining = sendAt.timeIntervalSince(now)
        guard remaining > 0 else { return "Sending…" }
        let total = Int(remaining.rounded(.down))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let seconds = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%d:%02d", minutes, seconds)
    }
}
