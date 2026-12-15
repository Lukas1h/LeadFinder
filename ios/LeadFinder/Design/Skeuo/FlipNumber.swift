import SwiftUI
import CoreGraphics
import CoreText

/// Split-flap number tiles, like the wall display's big numbers.
///
///     FlipNumber("54")                 // any short string: digits, %, :
///     FlipNumber(value: 23, size: 34)
///
/// Each character sits on its own dark tile with a hinge line across the
/// middle. When a character changes, its old top half flips down and the new
/// bottom half falls into place (0.36 s); unchanged characters stay still.
/// Reduce Motion swaps without the flap. Keep it for headline numbers — at
/// most a handful per screen; ordinary numbers stay ordinary Text.
struct FlipNumber: View {
    let text: String
    var size: CGFloat = 30

    init(_ text: String, size: CGFloat = 30) {
        self.text = text
        self.size = size
    }

    init(value: Int, size: CGFloat = 30) {
        self.init(String(value), size: size)
    }

    var body: some View {
        // Index-keyed so a tile keeps its identity (and animates) when the
        // character at that position changes; right-aligned so 9 → 10 grows
        // a new tile on the left instead of shifting every tile.
        let characters = Array(text)
        let keyed = characters.enumerated().map { (key: characters.count - $0.offset, character: $0.element) }
        HStack(spacing: size * 0.08) {
            ForEach(keyed, id: \.key) { tile in
                FlipTile(character: tile.character, size: size)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text)
    }
}

/// One split-flap tile. At rest it is a single cached tile image (with the
/// shadow and hinge baked in, so there is no per-tile blur layer). Only while
/// a character is actually changing does it build the four flap halves.
struct FlipTile: View {
    let character: Character
    var size: CGFloat = 30

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var displayScale
    @State private var shown: Character
    @State private var animatingFrom: Character?
    /// The old top half: 0 = flat, -90 = flipped away (hidden).
    @State private var topAngle: Double = -90
    /// The new bottom half: 90 = still folded up (hidden), 0 = landed.
    @State private var bottomAngle: Double = 0
    @State private var animToken = 0

    private var width: CGFloat { size * 0.68 }
    private var height: CGFloat { size * 1.18 }
    private var shadowMargin: CGFloat { 6 }

    /// The original Text inside the tile exposed its first baseline about one
    /// ascent below the tile's top; callers use `.lastTextBaseline` (the stat
    /// suffix), so keep that alignment guide intact on the baked image.
    private var baselineOffset: CGFloat {
        let font = SkeuoFonts.condensedBoldDigits(size)
        let ascent = CGFloat(CTFontGetAscent(font))
        let descent = CGFloat(CTFontGetDescent(font))
        let leading = CGFloat(CTFontGetLeading(font))
        return (height - (ascent + descent + leading)) / 2 + ascent
    }

    init(character: Character, size: CGFloat = 30) {
        self.character = character
        self.size = size
        _shown = State(initialValue: character)
    }

    var body: some View {
        let baseline = baselineOffset
        Group {
            if let old = animatingFrom {
                animatedTile(old: old, current: shown)
            } else {
                restTile(shown)
            }
        }
        .alignmentGuide(.firstTextBaseline) { _ in baseline }
        .alignmentGuide(.lastTextBaseline) { _ in baseline }
        .onChange(of: character) { _, newValue in
            guard newValue != shown else { return }
            let token = animToken &+ 1
            animToken = token
            guard !reduceMotion else {
                shown = newValue
                animatingFrom = nil
                return
            }
            let old = shown
            animatingFrom = old
            shown = newValue
            topAngle = 0
            bottomAngle = 90
            withAnimation(.easeIn(duration: 0.18)) {
                topAngle = -90
            } completion: {
                guard token == animToken else { return }
                withAnimation(.easeOut(duration: 0.18)) {
                    bottomAngle = 0
                } completion: {
                    guard token == animToken else { return }
                    animatingFrom = nil
                }
            }
        }
    }

    /// Idle tile: one texture, no Text layout, no SwiftUI shadow layer.
    @ViewBuilder
    private func restTile(_ c: Character) -> some View {
        if let image = FlipTileRenderer.restImage(character: c, size: size, scale: displayScale) {
            Image(decorative: image, scale: displayScale)
                .resizable()
                .frame(width: width + shadowMargin * 2, height: height + shadowMargin * 2)
                .frame(width: width, height: height)
        } else {
            Text(String(c))
                .font(Skeuo.digits(size))
                .foregroundStyle(Skeuo.ink)
                .frame(width: width, height: height)
        }
    }

