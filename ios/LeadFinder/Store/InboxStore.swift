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

        isLoading = conversations == nil
        do {
            conversations = try await client.inbox()
            error = nil
        } catch is CancellationError {
            // The screen went away; not a failure.
        } catch let urlError as URLError where urlError.code == .cancelled {
            // Same.
        } catch let apiError as APIError {
            error = apiError.errorDescription
        } catch {
            self.error = error.localizedDescription
        }
        isLoading = false

        if let line = openLineId, let handle = openHandle {
            await loadThread(line: line, handle: handle, quiet: true)
        }
    }

    /// Opens one conversation and holds it in `thread`. Returns it too, so a
    /// caller can act on the value it just loaded.
    @discardableResult
    func thread(line: String, handle: String) async -> InboxThread? {
        if openLineId != line || openHandle != handle {
            lastQuickAction = nil
            threadError = nil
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
        thread = nil
        threadError = nil
        lastQuickAction = nil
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
               let index = list.conversations.firstIndex(where: { $0.lineId == line && $0.handle == handle }) {
                list.conversations[index].unread = 0
                conversations = list
            }
        } catch let apiError as APIError {
            threadError = apiError.errorDescription
        } catch {
            threadError = error.localizedDescription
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
        if !quiet || changedConversation {
            isThreadLoading = true
        }
        defer { isThreadLoading = false }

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
            thread = loaded
            threadError = nil
            return loaded
        } catch is CancellationError {
            return nil
        } catch let urlError as URLError where urlError.code == .cancelled {
            return nil
        } catch let apiError as APIError {
            threadError = apiError.errorDescription
        } catch {
            threadError = error.localizedDescription
        }
        return nil
    }
}
