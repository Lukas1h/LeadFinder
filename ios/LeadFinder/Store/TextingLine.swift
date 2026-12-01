import Foundation

/// Which phone line this device texts from, and so which markets it's for.
///
/// Lukas texts from two iPhones (2026-12-01): an iPhone 12 for Sacramento only,
/// and an iPhone 16e with a dual eSIM (541 and 971) for every other market.
/// Each phone stores its own setting here, on the device (never synced):
///
/// - `numbers`: the line's number(s) as typed ("541-555-0100, 971-555-0100"),
///   only shown back in the setting and in the wrong-market warning.
/// - `markets`: the market keys this phone texts ("sacramento", or "local",
///   "regional", "portland", "central_coast"). Empty = no restriction: every
///   market shows and nothing warns, which is also a fresh install.
///
/// With markets set, the Leads tab only shows those markets' tabs, and opening
/// a text to an agent the server places in another market asks first
/// (`MessageComposer.present`). Plain strings in UserDefaults so a view can
/// bind them with `@AppStorage(TextingLine.numbersKey)` / `marketsKey`.
enum TextingLine {
    static let numbersKey = "textingLine.numbers"
    /// Comma-separated market keys.
    static let marketsKey = "textingLine.markets"

    static var numbers: String {
        get { UserDefaults.standard.string(forKey: numbersKey) ?? "" }
        set { UserDefaults.standard.set(newValue, forKey: numbersKey) }
    }

    static var markets: Set<String> {
        get { parse(UserDefaults.standard.string(forKey: marketsKey) ?? "") }
        set { UserDefaults.standard.set(encode(newValue), forKey: marketsKey) }
    }

    /// True once at least one market is picked.
    static var isRestricted: Bool { !markets.isEmpty }

    /// Whether this phone texts agents in `market` (always, when unrestricted).
    static func allows(_ market: String) -> Bool {
        let picked = markets
        return picked.isEmpty || picked.contains(market)
    }

    /// The stored string's keys (for views reading the raw `@AppStorage` value).
    static func parse(_ raw: String) -> Set<String> {
        Set(raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
    }

    static func encode(_ keys: Set<String>) -> String {
        keys.sorted().joined(separator: ",")
    }
}