    /// The four flapping halves, built only for the 0.36 s of a real change.
    private func animatedTile(old: Character, current: Character) -> some View {
        VStack(spacing: 0) {
            ZStack {
                half(current, top: true)
                half(old, top: true)
                    .rotation3DEffect(.degrees(topAngle), axis: (1, 0, 0), anchor: .bottom, perspective: 0.45)
                    .opacity(topAngle <= -89 ? 0 : 1)
            }
            ZStack {
                half(old, top: false)
                half(current, top: false)
                    .rotation3DEffect(.degrees(bottomAngle), axis: (1, 0, 0), anchor: .top, perspective: 0.45)
                    .opacity(bottomAngle >= 89 ? 0 : 1)
            }
        }
        .overlay {
            hinge
        }
        .shadow(color: .black.opacity(0.5), radius: 1.5, y: 1.5)
    }

    private var hinge: some View {
        VStack(spacing: 0) {
            Rectangle().fill(Color.black.opacity(0.85)).frame(height: max(1, size * 0.035))
            Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1)
        }
    }

    /// The top or bottom half of a tile showing `c`.
    private func half(_ c: Character, top: Bool) -> some View {
        Text(String(c))
            .font(Skeuo.digits(size))
            .foregroundStyle(Skeuo.ink)
            .frame(width: width, height: height)
            // Each half is the full tile clipped to its top or bottom, so the
            // glyph splits exactly at the hinge.
            .frame(width: width, height: height / 2, alignment: top ? .top : .bottom)
            .clipped()
            .background {
                if let image = FlipTileRenderer.halfImage(top: top, size: size, scale: displayScale) {
                    Image(decorative: image, scale: displayScale)
                        .resizable()
                        .frame(width: width, height: height / 2)
                }
            }
    }
}

@MainActor
enum FlipTileRenderer {
    struct RestKey: Hashable {
        var character: Character
        var sizeKey: Int
        var pixelWidth: Int
        var pixelHeight: Int
        var scaleKey: Int
    }

    struct HalfKey: Hashable {
        var top: Bool
        var sizeKey: Int
        var pixelWidth: Int
        var pixelHeight: Int
        var scaleKey: Int
    }

    static let restCache = SkeuoCache<RestKey>(maxCost: 3 * 1024 * 1024, maxCount: 160)
    static let halfCache = SkeuoCache<HalfKey>(maxCost: 512 * 1024, maxCount: 24)

    static func restImage(character: Character, size: CGFloat, scale rawScale: CGFloat) -> CGImage? {
        let scale = max(rawScale, 1)
        let w = size * 0.68
        let h = size * 1.18
        let margin: CGFloat = 6
        let pxW = max(1, Int(((w + margin * 2) * scale).rounded(.up)))
        let pxH = max(1, Int(((h + margin * 2) * scale).rounded(.up)))
        let key = RestKey(character: character, sizeKey: Int((size * 100).rounded()),
                          pixelWidth: pxW, pixelHeight: pxH, scaleKey: Int((scale * 100).rounded()))
        return restCache.value(for: key) {
            guard let ctx = SkeuoCG.context(pixelWidth: pxW, pixelHeight: pxH, scale: scale) else { return nil }
            ctx.translateBy(x: margin, y: margin)
            let r = size * 0.12
            let fullRect = CGRect(x: 0, y: 0, width: w, height: h)
            let topRect = CGRect(x: 0, y: 0, width: w, height: h / 2)
            let bottomRect = CGRect(x: 0, y: h / 2, width: w, height: h / 2)
            let topShape = UnevenRoundedRectangle(
                topLeadingRadius: r, bottomLeadingRadius: 0,
                bottomTrailingRadius: 0, topTrailingRadius: r, style: .continuous)
            let bottomShape = UnevenRoundedRectangle(
                topLeadingRadius: 0, bottomLeadingRadius: r,
                bottomTrailingRadius: r, topTrailingRadius: 0, style: .continuous)

            // Whole-tile shadow silhouette (the old .shadow on the VStack).
            let silhouette = RoundedRectangle(cornerRadius: r, style: .continuous).path(in: fullRect).cgPath
            SkeuoCG.shadowSilhouette(ctx, path: silhouette, color: SkeuoCG.gray(0, 0.5),
                                     blur: 1.5, offset: CGSize(width: 0, height: 1.5))

            let topPath = topShape.path(in: topRect).cgPath
            SkeuoCG.gradient(ctx, clip: topPath,
                             colors: [SkeuoCG.gray(0.24), SkeuoCG.gray(0.17)],
                             start: CGPoint(x: w / 2, y: 0),
                             end: CGPoint(x: w / 2, y: h / 2))
            SkeuoCG.stroke(ctx, path: topShape.inset(by: 0.375).path(in: topRect).cgPath,
                           color: SkeuoCG.gray(0, 0.7), lineWidth: 0.75)

            let bottomPath = bottomShape.path(in: bottomRect).cgPath
            SkeuoCG.gradient(ctx, clip: bottomPath,
                             colors: [SkeuoCG.gray(0.15), SkeuoCG.gray(0.11)],
                             start: CGPoint(x: w / 2, y: h / 2),
                             end: CGPoint(x: w / 2, y: h))
            SkeuoCG.stroke(ctx, path: bottomShape.inset(by: 0.375).path(in: bottomRect).cgPath,
                           color: SkeuoCG.gray(0, 0.7), lineWidth: 0.75)

            // Glyph — the same condensed bold monospaced-digit system face.
            let font = SkeuoFonts.condensedBoldDigits(size)
            let ink = SkeuoCG.rgb(0.925, 0.922, 0.902)
            let line = SkeuoTextLine(text: String(character), font: font, color: ink)
            line.drawCentered(in: ctx, rect: fullRect)

            // Hinge: a dark gap with a faint light edge under it.
            let gap = max(1, size * 0.035)
            let startY = h / 2 - (gap + 1) / 2
            SkeuoCG.fill(ctx, path: CGPath(rect: CGRect(x: 0, y: startY, width: w, height: gap), transform: nil),
                         color: SkeuoCG.gray(0, 0.85))
            SkeuoCG.fill(ctx, path: CGPath(rect: CGRect(x: 0, y: startY + gap, width: w, height: 1), transform: nil),
                         color: SkeuoCG.gray(1, 0.06))
            return ctx.makeImage()
        }
    }

