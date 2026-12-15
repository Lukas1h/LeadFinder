import SwiftUI
import CoreGraphics
import CoreText
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// The iOS 6-style monochrome look, shared with the phone hub's wall display
/// (bridge/hub/web/): dark linen behind everything, panels that are either
/// recessed into it or raised off it, engraved labels, off-white type, and
/// colour only as a small status light. Read Design/STYLE-GUIDE.md before
/// using any of this; it says which piece goes where.
///
/// Performance note (2026-12-14): every surface, texture and read-out is
/// rasterised once with Core Graphics into a cached CGImage and then drawn as
/// a single texture layer. The SwiftUI bodies below are just one Image each —
/// no live gradient stacks, overlay trees or per-instance blur shadows.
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
    @MainActor static let linenCGImage: CGImage? = {

        let px = 256 // 128 pt at 2x
        guard let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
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
        return ctx.makeImage()
    }()

    @MainActor static let linenTile: Image = {
        if let cgImage = linenCGImage {
            return Image(decorative: cgImage, scale: 2)
        }
        return Image(systemName: "square")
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

// MARK: - cache + drawing helpers

/// A tiny main-actor LRU-ish cache of rasterised CGImages, with a byte and
/// entry cap so scrolling through long lists can't grow memory without bound.
@MainActor
final class SkeuoCache<Key: Hashable> {
    private var values: [Key: CGImage] = [:]
    private var costs: [Key: Int] = [:]
    private var order: [Key] = []
    private var totalCost = 0
    private let maxCost: Int
    private let maxCount: Int

    init(maxCost: Int, maxCount: Int) {
        self.maxCost = maxCost
        self.maxCount = maxCount
    }

    func value(for key: Key, make: () -> CGImage?) -> CGImage? {
        if let hit = values[key] {
            if let index = order.firstIndex(of: key) {
                order.remove(at: index)
            }
            order.append(key)
            return hit
        }
        guard let image = make() else { return nil }
        let cost = image.width * image.height * 4
        values[key] = image
        costs[key] = cost
        order.append(key)
        totalCost += cost
        while order.count > 1, totalCost > maxCost || order.count > maxCount {
            let oldest = order.removeFirst()
            if let old = values.removeValue(forKey: oldest) {
                totalCost -= costs.removeValue(forKey: oldest) ?? old.width * old.height * 4
            }
        }
        return image
    }
}

/// Core Graphics plumbing shared by all the cached primitives.
enum SkeuoCG {
    static let colorSpace: CGColorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    static func gray(_ white: CGFloat, _ alpha: CGFloat = 1) -> CGColor {
        CGColor(colorSpace: colorSpace, components: [white, white, white, alpha])!
    }

    static func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ alpha: CGFloat = 1) -> CGColor {
        CGColor(colorSpace: colorSpace, components: [r, g, b, alpha])!
    }

    /// A bitmap context in SwiftUI's point space: origin top-left, y down.
    static func context(pixelWidth: Int, pixelHeight: Int, scale: CGFloat) -> CGContext? {
        guard pixelWidth > 0, pixelHeight > 0,
              let ctx = CGContext(data: nil, width: pixelWidth, height: pixelHeight,
                                  bitsPerComponent: 8, bytesPerRow: 0,
                                  space: colorSpace,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        ctx.interpolationQuality = .high
        ctx.translateBy(x: 0, y: CGFloat(pixelHeight))
        ctx.scaleBy(x: scale, y: -scale)
        return ctx
    }

    static func fill(_ ctx: CGContext, path: CGPath, color: CGColor) {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(color)
        ctx.fillPath()
        ctx.restoreGState()
    }

    static func stroke(_ ctx: CGContext, path: CGPath, color: CGColor, lineWidth: CGFloat) {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setStrokeColor(color)
        ctx.setLineWidth(lineWidth)
        ctx.setLineJoin(.round)
        ctx.strokePath()
        ctx.restoreGState()
    }

    /// Fill a clip path with a linear gradient. `start` / `end` are in the
    /// same top-left point coordinates as the paths (y down).
    static func gradient(_ ctx: CGContext, clip: CGPath, colors: [CGColor],
                         locations: [CGFloat]? = nil, start: CGPoint, end: CGPoint) {
        ctx.saveGState()
        ctx.addPath(clip)
        ctx.clip()
        if let gradient = CGGradient(colorsSpace: colorSpace, colors: colors as CFArray, locations: locations) {
            ctx.drawLinearGradient(gradient, start: start, end: end,
                                   options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }
        ctx.restoreGState()
    }

    /// Stroke a centreline path with a linear gradient (SwiftUI's
    /// `strokeBorder` equivalent, as paths are already inset to the centreline).
    static func gradientStroke(_ ctx: CGContext, path: CGPath, lineWidth: CGFloat,
                               colors: [CGColor], locations: [CGFloat]? = nil,
                               start: CGPoint, end: CGPoint) {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setLineWidth(lineWidth)
        ctx.setLineJoin(.round)
        ctx.replacePathWithStrokedPath()
        ctx.clip()
        if let gradient = CGGradient(colorsSpace: colorSpace, colors: colors as CFArray, locations: locations) {
            ctx.drawLinearGradient(gradient, start: start, end: end,
                                   options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }
        ctx.restoreGState()
    }

    /// Draw a soft drop shadow for a silhouette by filling it opaque under a
    /// CG shadow; the real surface then paints over the fill.
    static func shadowSilhouette(_ ctx: CGContext, path: CGPath,
                                 color: CGColor, blur: CGFloat, offset: CGSize) {
        ctx.saveGState()
        ctx.setShadow(offset: offset, blur: blur, color: color)
        ctx.addPath(path)
        ctx.setFillColor(gray(0, 1))
        ctx.fillPath()
        ctx.restoreGState()
    }
}

/// Resolved RGBA components (for hashing/caching SwiftUI Colors).
struct SkeuoRGBA: Hashable {
    var r: CGFloat
    var g: CGFloat
    var b: CGFloat
    var a: CGFloat

    init(r: CGFloat, g: CGFloat, b: CGFloat, a: CGFloat) {
        self.r = r; self.g = g; self.b = b; self.a = a
    }

    init(_ color: Color) {
        #if canImport(UIKit)
        let ui = UIColor(color)
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        if ui.getRed(&r, green: &g, blue: &b, alpha: &a) {
            self.init(r: r, g: g, b: b, a: a)
        } else {
            var w: CGFloat = 0
            if ui.getWhite(&w, alpha: &a) {
                self.init(r: w, g: w, b: w, a: a)
            } else {
                self.init(r: 0, g: 0, b: 0, a: 1)
            }
        }
        #elseif canImport(AppKit)
        if let ns = NSColor(color).usingColorSpace(.sRGB) {
            self.init(r: ns.redComponent, g: ns.greenComponent, b: ns.blueComponent, a: ns.alphaComponent)
        } else {
            self.init(r: 0, g: 0, b: 0, a: 1)
        }
        #else
        self.init(r: 0, g: 0, b: 0, a: 1)
        #endif
    }

    func cg(_ alphaMultiplier: CGFloat = 1, alphaOverride: CGFloat? = nil) -> CGColor {
        CGColor(colorSpace: SkeuoCG.colorSpace,
                components: [r, g, b, (alphaOverride ?? a) * alphaMultiplier])!
    }

    static let white = SkeuoRGBA(r: 1, g: 1, b: 1, a: 1)
    static let black = SkeuoRGBA(r: 0, g: 0, b: 0, a: 1)
}

/// Core Text fonts matching `Skeuo.digits` and the dot-matrix read-out.
enum SkeuoFonts {
    static func monoHeavy(_ size: CGFloat) -> CTFont {
        #if canImport(UIKit)
        let font = UIFont.monospacedSystemFont(ofSize: size, weight: .heavy)
        return font as CTFont
        #elseif canImport(AppKit)
        let font = NSFont.monospacedSystemFont(ofSize: size, weight: .heavy)
        return font as CTFont
        #else
        return CTFontCreateUIFontForLanguage(.system, size, nil)!
        #endif
    }

    /// System bold, condensed width, monospaced digits — `Skeuo.digits`.
    static func condensedBoldDigits(_ size: CGFloat) -> CTFont {
        #if canImport(UIKit)
        let base = UIFont.monospacedDigitSystemFont(ofSize: size, weight: .bold)
        let descriptor = base.fontDescriptor.addingAttributes([
            .traits: [UIFontDescriptor.TraitKey.width: UIFont.Width.condensed.rawValue]
        ])
        let font = UIFont(descriptor: descriptor, size: size)
        return font as CTFont
        #elseif canImport(AppKit)
        let base = NSFont.monospacedDigitSystemFont(ofSize: size, weight: .bold)
        let descriptor = base.fontDescriptor.addingAttributes([
            .traits: [NSFontDescriptor.TraitKey.width: NSFont.Width.condensed.rawValue]
        ])
        let font = NSFont(descriptor: descriptor, size: size) ?? base
        return font as CTFont
        #else
        return CTFontCreateUIFontForLanguage(.system, size, nil)!
        #endif
    }
}

/// Makes a one-line Core Text layout and draws it in our top-left contexts.
struct SkeuoTextLine {
    let line: CTLine
    let width: CGFloat
    let ascent: CGFloat
    let descent: CGFloat
    let leading: CGFloat

    var height: CGFloat { ascent + descent + leading }

    init(text: String, font: CTFont, color: CGColor) {
        let attributes: [NSAttributedString.Key: Any] = [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
        ]
        let attributed = NSAttributedString(string: text, attributes: attributes)
        let line = CTLineCreateWithAttributedString(attributed as CFAttributedString)
        var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
        let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
        self.line = line
        self.width = width
        self.ascent = CGFloat(ascent)
        self.descent = CGFloat(descent)
        self.leading = CGFloat(leading)
    }

    /// Draw the line centred in `rect`, in a y-down context.
    func drawCentered(in ctx: CGContext, rect: CGRect, yOffset: CGFloat = 0) {
        let baseline = rect.midY - height / 2 + ascent + yOffset
        ctx.saveGState()
        ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        ctx.textPosition = CGPoint(x: rect.midX - width / 2, y: baseline)
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }

    /// Draw the line with its top-left at `origin` (x, top y) in a y-down context.
    func draw(in ctx: CGContext, origin: CGPoint) {
        ctx.saveGState()
        ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        ctx.textPosition = CGPoint(x: origin.x, y: origin.y + ascent)
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }
}

// MARK: - baked surfaces

enum SkeuoSurfaceStyle: Hashable {
    case raisedPanel
    case recessedWell
    case raisedGloss(pressed: Bool)
    case prominent(pressed: Bool)
    case row

    var margin: CGFloat {
        switch self {
        case .raisedPanel: 10
        case .recessedWell: 2
        case .raisedGloss(let pressed): pressed ? 0 : 6
        case .prominent(let pressed): pressed ? 0 : 6
        case .row: 0
        }
    }
}

struct SkeuoSurfaceKey: Hashable {
    var style: SkeuoSurfaceStyle
    var pathHash: Int
    var pixelWidth: Int
    var pixelHeight: Int
    var scaleKey: Int
}

/// One SwiftUI view for every skeuomorphic background surface: a cached
/// raster image, drawn as a single texture. Keeps the caller's shape and size
/// exactly as before; only the drawing path changed.
struct SkeuoSurface<S: InsettableShape>: View {
    let shape: S
    let style: SkeuoSurfaceStyle

    @Environment(\.displayScale) private var displayScale

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            if size.width > 1, size.height > 1,
               let image = SkeuoSurfaceRenderer.image(shape: shape, style: style, size: size, scale: displayScale) {
                let margin = style.margin
                Image(decorative: image, scale: displayScale)
                    .resizable()
                    .frame(width: size.width + margin * 2, height: size.height + margin * 2)
                    .position(x: size.width / 2, y: size.height / 2)
            }
        }
        .allowsHitTesting(false)
    }
}

@MainActor
enum SkeuoSurfaceRenderer {
    static let cache = SkeuoCache<SkeuoSurfaceKey>(maxCost: 28 * 1024 * 1024, maxCount: 384)

    static func image<S: InsettableShape>(shape: S, style: SkeuoSurfaceStyle,
                                          size: CGSize, scale rawScale: CGFloat) -> CGImage? {
        let scale = max(rawScale, 1)
        let margin = style.margin
        let rect = CGRect(origin: .zero, size: size)
        let path = shape.path(in: rect).cgPath
        // Hash the actual resolved path so different corner radii / shapes
        // sharing a size never share a bitmap.
        var hasher = Hasher()
        path.applyWithBlock { element in
            let e = element.pointee
            hasher.combine(e.type.rawValue)
            let count: Int
            switch e.type {
            case .moveToPoint, .addLineToPoint: count = 1
            case .addQuadCurveToPoint: count = 2
            case .addCurveToPoint: count = 3
            case .closeSubpath: count = 0
            @unknown default: count = 0
            }
            for i in 0..<count {
                let p = e.points[i]
                hasher.combine(p.x)
                hasher.combine(p.y)
            }
        }
        let pxW = max(1, Int(( (size.width + margin * 2) * scale ).rounded(.up)))
        let pxH = max(1, Int(( (size.height + margin * 2) * scale ).rounded(.up)))
        let key = SkeuoSurfaceKey(style: style, pathHash: hasher.finalize(),
                                 pixelWidth: pxW, pixelHeight: pxH,
                                 scaleKey: Int((scale * 100).rounded()))
        return cache.value(for: key) {
            guard let ctx = SkeuoCG.context(pixelWidth: pxW, pixelHeight: pxH, scale: scale) else { return nil }
            ctx.translateBy(x: margin, y: margin)
            draw(style: style, shape: shape, in: ctx, rect: rect, scale: scale)
            return ctx.makeImage()
        }
    }

    private static func draw<S: InsettableShape>(style: SkeuoSurfaceStyle, shape: S,
                                                 in ctx: CGContext, rect: CGRect, scale: CGFloat) {
        let w = rect.width, h = rect.height
        let outer = shape.path(in: rect).cgPath
        func insetPath(_ amount: CGFloat) -> CGPath {
            shape.inset(by: amount).path(in: rect).cgPath
        }
        let top = CGPoint(x: w / 2, y: 0)
        let bottom = CGPoint(x: w / 2, y: h)

        switch style {
        case .raisedPanel:
            SkeuoCG.shadowSilhouette(ctx, path: outer, color: SkeuoCG.gray(0, 0.45),
                                     blur: 3, offset: CGSize(width: 0, height: 2))
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: [SkeuoCG.gray(0.19), SkeuoCG.gray(0.165), SkeuoCG.gray(0.15)],
                             start: top, end: bottom)
            SkeuoCG.stroke(ctx, path: insetPath(0.5), color: SkeuoCG.gray(0, 0.6), lineWidth: 1)
            SkeuoCG.gradientStroke(ctx, path: insetPath(1.5), lineWidth: 1,
                                   colors: [SkeuoCG.gray(1, 0.10), SkeuoCG.gray(1, 0), SkeuoCG.gray(1, 0)],
                                   start: top, end: bottom)

        case .recessedWell:
            // Light lip behind the bottom edge.
            ctx.saveGState()
            ctx.translateBy(x: 0, y: 1)
            SkeuoCG.stroke(ctx, path: outer, color: SkeuoCG.gray(1, 0.07), lineWidth: 1)
            ctx.restoreGState()
            SkeuoCG.fill(ctx, path: outer, color: SkeuoCG.gray(0.075))
            SkeuoCG.gradientStroke(ctx, path: insetPath(1.0), lineWidth: 1,
                                   colors: [SkeuoCG.gray(0, 0.9), SkeuoCG.gray(0, 0.3)],
                                   start: top, end: bottom)
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: [SkeuoCG.gray(0, 0.45), SkeuoCG.gray(0, 0)],
                             start: top, end: CGPoint(x: w / 2, y: h * 0.18))

        case .raisedGloss(let pressed):
            if !pressed {
                SkeuoCG.shadowSilhouette(ctx, path: outer, color: SkeuoCG.gray(0, 0.4),
                                         blur: 1.5, offset: CGSize(width: 0, height: 1))
            }
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: pressed
                                ? [SkeuoCG.gray(0.14), SkeuoCG.gray(0.20)]
                                : [SkeuoCG.gray(0.30), SkeuoCG.gray(0.23), SkeuoCG.gray(0.18)],
                             start: top, end: bottom)
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: [SkeuoCG.gray(1, pressed ? 0.02 : 0.09), SkeuoCG.gray(1, 0)],
                             start: top, end: CGPoint(x: w / 2, y: h / 2))
            SkeuoCG.stroke(ctx, path: insetPath(0.5), color: SkeuoCG.gray(0, 0.75), lineWidth: 1)
            SkeuoCG.gradientStroke(ctx, path: insetPath(1.5), lineWidth: 1,
                                   colors: [SkeuoCG.gray(1, pressed ? 0.03 : 0.16), SkeuoCG.gray(1, 0)],
                                   start: top, end: bottom)

        case .prominent(let pressed):
            if !pressed {
                SkeuoCG.shadowSilhouette(ctx, path: outer, color: SkeuoCG.gray(0, 0.4),
                                         blur: 1.5, offset: CGSize(width: 0, height: 1))
            }
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: pressed
                                ? [SkeuoCG.gray(0.62), SkeuoCG.gray(0.70)]
                                : [SkeuoCG.gray(0.86), SkeuoCG.gray(0.72), SkeuoCG.gray(0.64)],
                             start: top, end: bottom)
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: [SkeuoCG.gray(1, pressed ? 0 : 0.25), SkeuoCG.gray(1, 0)],
                             start: top, end: CGPoint(x: w / 2, y: h / 2))
            SkeuoCG.stroke(ctx, path: insetPath(0.5), color: SkeuoCG.gray(0, 0.7), lineWidth: 1)

        case .row:
            SkeuoCG.gradient(ctx, clip: outer,
                             colors: [SkeuoCG.gray(0.185), SkeuoCG.gray(0.16)],
                             start: top, end: bottom)
            SkeuoCG.fill(ctx, path: CGPath(rect: CGRect(x: 0, y: 0, width: w, height: 1), transform: nil),
                         color: SkeuoCG.gray(1, 0.10))
        }
    }
}

