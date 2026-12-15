import Foundation
import Observation

/// The iPhone inbox: the conversation list, the open thread, and the poll that
/// keeps both current while the tab is on screen.
///
/// The line's Mac bridge reports what Messages sees about every ten seconds, so
/// this refreshes on a similar rhythm: every 10 s normally, and every 2.5 s
/// while the open thread still has a bubble waiting on the bridge. A text sent
/// from here shows up immediately as a pending bubble; the server's own pending
/// outbox row replaces it on the next read.
@MainActor
@Observable
final class InboxStore {
    private(set) var conversations: InboxConversations?
    private(set) var isLoading = false
    /// The last list failure, worded for the screen.
    private(set) var error: String?

    /// The open conversation, nil until `thread(line:handle:)` is called.
    private(set) var thread: InboxThread?
    private(set) var isThreadLoading = false
    /// A send or thread failure; the composer shows it inline.
    private(set) var threadError: String?
    private(set) var isSending = false
    /// A quick action is in flight (an email can take a moment). The reply bar
    /// disables its buttons while this is true.
    private(set) var isSendingQuickAction = false
    /// What the last quick action did — the email's `note`, or the queued
    /// outbox id — for the screen's confirmation line.
    private(set) var lastQuickAction: InboxQuickActionSend?

    @ObservationIgnored private let client: APIClient
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var isRefreshing = false

    /// The line the open thread belongs to; polling follows it.
    private var openLineId: String?
    /// The handle whose thread is open ("+15551234567" or an email).
    private var openHandle: String?

    init(client: APIClient = .shared) {
        self.client = client
    }

    /// Sum of every conversation's unread inbound messages, for the tab badge.
    var totalUnread: Int { conversations?.totalUnread ?? 0 }

    /// The open thread has a bubble the bridge hasn't picked up yet, so the
    /// poll runs at the faster interval.
    var hasPendingBubble: Bool { thread?.hasPending ?? false }

    // MARK: - Reads

