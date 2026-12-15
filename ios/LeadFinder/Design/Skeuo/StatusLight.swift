import SwiftUI
import CoreGraphics
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// A small glossy LED — the only colour in the look. Green: fine. Amber:
/// worth a look. Red: broken. Off: idle or unknown.
///
///     StatusLight(.ok)
///     Label { Text("Sending") } icon: { StatusLight(.ok) }
///
/// Use it to carry meaning that used to be a coloured badge or coloured text:
/// the text goes back to ink and the light says the state.
struct StatusLight: View {
    enum State {
        case ok, attention, error, off

        var color: Color {
            switch self {
            case .ok: Skeuo.ledGreen
            case .attention: Skeuo.ledAmber
            case .error: Skeuo.ledRed
            case .off: Skeuo.ledOff
            }
        }
    }

    let state: State
    var size: CGFloat = 9
    private var customTint: Color?

    init(_ state: State, size: CGFloat = 9) {
        self.state = state
        self.size = size
    }

    /// An arbitrary tint (a relationship or lead-badge colour) as a light.
    init(tint: Color, size: CGFloat = 9) {
        self.state = .off
        self.size = size
        self.customTint = tint
    }

    @Environment(\.displayScale) private var displayScale

    var body: some View {
        let color = customTint ?? state.color
        let rgba = SkeuoRGBA(color)
        let hasShadow = !(state == .off && customTint == nil)
        let margin = StatusLightRenderer.margin(for: size)
        Group {
            if let image = StatusLightRenderer.image(rgba: rgba, size: size,
                                                     hasShadow: hasShadow, scale: displayScale) {
                Image(decorative: image, scale: displayScale)
                    .resizable()
                    .frame(width: size + margin * 2, height: size + margin * 2)
                    .frame(width: size, height: size)
            } else {
                Circle().fill(color).frame(width: size, height: size)
            }
        }
        .accessibilityHidden(true)
    }
}

@MainActor
enum StatusLightRenderer {
    struct Key: Hashable {
        var rgba: SkeuoRGBA
        var pixelSize: Int
        var scaleKey: Int
        var hasShadow: Bool
    }

    static let cache = SkeuoCache<Key>(maxCost: 2 * 1024 * 1024, maxCount: 192)

    static func margin(for size: CGFloat) -> CGFloat {
        ceil(size * 0.8) + 2
    }

    static func image(rgba: SkeuoRGBA, size: CGFloat,
                      hasShadow: Bool, scale rawScale: CGFloat) -> CGImage? {
        let scale = max(rawScale, 1)
        let margin = margin(for: size)
        let side = size + margin * 2
        let px = max(1, Int((side * scale).rounded(.up)))
        let key = Key(rgba: rgba, pixelSize: px,
                      scaleKey: Int((scale * 100).rounded()), hasShadow: hasShadow)
        return cache.value(for: key) {
            guard let ctx = SkeuoCG.context(pixelWidth: px, pixelHeight: px, scale: scale) else { return nil }
            ctx.translateBy(x: margin, y: margin)
            let circle = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: size, height: size), transform: nil)

            if hasShadow {
                SkeuoCG.shadowSilhouette(ctx, path: circle, color: rgba.cg(0.55),
                                         blur: size * 0.35, offset: .zero)
            }

            // Lit dome: radial gradient lit at the upper-left.
            ctx.saveGState()
            ctx.addPath(circle)
            ctx.clip()
            let center = CGPoint(x: size * 0.4, y: size * 0.35)
            let colors = [rgba.cg(0.95), rgba.cg(0.75), rgba.cg(0.45)] as CFArray
            if let gradient = CGGradient(colorsSpace: SkeuoCG.colorSpace, colors: colors, locations: nil) {
                ctx.drawRadialGradient(gradient, startCenter: center, startRadius: 0,
                                       endCenter: center, endRadius: size * 0.7,
                                       options: [.drawsAfterEndLocation])
            }
            ctx.restoreGState()

            // Specular highlight bead.
            let highlightRect = CGRect(x: size * 0.3, y: size * 0.1,
                                       width: size * 0.4, height: size * 0.4)
            let highlight = CGPath(ellipseIn: highlightRect, transform: nil)
            SkeuoCG.gradient(ctx, clip: highlight,
                             colors: [SkeuoCG.gray(1, 0.75), SkeuoCG.gray(1, 0)],
                             start: CGPoint(x: size / 2, y: size * 0.1),
                             end: CGPoint(x: size / 2, y: size * 0.3))

            // Dark bezel around the bead.
            let radius = size / 2 - 0.375
            let border = CGPath(ellipseIn: CGRect(x: size / 2 - radius, y: size / 2 - radius,
                                                  width: radius * 2, height: radius * 2), transform: nil)
            SkeuoCG.stroke(ctx, path: border, color: SkeuoCG.gray(0, 0.6), lineWidth: 0.75)
            return ctx.makeImage()
        }
    }
}
