import SwiftUI
import CoreGraphics

/// Dot-matrix readouts, like the wall display's clock and ticker: off-white
/// lit dots on black glass, with the unlit dots faintly visible. Monochrome,
/// no glow.
///
///     DotMatrixText("7:06")                       // a clock or countdown
///     DotMatrixText("4:12", size: 22).dotMatrixPanel()
///     DotMatrixTicker(items: ["SACRAMENTO · SENDING", "3 REPLIES TODAY"])
///
/// How it works: ordinary heavy monospaced text, masked by a grid of dots.
/// The same grid, dimmer, sits behind it as the unlit dots. The pitch (dot
/// spacing) is whole points so lit and unlit dots line up. Both the complete
/// read-out and the repeating dot tile are rasterised once and cached.
struct DotMatrixText: View {
    let text: String
    var size: CGFloat = 32
    /// Dot spacing; defaults to about a ninth of the size.
    var pitch: CGFloat?

    @Environment(\.displayScale) private var displayScale

    init(_ text: String, size: CGFloat = 32, pitch: CGFloat? = nil) {
        self.text = text
        self.size = size
        self.pitch = pitch
    }

    private var dot: CGFloat { pitch ?? max(2, (size / 9).rounded()) }

    var body: some View {
        let scale = max(displayScale, 1)
        if let rendered = DotMatrixRenderer.textImage(text: text, size: size, pitch: dot, scale: scale) {
            Image(decorative: rendered.image, scale: scale)
                .resizable()
                .frame(width: rendered.width, height: rendered.height)
                .accessibilityLabel(text)
        } else {
            Text(text)
                .font(.system(size: size, weight: .heavy, design: .monospaced))
                .foregroundStyle(DotMatrix.lit)
                .accessibilityLabel(text)
        }
    }
}

enum DotMatrix {
    static let lit = Color(red: 0.93, green: 0.92, blue: 0.88)
    static let unlit = Color.white.opacity(0.07)
    static let glass = Color(white: 0.035)
}

/// A repeating tile of round dots filling its frame; used as a mask (lit) and
/// as the unlit backdrop. One cached image tile replaces a per-frame Canvas
/// that rebuilt a Path for every dot.
struct DotGridTile: View {
    var pitch: CGFloat
    var unlit: Bool

    @Environment(\.displayScale) private var displayScale

    var body: some View {
        let scale = max(displayScale, 1)
        if let image = DotGridRenderer.image(pitch: pitch, scale: scale, unlit: unlit) {
            let pixelPitch = max(1, Int((pitch * scale).rounded()))
            Image(decorative: image, scale: CGFloat(pixelPitch) / pitch)
                .resizable(resizingMode: .tile)
        } else {
            Color.clear
        }
    }
}

extension View {
    /// Sets a dot-matrix readout into black glass with a bezel.
    func dotMatrixPanel(padding: CGFloat = 10) -> some View {
        self.padding(.horizontal, padding)
            .padding(.vertical, padding * 0.7)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(DotMatrix.glass)
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(LinearGradient(colors: [.white.opacity(0.05), .clear], startPoint: .top, endPoint: .center))
                    )
            )
            .background(RecessedWell(shape: RoundedRectangle(cornerRadius: 10, style: .continuous)).padding(-3))
    }
}

/// A slow dot-matrix crawl: the items joined with " · ", looping. It steps one
/// dot at a time (so the text stays on the dot grid) at `dotsPerSecond`.
/// Put it in a bar along the bottom or top of a screen, at most one per screen.
struct DotMatrixTicker: View {
    let items: [String]
    var size: CGFloat = 16
    var dotsPerSecond: Double = 14

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var displayScale

    private var line: String { items.joined(separator: "   ·   ").uppercased() + "   ·   " }
    private var dot: CGFloat { max(2, (size / 8).rounded()) }

    var body: some View {
        let scale = max(displayScale, 1)
        let rendered = DotMatrixRenderer.tickerLine(text: line, size: size, scale: scale)
        let textWidth = rendered.map { ($0.width / dot).rounded(.up) * dot } ?? 0
        GeometryReader { proxy in
            TimelineView(.animation(minimumInterval: 1 / dotsPerSecond, paused: reduceMotion)) { timeline in
                let lap = max(textWidth, 1)
                let steps = (timeline.date.timeIntervalSinceReferenceDate * dotsPerSecond).rounded(.down)
                let offset = reduceMotion ? 0 : -(steps * dot).truncatingRemainder(dividingBy: lap)
                HStack(spacing: 0) {
                    // Two copies so the loop is seamless.
                    copy(rendered: rendered, scale: scale)
                    copy(rendered: rendered, scale: scale)
                }
                .offset(x: offset)
                .frame(width: proxy.size.width, alignment: .leading)
            }
            .mask(DotGridTile(pitch: dot, unlit: false))
            .background(DotGridTile(pitch: dot, unlit: true))
        }
        .frame(height: (size * 1.4 / dot).rounded(.up) * dot)
        .clipped()
        .background(DotMatrix.glass)
        .accessibilityLabel(items.joined(separator: ", "))
    }

    @ViewBuilder
    private func copy(rendered: DotMatrixRenderer.RenderedLine?, scale: CGFloat) -> some View {
        if let rendered {
            Image(decorative: rendered.image, scale: scale)
                .resizable()
                .frame(width: rendered.width, height: rendered.height)
        }
    }
}

