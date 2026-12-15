import Foundation
import Observation

/// The Leads tab's automation panel: one market's iMessage line, today's
/// count against the cap, why it isn't sending, and the queue that would go
/// out next.
///
/// Status is kept per market key, so switching market tabs shows what the
/// server last said about that market instead of a blank panel. The panel
/// polls every 30 s while it's on screen; the view calls `startPolling` on
/// appear and `stopPolling` on disappear.
@MainActor
@Observable
final class AutoOutreachStore {
    /// The last status per market key ("local", "portland", …).
    private(set) var statuses: [String: AutoOutreachStatus] = [:]
    /// The market whose panel is on screen; set by `refresh(market:)`.
    private(set) var market: String?
    private(set) var isLoading = false
    /// The last failure per market key.
    private(set) var errors: [String: String] = [:]

    @ObservationIgnored private let client: APIClient
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var isRefreshing = false

    init(client: APIClient = .shared) {
        self.client = client
    }

    // MARK: - Reads

    func status(for market: String) -> AutoOutreachStatus? {
        statuses[market]
    }

    /// The panel's market status: the one `refresh(market:)` last asked for.
    var status: AutoOutreachStatus? {
        market.flatMap { statuses[$0] }
    }

    /// The current market's line; nil = the market isn't automated.
    var line: AutoOutreachStatus.Line? { status?.line }

    /// A line is configured, so the switch and the queue apply.
    var isAutomated: Bool { status?.isAutomated ?? false }

    /// Today's sends as a share of the cap, 0...1; nil without a cap.
    var progress: Double? { status?.progress }

    /// Today's count against the cap ("12 of 15 sent today").
    var sentLine: String { status?.sentLine ?? "" }

    /// The leads that would go out next.
    var queue: [AutoOutreachStatus.QueueEntry] { status?.queue ?? [] }

    /// "Next text in 2:41" / "Sending tomorrow at 9:00 AM" / "Paused: …" /
    /// "Automatic texting is off", for the current market.
    func statusLine(now: Date = Date()) -> String {
        status?.statusLine(now: now) ?? "Automatic texting is off"
    }

    /// The market's status is from a failed refresh; the panel shows the error
    /// under what it already had.
    var error: String? {
        market.flatMap { errors[$0] }
    }

    /// Loads one market's panel. Keeps the last good status on screen while the
    /// request is in flight and if it fails.
    func refresh(market: String) async {
        if self.market != market { self.market = market }
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }

        let wantsLoading = statuses[market] == nil
        if isLoading != wantsLoading { isLoading = wantsLoading }
        do {
            let loaded = try await client.autoOutreach(market: market)
            // Polling every 30 s usually returns the same status. Assigning it
            // unconditionally republished the store and redrew the whole panel.
            if statuses[market]?.sameContent(as: loaded) != true {
                statuses[market] = loaded
            }
            if errors[market] != nil { errors[market] = nil }
        } catch is CancellationError {
            // The screen went away; not a failure.
        } catch let urlError as URLError where urlError.code == .cancelled {
            // Same.
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if errors[market] != message { errors[market] = message }
        } catch {
            let message = error.localizedDescription
            if errors[market] != message { errors[market] = message }
        }
        if isLoading { isLoading = false }
    }

    // MARK: - Switches

    /// Flips the current market's automatic texting. The line's row changes on
    /// screen at once and the server's answer reconciles it.
    @discardableResult
    func setAutoSend(on: Bool) async -> Bool {
        guard let market, let line = statuses[market]?.line else { return false }
        statuses[market]?.line?.autoSend = on
        do {
            try await client.setAutoSend(lineId: line.id, on: on)
            await refresh(market: market)
            return true
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if errors[market] != message { errors[market] = message }
        } catch {
            let message = error.localizedDescription
            if errors[market] != message { errors[market] = message }
        }
        statuses[market]?.line?.autoSend = !on
        return false
    }

    /// "I've seen it, try again": clears the pause without touching the switch.
    @discardableResult
    func resume() async -> Bool {
        guard let market, let line = statuses[market]?.line else { return false }
        statuses[market]?.line?.pausedReason = nil
        do {
            try await client.resumeAutoOutreach(lineId: line.id)
            await refresh(market: market)
            return true
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if errors[market] != message { errors[market] = message }
        } catch {
            let message = error.localizedDescription
            if errors[market] != message { errors[market] = message }
        }
        statuses[market]?.line?.pausedReason = line.pausedReason
        return false
    }

    /// "Keep sending" on the held-for-today banner: resumes today and quiets
    /// the health check for the rest of the local day.
    @discardableResult
    func keepSending() async -> Bool {
        guard let market, let line = statuses[market]?.line else { return false }
        let previous = statuses[market]?.held
        statuses[market]?.held = nil
        do {
            try await client.keepSendingAutoOutreach(lineId: line.id)
            await refresh(market: market)
            return true
        } catch let apiError as APIError {
            let message = apiError.errorDescription
            if errors[market] != message { errors[market] = message }
        } catch {
            let message = error.localizedDescription
            if errors[market] != message { errors[market] = message }
        }
        statuses[market]?.held = previous
        return false
    }

    // MARK: - Polling

    /// Refreshes the panel every 30 s while it's visible.
    func startPolling(market: String? = nil) {
        if let market { self.market = market }
        guard pollTask == nil else { return }
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(30))
                } catch {
                    return
                }
                guard let self, !Task.isCancelled, let market = self.market else { continue }
                await self.refresh(market: market)
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }
}

private extension AutoOutreachStatus {
    func sameContent(as other: AutoOutreachStatus) -> Bool {
        let sameLine: Bool
        switch (line, other.line) {
        case (nil, nil):
            sameLine = true
        case let (a?, b?):
            sameLine = a.id == b.id && a.phone == b.phone && a.label == b.label
                && a.autoSend == b.autoSend && a.pausedReason == b.pausedReason
                && a.online == b.online && a.lastSeenAt == b.lastSeenAt
        default:
            sameLine = false
        }
        return sameLine
            && sentToday == other.sentToday
            && cap == other.cap
            && state == other.state
            && nextSendAt == other.nextSendAt
            && nextWindowStart == other.nextWindowStart
            && held == other.held
            && health == other.health
            && queue == other.queue
    }
}