    static func halfImage(top: Bool, size: CGFloat, scale rawScale: CGFloat) -> CGImage? {
        let scale = max(rawScale, 1)
        let w = size * 0.68
        let h = size * 1.18
        let halfH = h / 2
        let pxW = max(1, Int((w * scale).rounded(.up)))
        let pxH = max(1, Int((halfH * scale).rounded(.up)))
        let key = HalfKey(top: top, sizeKey: Int((size * 100).rounded()),
                          pixelWidth: pxW, pixelHeight: pxH, scaleKey: Int((scale * 100).rounded()))
        return halfCache.value(for: key) {
            guard let ctx = SkeuoCG.context(pixelWidth: pxW, pixelHeight: pxH, scale: scale) else { return nil }
            let r = size * 0.12
            let rect = CGRect(x: 0, y: 0, width: w, height: halfH)
            let shape = UnevenRoundedRectangle(
                topLeadingRadius: top ? r : 0,
                bottomLeadingRadius: top ? 0 : r,
                bottomTrailingRadius: top ? 0 : r,
                topTrailingRadius: top ? r : 0,
                style: .continuous)
            let path = shape.path(in: rect).cgPath
            SkeuoCG.gradient(ctx, clip: path,
                             colors: top ? [SkeuoCG.gray(0.24), SkeuoCG.gray(0.17)]
                                         : [SkeuoCG.gray(0.15), SkeuoCG.gray(0.11)],
                             start: CGPoint(x: w / 2, y: 0),
                             end: CGPoint(x: w / 2, y: halfH))
            SkeuoCG.stroke(ctx, path: shape.inset(by: 0.375).path(in: rect).cgPath,
                           color: SkeuoCG.gray(0, 0.7), lineWidth: 0.75)
            return ctx.makeImage()
        }
    }
}

/// A headline number with its label: an engraved caption over flip tiles,
/// with an optional small suffix ("of 40", "%"). The building block of a stat
/// strip — put two to four in an HStack inside `.skeuoWell()`.
///
///     HStack(spacing: 18) {
///         SkeuoStat("Sent today", value: "23", suffix: "of 40")
///         SkeuoStat("Replies", value: "3")
///         SkeuoStat("7-day rate", value: "13", suffix: "%")
///     }
///     .skeuoWell()
struct SkeuoStat: View {
    let label: String
    let value: String
    var suffix: String?
    var size: CGFloat = 26

    init(_ label: String, value: String, suffix: String? = nil, size: CGFloat = 26) {
        self.label = label
        self.value = value
        self.suffix = suffix
        self.size = size
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).skeuoLabel()
            HStack(alignment: .lastTextBaseline, spacing: 4) {
                FlipNumber(value, size: size)
                if let suffix {
                    Text(suffix)
                        .font(.system(size: size * 0.5, weight: .medium))
                        .foregroundStyle(Skeuo.inkSecondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}