    /// Reloads the list, and the open thread with it. Safe to call from
    /// `.task` on appear and from the poll; overlapping calls are dropped.
    func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }

        let wantsLoading = conversations == nil
        if isLoading != wantsLoading { isLoading = wantsLoading }
        do {
            let loaded = try await client.inbox()
            // Polling every 10 s usually returns the same inbox. Assigning the
            // value unconditionally republished the store and rebuilt the list.
            if conversations?.sameContent(as: loaded) != true {
                conversations = loaded
            }
            if error != nil { error = nil }
        } catch is CancellationError {
            // The screen went away; not a failure.
        } catch let urlError as URLError where urlError.code == .cancelled {
            // Same.
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if error != message { error = message }
        } catch {
            let message = error.localizedDescription
            if self.error != message { self.error = message }
        }
        if isLoading { isLoading = false }

        if let line = openLineId, let handle = openHandle {
            await loadThread(line: line, handle: handle, quiet: true)
        }
    }

    /// Opens one conversation and holds it in `thread`. Returns it too, so a
    /// caller can act on the value it just loaded.
    @discardableResult
    func thread(line: String, handle: String) async -> InboxThread? {
        if openLineId != line || openHandle != handle {
            if lastQuickAction != nil { lastQuickAction = nil }
            if threadError != nil { threadError = nil }
        }
        openLineId = line
        openHandle = handle
        return await loadThread(line: line, handle: handle, quiet: false)
    }

    /// The screen went away: forget the thread so the next open loads fresh,
    /// and let the poll go back to the slow interval.
    func closeThread() {
        openLineId = nil
        openHandle = nil
        if thread != nil { thread = nil }
        if threadError != nil { threadError = nil }
        if lastQuickAction != nil { lastQuickAction = nil }
    }

    // MARK: - Writing

    /// Sends what Lukas typed, with any files he picked. Shows it as a pending
    /// bubble at once, then refreshes so the server's pending outbox row takes
    /// over. Returns false (with `threadError` set) when queueing failed.
    ///
    /// The server needs text whenever files are attached, so an empty body is
    /// still a no-op. Resize `attachments` with
    /// `ConversationRouter.prepareAttachments` first: it keeps the request
    /// under the size the API accepts.
    @discardableResult
    func send(text: String, attachments: [UploadAttachment] = []) async -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, let line = openLineId, let handle = openHandle else { return false }

        let bubble = ThreadBubble.optimistic(body, hasAttachments: !attachments.isEmpty)
        if var open = thread {
            open.messages.append(bubble)
            thread = open
        }
        isSending = true
        defer { isSending = false }

        do {
            try await client.sendInboxText(
                line: line,
                handle: handle,
                text: body,
                attachments: attachments.isEmpty ? nil : attachments
            )
            threadError = nil
            await refresh()
            return true
        } catch let apiError as APIError {
            threadError = apiError.errorDescription
        } catch {
            threadError = error.localizedDescription
        }
        if var open = thread {
            open.messages.removeAll { $0.id == bubble.id }
            thread = open
        }
        return false
    }

    /// Sends one of the open thread's quick actions and refreshes so the queued
    /// text shows up as a pending bubble. **An email quick action sends real
    /// email**, so the caller must be the confirm button.
    ///
    /// `presetId` comes from `thread.quickActions`; `email` overrides the
    /// address on file for an email action. Returns false, with `threadError`
    /// set, when the send failed.
    @discardableResult
    func sendQuickAction(presetId: String, email: String? = nil) async -> Bool {
        guard let line = openLineId, let handle = openHandle, !isSendingQuickAction else { return false }
        isSendingQuickAction = true
        lastQuickAction = nil
        defer { isSendingQuickAction = false }

        do {
            let result = try await client.sendInboxQuickAction(
                line: line,
                handle: handle,
                presetId: presetId,
                email: email
            )
            lastQuickAction = result
            threadError = nil
            await refresh()
            return true
        } catch let apiError as APIError {
            threadError = apiError.errorDescription
        } catch {
            threadError = error.localizedDescription
        }
        return false
    }

    /// The open conversation has been read: clears its unread count on the
    /// server and in the list.
    func markSeen() async {
        guard let line = openLineId, let handle = openHandle else { return }
        await markSeen(line: line, handle: handle)
    }

    func markSeen(line: String, handle: String) async {
        do {
            try await client.markInboxSeen(line: line, handle: handle)
            if var list = conversations,
               let index = list.conversations.firstIndex(where: { $0.lineId == line && $0.handle == handle }),
               list.conversations[index].unread != 0 {
                list.conversations[index].unread = 0
                conversations = list
            }
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if threadError != message { threadError = message }
        } catch {
            let message = error.localizedDescription
            if threadError != message { threadError = message }
        }
    }

    // MARK: - Polling

    /// Refreshes every 10 s, or every 2.5 s while the open thread has a
    /// pending bubble. The view calls this on appear and `stopPolling` on
    /// disappear, so nothing polls in the background.
    func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let wait: Duration = self.hasPendingBubble ? .milliseconds(2500) : .seconds(10)
                do {
                    try await Task.sleep(for: wait)
                } catch {
                    return
                }
                if Task.isCancelled { return }
                await self.refresh()
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    // MARK: - Private

    @discardableResult
    private func loadThread(line: String, handle: String, quiet: Bool) async -> InboxThread? {
        let changedConversation = thread?.lineId != line || thread?.handle != handle
        let wantsLoading = !quiet || changedConversation
        if isThreadLoading != wantsLoading { isThreadLoading = wantsLoading }
        defer { if isThreadLoading { isThreadLoading = false } }

        do {
            var loaded = try await client.inboxThread(line: line, handle: handle)
            // A bubble typed here and not yet queued isn't in the server's
            // answer; keep it on screen until its outbox row arrives.
            if let current = thread, current.lineId == line, current.handle == handle {
                for bubble in current.messages where bubble.id.hasPrefix("optimistic-") {
                    // Taken over by the server's pending row — or already sent:
                    // the Bluetooth bridge often sends within seconds, before
                    // this refresh ever sees the row pending (2026-12-11).
                    let typedAt = bubble.sentDate ?? Date()
                    let queued = loaded.messages.contains {
                        $0.direction == "out" && $0.body == bubble.body
                            && ($0.pending || ($0.sentDate ?? .distantPast) >= typedAt.addingTimeInterval(-60))
                    }
                    if !queued, !loaded.messages.contains(where: { $0.id == bubble.id }) {
                        loaded.messages.append(bubble)
                    }
                }
                loaded.messages.sort { ($0.sentDate ?? .distantPast) < ($1.sentDate ?? .distantPast) }
            }
            // A quiet poll that found the same thread shouldn't republish the
            // whole conversation and re-render its bubbles.
            if thread?.sameContent(as: loaded) != true {
                thread = loaded
            }
            if threadError != nil { threadError = nil }
            return loaded
        } catch is CancellationError {
            return nil
        } catch let urlError as URLError where urlError.code == .cancelled {
            return nil
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if threadError != message { threadError = message }
        } catch {
            let message = error.localizedDescription
            if threadError != message { threadError = message }
        }
        return nil
    }
}

// MARK: - Content equality (poll de-duplication)

