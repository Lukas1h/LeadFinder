import SwiftUI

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

/// One split-flap tile.
struct FlipTile: View {
    let character: Character
    var size: CGFloat = 30

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: Character?
    @State private var previous: Character?
    /// The old top half: 0 = flat, -90 = flipped away (hidden).
    @State private var topAngle: Double = -90
    /// The new bottom half: 90 = still folded up (hidden), 0 = landed.
    @State private var bottomAngle: Double = 0

    private var width: CGFloat { size * 0.68 }
    private var height: CGFloat { size * 1.18 }

    var body: some View {
        let current = shown ?? character
        let old = previous ?? current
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
            // The hinge: a dark gap with a faint light edge under it.
            VStack(spacing: 0) {
                Rectangle().fill(Color.black.opacity(0.85)).frame(height: max(1, size * 0.035))
                Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1)
            }
        }
        .shadow(color: .black.opacity(0.5), radius: 1.5, y: 1.5)
        .onAppear { shown = character }
        .onChange(of: character) { oldValue, newValue in
            guard !reduceMotion else {
                shown = newValue
                previous = newValue
                return
            }
            previous = shown ?? oldValue
            shown = newValue
            topAngle = 0
            bottomAngle = 90
            withAnimation(.easeIn(duration: 0.18)) {
                topAngle = -90
            } completion: {
                withAnimation(.easeOut(duration: 0.18)) { bottomAngle = 0 }
            }
        }
    }

    /// The top or bottom half of a tile showing `c`.
    private func half(_ c: Character, top: Bool) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: top ? size * 0.12 : 0,
            bottomLeadingRadius: top ? 0 : size * 0.12,
            bottomTrailingRadius: top ? 0 : size * 0.12,
            topTrailingRadius: top ? size * 0.12 : 0,
            style: .continuous)
        return Text(String(c))
            .font(Skeuo.digits(size))
            .foregroundStyle(Skeuo.ink)
            .frame(width: width, height: height)
            // Each half is the full tile clipped to its top or bottom, so the
            // glyph splits exactly at the hinge.
            .frame(width: width, height: height / 2, alignment: top ? .top : .bottom)
            .clipped()
            .background(
                shape.fill(LinearGradient(
                    colors: top ? [Color(white: 0.24), Color(white: 0.17)] : [Color(white: 0.15), Color(white: 0.11)],
                    startPoint: .top, endPoint: .bottom))
            )
            .overlay(shape.strokeBorder(Color.black.opacity(0.7), lineWidth: 0.75))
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
