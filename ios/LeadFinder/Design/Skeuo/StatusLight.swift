import SwiftUI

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

    private var customTint: Color?

    var body: some View {
        let color = customTint ?? state.color
        Circle()
            .fill(RadialGradient(colors: [color.opacity(0.95), color.opacity(0.75), color.opacity(0.45)],
                                 center: .init(x: 0.4, y: 0.35), startRadius: 0, endRadius: size * 0.7))
            .overlay(
                // The specular highlight that makes it read as a glass bead.
                Circle()
                    .fill(LinearGradient(colors: [.white.opacity(0.75), .clear], startPoint: .top, endPoint: .center))
                    .frame(width: size * 0.55, height: size * 0.4)
                    .offset(y: -size * 0.2)
            )
            .overlay(Circle().strokeBorder(Color.black.opacity(0.6), lineWidth: 0.75))
            .shadow(color: state == .off && customTint == nil ? .clear : color.opacity(0.55), radius: size * 0.35)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