@MainActor
enum DotGridRenderer {
    struct Key: Hashable {
        var pitchKey: Int
        var pixelPitch: Int
        var scaleKey: Int
        var unlit: Bool
    }

    static let cache = SkeuoCache<Key>(maxCost: 256 * 1024, maxCount: 64)

    static func image(pitch: CGFloat, scale rawScale: CGFloat, unlit: Bool) -> CGImage? {
        let scale = max(rawScale, 1)
        let pixelPitch = max(1, Int((pitch * scale).rounded()))
        let key = Key(pitchKey: Int((pitch * 100).rounded()), pixelPitch: pixelPitch,
                      scaleKey: Int((scale * 100).rounded()), unlit: unlit)
        return cache.value(for: key) {
            guard let ctx = SkeuoCG.context(pixelWidth: pixelPitch, pixelHeight: pixelPitch, scale: scale) else { return nil }
            let tilePt = CGFloat(pixelPitch) / scale
            let radius = pitch * 0.38 * (tilePt / pitch)
            let center = tilePt / 2
            let dotRect = CGRect(x: center - radius, y: center - radius,
                                 width: radius * 2, height: radius * 2)
            let color = unlit ? SkeuoCG.gray(1, 0.07) : SkeuoCG.gray(1, 1)
            SkeuoCG.fill(ctx, path: CGPath(ellipseIn: dotRect, transform: nil), color: color)
            return ctx.makeImage()
        }
    }
}

@MainActor
enum DotMatrixRenderer {
    struct RenderedLine {
        let image: CGImage
        let width: CGFloat
        let height: CGFloat
    }

    typealias RenderedText = RenderedLine

    struct TextKey: Hashable {
        var text: String
        var sizeKey: Int
        var pitchKey: Int
        var pixelWidth: Int
        var pixelHeight: Int
        var scaleKey: Int
    }

    struct LineKey: Hashable {
        var text: String
        var sizeKey: Int
        var scaleKey: Int
        var pixelWidth: Int
        var pixelHeight: Int
    }

    static let textCache = SkeuoCache<TextKey>(maxCost: 4 * 1024 * 1024, maxCount: 48)
    private static let lineCache = SkeuoCache<LineKey>(maxCost: 2 * 1024 * 1024, maxCount: 16)

    private static let litColor = SkeuoCG.rgb(0.93, 0.92, 0.88)

    /// A complete dot-matrix read-out: unlit dot grid plus the glyphs clipped
    /// to the lit dots. Cached per string/size/scale.
    static func textImage(text: String, size: CGFloat, pitch: CGFloat, scale rawScale: CGFloat) -> RenderedText? {
        let scale = max(rawScale, 1)
        let font = SkeuoFonts.monoHeavy(size)
        let line = SkeuoTextLine(text: text, font: font, color: litColor)
        let pxW = max(1, Int((line.width * scale).rounded(.up)))
        let pxH = max(1, Int((line.height * scale).rounded(.up)))
        let key = TextKey(text: text, sizeKey: Int((size * 100).rounded()),
                          pitchKey: Int((pitch * 100).rounded()),
                          pixelWidth: pxW, pixelHeight: pxH,
                          scaleKey: Int((scale * 100).rounded()))
        guard let image = textCache.value(for: key, make: {
            guard let ctx = SkeuoCG.context(pixelWidth: pxW, pixelHeight: pxH, scale: scale) else { return nil }
            let drawW = CGFloat(pxW) / scale
            let drawH = CGFloat(pxH) / scale
            let radius = pitch * 0.38
            let dots = CGMutablePath()
            var y = pitch / 2
            while y < drawH {
                var x = pitch / 2
                while x < drawW {
                    dots.addEllipse(in: CGRect(x: x - radius, y: y - radius,
                                               width: radius * 2, height: radius * 2))
                    x += pitch
                }
                y += pitch
            }
            // Unlit dots behind.
            SkeuoCG.fill(ctx, path: dots, color: SkeuoCG.gray(1, 0.07))
            // Lit dots: draw the glyphs clipped to the dot grid.
            ctx.saveGState()
            ctx.addPath(dots)
            ctx.clip()
            line.draw(in: ctx, origin: .zero)
            ctx.restoreGState()
            return ctx.makeImage()
        }) else { return nil }
        return RenderedText(image: image, width: line.width, height: line.height)
    }

    /// The ticker's plain glyph strip (the fixed dot grid is applied as a mask
    /// by the view, so the dots stay still while the text slides under them).
    static func tickerLine(text: String, size: CGFloat, scale rawScale: CGFloat) -> RenderedLine? {
        let scale = max(rawScale, 1)
        let font = SkeuoFonts.monoHeavy(size)
        let line = SkeuoTextLine(text: text, font: font, color: litColor)
        let pxW = max(1, Int((line.width * scale).rounded(.up)))
        let pxH = max(1, Int((line.height * scale).rounded(.up)))
        let key = LineKey(text: text, sizeKey: Int((size * 100).rounded()),
                          scaleKey: Int((scale * 100).rounded()),
                          pixelWidth: pxW, pixelHeight: pxH)
        if let image = lineCache.value(for: key, make: {
            guard let ctx = SkeuoCG.context(pixelWidth: pxW, pixelHeight: pxH, scale: scale) else { return nil }
            line.draw(in: ctx, origin: .zero)
            return ctx.makeImage()
        }) {
            return RenderedLine(image: image, width: line.width, height: line.height)
        }
        return nil
    }
}