// MARK: - surfaces

/// The linen backdrop every screen sits on.
struct LinenBackground: View {
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            if size.width > 1, size.height > 1,
               let image = LinenRenderer.image(size: size, scale: displayScale) {
                Image(decorative: image, scale: min(max(displayScale, 1), 2))
                    .resizable()
                    .frame(width: size.width, height: size.height)
            } else {
                Skeuo.linen
            }
        }
        .ignoresSafeArea()
    }
}

@MainActor
enum LinenRenderer {
    struct Key: Hashable {
        var pixelWidth: Int
        var pixelHeight: Int
        var scaleKey: Int
    }

    static let cache = SkeuoCache<Key>(maxCost: 20 * 1024 * 1024, maxCount: 3)

    static func image(size: CGSize, scale rawScale: CGFloat) -> CGImage? {
        // The source tile is 2x (256 px shown at 128 pt). Baking at up to 2x
        // keeps the same texel density as the old tiled image, including on a
        // 3x iPhone where the 2x tile was upscaled 1.5x anyway.
        let bakeScale = min(max(rawScale, 1), 2)
        let pxW = max(1, Int((size.width * bakeScale).rounded(.up)))
        let pxH = max(1, Int((size.height * bakeScale).rounded(.up)))
        let key = Key(pixelWidth: pxW, pixelHeight: pxH, scaleKey: Int((bakeScale * 100).rounded()))
        return cache.value(for: key) {
            guard let ctx = CGContext(data: nil, width: pxW, height: pxH,
                                      bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return nil }
            ctx.scaleBy(x: bakeScale, y: bakeScale)
            let pointW = CGFloat(pxW) / bakeScale
            let pointH = CGFloat(pxH) / bakeScale
            ctx.setFillColor(CGColor(red: 0.105, green: 0.105, blue: 0.105, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: pointW, height: pointH))

            if let tile = Skeuo.linenCGImage {
                let tilePt: CGFloat = 128 // 256 px at 2x
                var row = 0
                while CGFloat(row) * tilePt < pointH {
                    let topY = pointH - CGFloat(row) * tilePt
                    var col = 0
                    while CGFloat(col) * tilePt < pointW {
                        let rect = CGRect(x: CGFloat(col) * tilePt,
                                          y: topY - tilePt,
                                          width: tilePt, height: tilePt)
                        ctx.draw(tile, in: rect)
                        col += 1
                    }
                    row += 1
                }
            }

            if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                         colors: [CGColor(red: 0, green: 0, blue: 0, alpha: 0),
                                                  CGColor(red: 0, green: 0, blue: 0, alpha: 0.35)] as CFArray,
                                         locations: [0, 1]) {
                let center = CGPoint(x: pointW / 2, y: pointH / 2)
                ctx.drawRadialGradient(gradient, startCenter: center, startRadius: 120,
                                       endCenter: center, endRadius: 700,
                                       options: [.drawsAfterEndLocation])
            }
            return ctx.makeImage()
        }
    }
}

