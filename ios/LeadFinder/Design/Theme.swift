import SwiftUI

/// The app's colour tokens. Since 2026-12-14 these point at the monochrome,
/// iOS 6-style palette in Design/Skeuo (see Design/STYLE-GUIDE.md): graphite
/// surfaces, off-white ink, and colour only for status. Screens keep using
/// `Theme.*`; the look changes here.
///
/// The named hues (emerald, violet, …) are still the Tailwind 400 steps the
/// web uses, because lead badges and relationship statuses must agree with the
/// web — but in this look they only ever colour a small StatusLight, never
/// text or fills.
enum Theme {
    static let background = Skeuo.linen
    static let card = Skeuo.panel
    static let cardRaised = Color(white: 0.22)
    static let border = Color.black.opacity(0.6)
    static let hairline = Color.white.opacity(0.06)

    static let primaryText = Skeuo.ink
    static let secondaryText = Skeuo.inkSecondary
    static let tertiaryText = Skeuo.inkTertiary

    // Tailwind 400 steps, the dark-mode badge text colour on the web.
    static let emerald = Color(red: 0x34 / 255, green: 0xd3 / 255, blue: 0x99 / 255)
    static let violet = Color(red: 0xa7 / 255, green: 0x8b / 255, blue: 0xfa / 255)
    static let orange = Color(red: 0xfb / 255, green: 0x92 / 255, blue: 0x3c / 255)
    static let amber = Color(red: 0xfb / 255, green: 0xbf / 255, blue: 0x24 / 255)
    static let red = Color(red: 0xf8 / 255, green: 0x71 / 255, blue: 0x71 / 255)
    static let rose = Color(red: 0xfb / 255, green: 0x71 / 255, blue: 0x85 / 255)
    static let slate = Color(red: 0x94 / 255, green: 0xa3 / 255, blue: 0xb8 / 255)
    static let sky = Color(red: 0x38 / 255, green: 0xbd / 255, blue: 0xf8 / 255)

    /// Links, selection, toggles' tint: pale ink, not a hue. Never use it as a
    /// fill behind white text (`.borderedProminent` + this tint is unreadable —
    /// use `.buttonStyle(.skeuo(prominent: true))`).
    static let accent = Color(white: 0.80)
    static let positive = Skeuo.ledGreen
    static let warning = Skeuo.ledAmber
    static let danger = Skeuo.ledRed
}

/// Badge tint by kind, matching the badges on the web Leads page
/// (`src/app/badges.tsx`). The server sends the wording; only the colour is
/// ours, and it has to agree with the web or the two apps stop matching.
extension LeadBadge {
    var tint: Color {
        switch kind {
        case "new": Theme.emerald
        case "comingSoon": Theme.violet
        case "priceCut": Theme.orange
        case "fewPhotos": Theme.red
        case "builder": Theme.tertiaryText
        case "declined": Theme.amber
        case "ignored": Theme.amber
        // Photo score is tiered, so its colour needs the score. Without one,
        // muted is the safe middle of the ramp rather than a wrong bright end.
        case "photoScore": Theme.tertiaryText
        default: Theme.secondaryText
        }
    }

    /// Photo score is the one badge whose colour depends on more than its kind,
    /// so callers that have the listing's score should use this.
    func badgeTint(photoScore: Int?) -> Color {
        kind == "photoScore" ? Theme.photoScoreTint(photoScore) : tint
    }
}

extension Theme {
    /// Mirrors `photoScoreTier` in `src/lib/leadBadges.ts`: poor is red,
    /// amateur amber, good and pro recede into muted. The score, not the
    /// wording, picks the colour so a reworded label can't pick the wrong one.
    static func photoScoreTint(_ score: Int?) -> Color {
        guard let score else { return tertiaryText }
        if score <= 3 { return red }
        if score <= 5 { return amber }
        return tertiaryText
    }
}

extension String {
    /// The API sends "" for empty text in several places; treating it as nil
    /// keeps "Unknown agent" from rendering as an empty row.
    var nilIfBlank: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// "interested" -> "Interested", for relationship statuses.
    var relationshipLabel: String {
        split(separator: "_").map { $0.capitalized }.joined(separator: " ")
    }

    /// The web's warmth ramp: rose warm, amber interested, violet worked once,
    /// emerald regular, with slate cold as the neutral baseline and red for the
    /// one genuinely negative state. See RELATIONSHIP_BADGE_STYLES in badges.tsx.
    var relationshipTint: Color {
        switch self {
        case "warm": Theme.rose
        case "interested": Theme.amber
        case "worked_once": Theme.violet
        case "regular": Theme.emerald
        case "declined": Theme.red
        case "ignored": Theme.red
        default: Theme.slate
        }
    }
}