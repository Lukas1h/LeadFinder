import Foundation

/// What a lead's text is about: a listing (most leads), or an agent with no
/// listing behind them (the "Newly licensed" cards, and any later agent-only
/// lead source). The contact sheet, its template cache and the send recording
/// all take one, so an agent-only lead gets the exact same texting flow.
enum LeadTarget: Hashable, Sendable {
    case listing(String)
    case agent(String)

    var cacheKey: String {
        switch self {
        case .listing(let id): "listing:\(id)"
        case .agent(let id): "agent:\(id)"
        }
    }

    var listingId: String? {
        if case .listing(let id) = self { return id }
        return nil
    }
}
