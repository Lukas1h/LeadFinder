import Foundation

/// The contact sheet's templates, fetched before the sheet opens.
///
/// Each lead card asks for its listing's options as it scrolls into view, so
/// tapping Contact shows the message straight away instead of a spinner. One
/// request per listing however often it's asked; entries go stale after a few
/// minutes because the server's recommendation depends on contact history.
@MainActor
final class MessageOptionsCache {
    static let shared = MessageOptionsCache()

    private struct Entry {
        let options: [MessageOption]
        let fetchedAt: Date
    }

    private var entries: [String: Entry] = [:]
    private var inFlight: [String: Task<[MessageOption], Error>] = [:]
    private let maxAge: TimeInterval = 10 * 60

    private func key(_ target: LeadTarget, _ type: String) -> String { "\(target.cacheKey)|\(type)" }

    /// What's already here, for the sheet's first frame.
    func cached(target: LeadTarget, type: String) -> [MessageOption]? {
        guard let entry = entries[key(target, type)],
              Date().timeIntervalSince(entry.fetchedAt) < maxAge
        else { return nil }
        return entry.options
    }

    func options(target: LeadTarget, type: String) async throws -> [MessageOption] {
        if let hit = cached(target: target, type: type) { return hit }
        let key = key(target, type)
        if let task = inFlight[key] { return try await task.value }

        let task = Task {
            try await APIClient.shared.messageOptions(target: target, type: type).presets
        }
        inFlight[key] = task
        defer { inFlight[key] = nil }
        let options = try await task.value
        entries[key] = Entry(options: options, fetchedAt: Date())
        return options
    }

    func prefetch(target: LeadTarget, type: String) {
        guard cached(target: target, type: type) == nil else { return }
        Task(priority: .utility) { _ = try? await options(target: target, type: type) }
    }

    /// After a text goes out the recommendation changes, so don't reuse it.
    func forget(target: LeadTarget) {
        entries = entries.filter { !$0.key.hasPrefix("\(target.cacheKey)|") }
    }

    // Listing shorthands, for the many listing-only callers.
    func cached(listingId: String, type: String) -> [MessageOption]? { cached(target: .listing(listingId), type: type) }
    func options(listingId: String, type: String) async throws -> [MessageOption] {
        try await options(target: .listing(listingId), type: type)
    }
    func prefetch(listingId: String, type: String) { prefetch(target: .listing(listingId), type: type) }
    func forget(listingId: String) { forget(target: .listing(listingId)) }
}
