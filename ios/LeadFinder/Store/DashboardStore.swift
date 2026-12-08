import Foundation
import Observation

/// The new Home's market rows (GET dashboard). Not disk-cached: it's small,
/// live (today's counts, the next send) and polled while Home is on screen.
@MainActor
@Observable
final class DashboardStore {
    private(set) var value: DashboardResponse?
    private(set) var error: String?
    private(set) var fetchedAt: Date?

    private let client: APIClient
    private var pollTask: Task<Void, Never>?

    init(client: APIClient = .shared) {
        self.client = client
    }

    func refresh() async {
        do {
            value = try await client.dashboard()
            fetchedAt = Date()
            error = nil
        } catch is CancellationError {
        } catch let urlError as URLError where urlError.code == .cancelled {
        } catch let apiError as APIError {
            error = apiError.errorDescription
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Refetches every `interval` seconds until `stopPolling()`, so the counts
    /// and the next-send time stay current while Home is visible.
    func startPolling(every interval: Double = 45) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(interval))
                if Task.isCancelled { return }
                await self?.refresh()
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }
}
