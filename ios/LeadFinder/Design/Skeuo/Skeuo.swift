import SwiftUI

/// The iOS 6-style monochrome look, shared with the phone hub's wall display
/// (bridge/hub/web/): dark linen behind everything, panels that are either
/// recessed into it or raised off it, engraved labels, off-white type, and
/// colour only as a small status light. Read Design/STYLE-GUIDE.md before
/// using any of this; it says which piece goes where.
///
/// Everything here is cheap to draw: textures are rendered once into a tiled
/// image, surfaces are gradients plus a hairline highlight and a shadow — no
/// blurs or materials, which also keeps the look from going glassy-modern.
enum Skeuo {
    // MARK: palette — graphite ramp, darkest first

    /// Behind the linen texture (and what shows if it hasn't drawn yet).
    static let linen = Color(white: 0.105)
    /// Recessed wells (stat strips, text fields, the inside of a bezel).
    static let well = Color(white: 0.075)
    /// A panel's body, the colour of a card or a grouped list row.
    static let panel = Color(white: 0.165)
    /// The top of a raised gradient (buttons, the nav bar, a selected segment).
    static let raisedTop = Color(white: 0.30)
    /// The bottom of a raised gradient.
    static let raisedBottom = Color(white: 0.18)

    /// Primary type: warm off-white, never pure white.
    static let ink = Color(red: 0.925, green: 0.922, blue: 0.902)
    static let inkSecondary = Color(white: 0.64)
    static let inkTertiary = Color(white: 0.44)
    /// Engraved labels are this dim, sitting on a 1 pt light shadow below.
    static let engraved = Color(white: 0.52)

    /// The 1 pt light edge along the top of anything raised.
    static let highlight = Color.white.opacity(0.10)
    /// Dividers between grouped rows: a dark line with a light one under it.
    static let groove = Color.black.opacity(0.55)

    // MARK: status lights — the only colour in the look

    static let ledGreen = Color(red: 0.36, green: 0.86, blue: 0.45)
    static let ledAmber = Color(red: 0.98, green: 0.74, blue: 0.26)
    static let ledRed = Color(red: 0.96, green: 0.33, blue: 0.30)
    static let ledOff = Color(white: 0.28)

    // MARK: type

    /// Big numbers (flip tiles, totals): condensed bold, like the wall display.
    static func digits(_ size: CGFloat) -> Font {
        .system(size: size, weight: .bold, design: .default).width(.condensed).monospacedDigit()
    }

    /// Engraved section/stat labels: small, tracked caps.
    static let labelFont = Font.system(size: 11, weight: .semibold).width(.condensed)
}

// MARK: - linen texture

extension Skeuo {
    /// A 128 pt tile of dark linen: a fine crosshatch plus deterministic
    /// grain, drawn once per process with Core Graphics and tiled. Seeded, so
    /// it never shimmers between launches or screenshots. (Not ImageRenderer:
    /// rendering a SwiftUI view from inside a body deadlocks the first frame.)
    static let linenTile: Image = {
        let px = 256 // 128 pt at 2x
        guard let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return Image(systemName: "square") }
        func fill(_ rect: CGRect, white: CGFloat, alpha: CGFloat) {
            ctx.setFillColor(CGColor(red: white, green: white, blue: white, alpha: alpha))
            ctx.fill(rect)
        }
        fill(CGRect(x: 0, y: 0, width: px, height: px), white: 0.105, alpha: 1)
        var rng = SeededRandom(seed: 0x6C696E656E)
        // Weave: faint light horizontal threads, darker vertical ones.
        for i in stride(from: 0, to: px, by: 4) {
            fill(CGRect(x: 0, y: i, width: px, height: 2), white: 1, alpha: 0.025 + rng.next() * 0.03)
            fill(CGRect(x: i, y: 0, width: 2, height: px), white: 0, alpha: 0.05 + rng.next() * 0.06)
        }
        // Grain: scattered specks, light and dark.
        for _ in 0..<2800 {
            let x = rng.next() * Double(px), y = rng.next() * Double(px)
            let light = rng.next() > 0.5
            fill(CGRect(x: x, y: y, width: 2, height: 2), white: light ? 1 : 0,
                 alpha: light ? 0.035 + rng.next() * 0.04 : 0.08 + rng.next() * 0.08)
        }
        guard let cgImage = ctx.makeImage() else { return Image(systemName: "square") }
        return Image(decorative: cgImage, scale: 2)
    }()
}

/// xorshift64 — enough randomness for a texture, and the same every launch.
struct SeededRandom {
    private var state: UInt64

    init(seed: UInt64) { state = seed == 0 ? 0x9E3779B97F4A7C15 : seed }

    /// 0..<1
    mutating func next() -> Double {
        state ^= state << 13
        state ^= state >> 7
        state ^= state << 17
        return Double(state % 1_000_000) / 1_000_000
    }
}

// MARK: - surfaces

/// The linen backdrop every screen sits on.
struct LinenBackground: View {
    var body: some View {
        Rectangle()
            .fill(.image(Skeuo.linenTile, scale: 1))
            .overlay(
                // A soft vignette: lighter in the middle, darker at the edges,
                // the way iOS 6's linen was lit.
                RadialGradient(colors: [.clear, .black.opacity(0.35)], center: .center, startRadius: 120, endRadius: 700)
            )
            .ignoresSafeArea()
    }
}

