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
    @State private var toast: String?
    /// The auto-reply engine's run for this conversation, if any is showing.
    @State private var autoReply: InboxAutoReply.Run?
    @State private var isActingOnAutoReply = false
    /// Scheduled parts whose countdown already fired, so each reloads once
    /// even if the server still lists it while dispatch catches up.
    @State private var pendingDueKeys: Set<String> = []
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

    /// One row of the merged conversation timeline.
    private struct TimelineRow: Identifiable {
        let item: ConversationItem
        let date: Date

        var id: String { item.id }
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

    /// Bubbles and tracked notes in one oldest → newest list. A message wins a
    /// tie, so a note that shares a timestamp with its text sits just below it.
    private func timeline(_ thread: InboxThread) -> [TimelineRow] {
        var rows: [(item: ConversationItem, date: Date, order: Int)] = []
        for (order, bubble) in thread.messages.enumerated() {
            rows.append((.bubble(bubble), bubble.sentDate ?? Date(), order))
        }
        for (offset, activity) in thread.activityLog.enumerated() {
            guard let date = activity.date else { continue }
            rows.append((.activity(activity), date, thread.messages.count + offset))
        }
        return rows
            .sorted { $0.date == $1.date ? $0.order < $1.order : $0.date < $1.date }
            .map { TimelineRow(item: $0.item, date: $0.date) }
    }

    private func messages(_ thread: InboxThread) -> some View {
        let rows = timeline(thread)
        let pending = pendingParts(thread)
        let lastOutgoingID = rows.last { row in
            if case .bubble(let bubble) = row.item { return !bubble.isInbound }
            return false
        }?.id
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if rows.isEmpty {
                        EmptyStateView(icon: "bubble.left", title: "No messages yet")
                    }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        let previous = index > 0 ? rows[index - 1] : nil
                        if let separator = separator(row.date, previous: previous?.date) {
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
                            let earlier = previousBubble(before: index, in: rows)
                            if bubble.sentBy?.isAuto == true, earlier?.sentBy?.isAuto != true {
                                autoCaption(bubble.sentBy)
                            }
                            BubbleView(
                                bubble: bubble,
                                tightTop: tightTop(index, in: rows, bubble: bubble),
                                linksEmails: linksEmails
                            )
                            if row.id == lastOutgoingID {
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
            .onChange(of: composerFocused) {
                if composerFocused {
                    withAnimation(.snappy) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                }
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

    /// The latest bubble above this row, ignoring any notes in between (the
    /// automated-send caption reads across them).
    private func previousBubble(before index: Int, in rows: [TimelineRow]) -> ThreadBubble? {
        guard index > 0 else { return nil }
        for row in rows[..<index].reversed() {
            if case .bubble(let bubble) = row.item { return bubble }
        }
        return nil
    }

    /// The row right above is a bubble from the same sender: sit closer to it.
    private func tightTop(_ index: Int, in rows: [TimelineRow], bubble: ThreadBubble) -> Bool {
        guard index > 0, case .bubble(let previous) = rows[index - 1].item else { return false }
        return previous.direction == bubble.direction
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

    // MARK: - Composer

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var composer: some View {
        VStack(spacing: 6) {
            if thread != nil, let run = autoReply {
                AutoReplyCard(
                    run: run,
                    isBusy: isActingOnAutoReply,
                    approve: { actOnAutoReply(approve: true) },
                    dismiss: { actOnAutoReply(approve: false) }
                )
            }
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
                Image(systemName: "exclamationmark.bubble.fill")
                    .foregroundStyle(Theme.warning)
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
            .padding(10)
            .background(Theme.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Theme.warning.opacity(0.35), lineWidth: 0.5)
            )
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
                        .background(Theme.cardRaised, in: Capsule())
                        .overlay(Capsule().strokeBorder(Theme.border, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
            }
            .disabled(isBusy)
            .opacity(isBusy ? 0.6 : 1)
        }
        .padding(12)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Theme.border, lineWidth: 0.5)
        )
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
                        .background(Theme.cardRaised, in: Capsule())
                        .overlay(Capsule().strokeBorder(Theme.border, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                Button(action: approve) {
                    Text("Approve")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.background)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(Theme.accent, in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .disabled(isBusy)
            .opacity(isBusy ? 0.6 : 1)
        }
        .padding(12)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Theme.border, lineWidth: 0.5)
        )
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
                        .background(Theme.cardRaised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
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
            .background(Theme.cardRaised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
struct BubbleView: View {
    let bubble: ThreadBubble
    /// Same sender as the bubble above: sit closer to it.
    let tightTop: Bool
    /// Turn email addresses into links the conversation handles (email quick actions).
    var linksEmails = false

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
        guard linksEmails, let regex = Self.emailPattern else { return attributed }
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
            attributed[lower..<upper].foregroundColor = outgoing ? Theme.background : Theme.accent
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

/// A template message the automation has scheduled but not sent: a faded,
/// dashed bubble trailing like an outgoing one, with a live countdown to this
/// part's own send instant. When the countdown reaches zero, `sendDue` asks the
/// thread to reload so the real message replaces it.
struct PendingMessageBubble: View {
    let text: String
    /// The exact instant this part goes out.
    let sendAt: Date
    /// An email step: `text` is the subject line.
    var isEmail = false
    /// Follows the bubble above in the same group: sit closer to it.
    var tightTop = false
    /// Called once when the countdown reaches zero.
    var sendDue: () -> Void = {}

    var body: some View {
        HStack {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 0) {
                bubble
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(countdown(at: context.date))
                        .font(.caption2.weight(.medium).monospacedDigit())
                        .foregroundStyle(Theme.tertiaryText)
                        .padding(.top, 3)
                        .padding(.trailing, 4)
                }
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
        .background(Theme.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(
                    Theme.secondaryText.opacity(0.7),
                    style: StrokeStyle(lineWidth: 1.5, dash: [6, 4])
                )
        )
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
