import SwiftUI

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
/// spacing) is whole points so lit and unlit dots line up.
struct DotMatrixText: View {
    let text: String
    var size: CGFloat = 32
    /// Dot spacing; defaults to about a ninth of the size.
    var pitch: CGFloat?

    init(_ text: String, size: CGFloat = 32, pitch: CGFloat? = nil) {
        self.text = text
        self.size = size
        self.pitch = pitch
    }

    private var dot: CGFloat { pitch ?? max(2, (size / 9).rounded()) }

    var body: some View {
        Text(text)
            .font(.system(size: size, weight: .heavy, design: .monospaced))
            .foregroundStyle(DotMatrix.lit)
            .fixedSize()
            .mask(DotGrid(pitch: dot))
            .background(DotGrid(pitch: dot).foregroundStyle(DotMatrix.unlit))
            .accessibilityLabel(text)
    }
}

enum DotMatrix {
    static let lit = Color(red: 0.93, green: 0.92, blue: 0.88)
    static let unlit = Color.white.opacity(0.07)
    static let glass = Color(white: 0.035)
}

/// A grid of round dots filling its frame; used as a mask (lit) and as the
/// unlit backdrop.
struct DotGrid: View {
    var pitch: CGFloat

    var body: some View {
        Canvas { context, size in
            let radius = pitch * 0.38
            var y = pitch / 2
            while y < size.height {
                var x = pitch / 2
                while x < size.width {
                    context.fill(Path(ellipseIn: CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2)),
                                 with: .foreground)
                    x += pitch
                }
                y += pitch
            }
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
    @State private var textWidth: CGFloat = 0

    private var line: String { items.joined(separator: "   ·   ").uppercased() + "   ·   " }
    private var dot: CGFloat { max(2, (size / 8).rounded()) }

    var body: some View {
        GeometryReader { proxy in
            TimelineView(.animation(minimumInterval: 1 / dotsPerSecond, paused: reduceMotion)) { timeline in
                let lap = max(textWidth, 1)
                let steps = (timeline.date.timeIntervalSinceReferenceDate * dotsPerSecond).rounded(.down)
                let offset = reduceMotion ? 0 : -(steps * dot).truncatingRemainder(dividingBy: lap)
                HStack(spacing: 0) {
                    // Two copies so the loop is seamless.
                    copy
                    copy
                }
                .offset(x: offset)
                .frame(width: proxy.size.width, alignment: .leading)
            }
            .mask(DotGrid(pitch: dot))
            .background(DotGrid(pitch: dot).foregroundStyle(DotMatrix.unlit))
        }
        .frame(height: (size * 1.4 / dot).rounded(.up) * dot)
        .clipped()
        .background(DotMatrix.glass)
        .accessibilityLabel(items.joined(separator: ", "))
    }

    private var copy: some View {
        Text(line)
            .font(.system(size: size, weight: .heavy, design: .monospaced))
            .foregroundStyle(DotMatrix.lit)
            .fixedSize()
            .background(GeometryReader { geo in
                Color.clear.onAppear { textWidth = (geo.size.width / dot).rounded(.up) * dot }
                    .onChange(of: geo.size.width) { _, width in textWidth = (width / dot).rounded(.up) * dot }
            })
    }
}