/// A panel raised off the linen: the card. Subtle top-lit gradient, a 1 pt
/// highlight on the top edge, a dark outer edge and a soft drop shadow.
struct RaisedPanel<S: InsettableShape>: View {
    var shape: S

    var body: some View {
        shape
            .fill(LinearGradient(colors: [Color(white: 0.19), Skeuo.panel, Color(white: 0.15)],
                                 startPoint: .top, endPoint: .bottom))
            .overlay(shape.strokeBorder(Color.black.opacity(0.6), lineWidth: 1))
            .overlay(
                shape.inset(by: 1)
                    .strokeBorder(LinearGradient(colors: [Skeuo.highlight, .clear, .clear],
                                                 startPoint: .top, endPoint: .bottom), lineWidth: 1)
            )
            .shadow(color: .black.opacity(0.45), radius: 3, y: 2)
    }
}

/// A well pressed into the surface: stat strips, text fields, a phone bezel.
/// Darker than its surroundings, an inner shadow along the top, and a light
/// lip along the bottom edge where the surface catches the light.
struct RecessedWell<S: InsettableShape>: View {
    var shape: S

    var body: some View {
        shape
            .fill(Skeuo.well)
            .overlay(
                shape.inset(by: 0.5)
                    .strokeBorder(LinearGradient(colors: [.black.opacity(0.9), .black.opacity(0.3)],
                                                 startPoint: .top, endPoint: .bottom), lineWidth: 1)
            )
            .overlay(
                // Inner shadow: a dark gradient fading down from the top edge.
                shape.fill(LinearGradient(colors: [.black.opacity(0.45), .clear],
                                          startPoint: .top, endPoint: .init(x: 0.5, y: 0.18)))
            )
            .background(
                // The light lip under the bottom edge.
                shape.stroke(Color.white.opacity(0.07), lineWidth: 1).offset(y: 1)
            )
    }
}

/// The raised, top-lit gradient used for buttons, nav and tab bars, and a
/// selected segment — the "glossy plastic" of iOS 6, kept matte enough for a
/// monochrome palette.
struct RaisedGloss<S: InsettableShape>: View {
    var shape: S
    var pressed = false

    var body: some View {
        shape
            .fill(LinearGradient(
                colors: pressed
                    ? [Color(white: 0.14), Color(white: 0.20)]
                    : [Skeuo.raisedTop, Color(white: 0.23), Skeuo.raisedBottom],
                startPoint: .top, endPoint: .bottom))
            .overlay(
                // The gloss: a brighter upper half, the classic iOS 6 sheen.
                shape.fill(LinearGradient(colors: [.white.opacity(pressed ? 0.02 : 0.09), .clear],
                                          startPoint: .top, endPoint: .center))
            )
            .overlay(shape.strokeBorder(Color.black.opacity(0.75), lineWidth: 1))
            .overlay(
                shape.inset(by: 1).strokeBorder(
                    LinearGradient(colors: [.white.opacity(pressed ? 0.03 : 0.16), .clear],
                                   startPoint: .top, endPoint: .bottom), lineWidth: 1)
            )
            .shadow(color: .black.opacity(pressed ? 0 : 0.4), radius: 1.5, y: 1)
    }
}

// MARK: - modifiers

extension View {
    /// The screen backdrop: linen, edge to edge. Replaces `.background(Theme.background)`.
    func skeuoBackground() -> some View {
        background(LinenBackground())
    }

    /// A raised panel around the content. `card()` uses this, so most of the
    /// app picks it up without changes.
    func skeuoPanel(padding: CGFloat = 12, cornerRadius: CGFloat = 10) -> some View {
        self.padding(padding)
            .background(RaisedPanel(shape: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)))
    }

    /// A recessed well around the content (stat strips, read-only values).
    func skeuoWell(padding: CGFloat = 10, cornerRadius: CGFloat = 8) -> some View {
        self.padding(padding)
            .background(RecessedWell(shape: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)))
    }

    /// Engraved text: dim ink with a 1 pt light shadow below, so it reads as
    /// cut into the surface. Use for labels, never for content.
    func engraved() -> some View {
        foregroundStyle(Skeuo.engraved)
            .shadow(color: .white.opacity(0.08), radius: 0, y: 1)
    }

    /// Embossed text: ink with a dark shadow above-left, for titles on a raised
    /// surface (nav titles, button labels).
    func embossed() -> some View {
        foregroundStyle(Skeuo.ink)
            .shadow(color: .black.opacity(0.7), radius: 0, y: -1)
    }

    /// A grouped-list row on a raised plate. Replaces `.listRowBackground(Theme.card)`.
    func skeuoRow() -> some View {
        listRowBackground(
            Rectangle()
                .fill(LinearGradient(colors: [Color(white: 0.185), Color(white: 0.16)], startPoint: .top, endPoint: .bottom))
                .overlay(alignment: .top) { Rectangle().fill(Skeuo.highlight).frame(height: 1) }
        )
        .listRowSeparatorTint(Skeuo.groove)
    }

    /// A List or Form on linen with plate-style rows. Put on the List itself.
    func skeuoList() -> some View {
        scrollContentBackground(.hidden)
            .background(LinenBackground())
    }
}