/// A panel raised off the linen: the card. Subtle top-lit gradient, a 1 pt
/// highlight on the top edge, a dark outer edge and a soft drop shadow.
struct RaisedPanel<S: InsettableShape>: View {
    var shape: S

    var body: some View {
        SkeuoSurface(shape: shape, style: .raisedPanel)
    }
}

/// A well pressed into the surface: stat strips, text fields, a phone bezel.
/// Darker than its surroundings, an inner shadow along the top, and a light
/// lip along the bottom edge where the surface catches the light.
struct RecessedWell<S: InsettableShape>: View {
    var shape: S

    var body: some View {
        SkeuoSurface(shape: shape, style: .recessedWell)
    }
}

/// The raised, top-lit gradient used for buttons, nav and tab bars, and a
/// selected segment — the "glossy plastic" of iOS 6, kept matte enough for a
/// monochrome palette.
struct RaisedGloss<S: InsettableShape>: View {
    var shape: S
    var pressed = false

    var body: some View {
        SkeuoSurface(shape: shape, style: .raisedGloss(pressed: pressed))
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
            SkeuoSurface(shape: Rectangle(), style: .row)
        )
        .listRowSeparatorTint(Skeuo.groove)
    }

    /// A List or Form on linen with plate-style rows. Put on the List itself.
    func skeuoList() -> some View {
        scrollContentBackground(.hidden)
            .background(LinenBackground())
    }
}