private extension InboxConversations {
    func sameContent(as other: InboxConversations) -> Bool {
        guard cold.count == other.cold.count,
              cold.recent.count == other.cold.recent.count,
              conversations.count == other.conversations.count
        else { return false }
        for (a, b) in zip(cold.recent, other.cold.recent) where !a.sameContent(as: b) { return false }
        for (a, b) in zip(conversations, other.conversations) where !a.sameContent(as: b) { return false }
        return true
    }
}

private extension InboxConversations.Conversation {
    func sameContent(as other: Self) -> Bool {
        lineId == other.lineId && linePhone == other.linePhone && handle == other.handle
            && agentId == other.agentId && agentName == other.agentName
            && lastAt == other.lastAt && lastBody == other.lastBody
            && lastDirection == other.lastDirection && unread == other.unread
            && relationshipStatus == other.relationshipStatus
    }
}

private extension InboxConversations.ColdConversation {
    func sameContent(as other: Self) -> Bool {
        lineId == other.lineId && linePhone == other.linePhone && handle == other.handle
            && agentId == other.agentId && agentName == other.agentName
            && lastSentAt == other.lastSentAt && lastBody == other.lastBody
            && relationshipStatus == other.relationshipStatus
            && replied == other.replied && unread == other.unread
    }
}

private extension InboxThread {
    func sameContent(as other: InboxThread) -> Bool {
        guard lineId == other.lineId, linePhone == other.linePhone, handle == other.handle,
              messages.count == other.messages.count,
              activityLog.count == other.activityLog.count,
              scheduledMessages.count == other.scheduledMessages.count
        else { return false }
        for (a, b) in zip(messages, other.messages) where !a.sameContent(as: b) { return false }
        for (a, b) in zip(activityLog, other.activityLog) where !a.sameContent(as: b) { return false }
        for (a, b) in zip(scheduledMessages, other.scheduledMessages) where !a.sameContent(as: b) { return false }
        guard agent.sameContent(as: other.agent) else { return false }
        switch (replyTools, other.replyTools) {
        case (nil, nil): break
        case let (a?, b?): if !a.sameContent(as: b) { return false }
        default: return false
        }
        return true
    }
}

private extension Optional where Wrapped == ThreadAgent {
    func sameContent(as other: ThreadAgent?) -> Bool {
        switch (self, other) {
        case (nil, nil): return true
        case let (a?, b?):
            return a.id == b.id && a.name == b.name && a.email == b.email
                && a.brokerage == b.brokerage && a.relationshipStatus == b.relationshipStatus
        default: return false
        }
    }
}

private extension ThreadAgent {
    func sameContent(as other: ThreadAgent?) -> Bool {
        guard let other else { return false }
        return id == other.id && name == other.name && email == other.email
            && brokerage == other.brokerage && relationshipStatus == other.relationshipStatus
    }
}

private extension ThreadBubble {
    func sameContent(as other: ThreadBubble) -> Bool {
        let sameSentBy: Bool
        switch (sentBy, other.sentBy) {
        case (nil, nil): sameSentBy = true
        case let (a?, b?):
            sameSentBy = a.kind == b.kind && a.template == b.template && a.variant == b.variant
        default: sameSentBy = false
        }
        return id == other.id && direction == other.direction && body == other.body
            && sentAt == other.sentAt && deliveredAt == other.deliveredAt
            && error == other.error && hasAttachments == other.hasAttachments
            && pending == other.pending && status == other.status
            && sendError == other.sendError && sameSentBy
    }
}

private extension ThreadActivity {
    func sameContent(as other: ThreadActivity) -> Bool {
        id == other.id && kind == other.kind && at == other.at && text == other.text
    }
}

private extension PendingThreadMessage {
    func sameContent(as other: PendingThreadMessage) -> Bool {
        guard id == other.id, parts.count == other.parts.count else { return false }
        return zip(parts, other.parts).allSatisfy { pair in
            pair.0.text == pair.1.text && pair.0.sendAt == pair.1.sendAt && pair.0.email == pair.1.email
        }
    }
}

private extension ThreadReplyTools {
    func sameContent(as other: ThreadReplyTools) -> Bool {
        guard sendId == other.sendId, quickActions.count == other.quickActions.count else { return false }
        return zip(quickActions, other.quickActions).allSatisfy { pair in
            let a = pair.0, b = pair.1
            return a.presetId == b.presetId && a.name == b.name && a.channel == b.channel
                && a.text == b.text && a.subject == b.subject
                && a.attachments == b.attachments
                && a.usesPortfolioLink == b.usesPortfolioLink
                && a.isPortfolioLink == b.isPortfolioLink
                && a.error == b.error
        }
    }
}
