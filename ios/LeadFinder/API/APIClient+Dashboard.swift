import Foundation

// The new Home's Markets card (src/app/api/app/v1/dashboard). Read-only.

extension APIClient {
    func dashboard() async throws -> DashboardResponse {
        try await read("api/app/v1/dashboard")
    }
}
