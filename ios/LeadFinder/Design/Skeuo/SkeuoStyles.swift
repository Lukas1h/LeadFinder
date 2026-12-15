import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// Styles for the native SwiftUI controls, so screens keep using Button,
// TextField, Toggle, Picker, List and Section and only pick a style. See
// Design/STYLE-GUIDE.md for which style goes where.

// MARK: - buttons

/// The standard button: a raised graphite key with an embossed label.
/// `.buttonStyle(.skeuo)`; `.skeuo(prominent: true)` for the one main action
/// on a screen (a lighter, silver key with dark text — the monochrome stand-in
/// for iOS 6's blue button); `role: .destructive` turns the label red.
struct SkeuoButtonStyle: ButtonStyle {
    var prominent = false
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        SkeuoButtonBody(configuration: configuration, prominent: prominent, compact: compact)
    }
}

private struct SkeuoButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let prominent: Bool
    let compact: Bool
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: compact ? 6 : 8, style: .continuous)
        let destructive = configuration.role == .destructive
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .foregroundStyle(labelColor(destructive: destructive))
            .shadow(color: prominent ? .white.opacity(0.4) : .black.opacity(0.7), radius: 0, y: prominent ? 1 : -1)
            .padding(.horizontal, compact ? 12 : 18)
            .padding(.vertical, compact ? 6 : 10)
            .background {
                if prominent {
                    shape
                        .fill(LinearGradient(
                            colors: configuration.isPressed
                                ? [Color(white: 0.62), Color(white: 0.70)]
                                : [Color(white: 0.86), Color(white: 0.72), Color(white: 0.64)],
                            startPoint: .top, endPoint: .bottom))
                        .overlay(shape.fill(LinearGradient(colors: [.white.opacity(configuration.isPressed ? 0 : 0.25), .clear],
                                                           startPoint: .top, endPoint: .center)))
                        .overlay(shape.strokeBorder(Color.black.opacity(0.7), lineWidth: 1))
                        .shadow(color: .black.opacity(configuration.isPressed ? 0 : 0.4), radius: 1.5, y: 1)
                } else {
                    RaisedGloss(shape: shape, pressed: configuration.isPressed)
                }
            }
            .opacity(isEnabled ? 1 : 0.45)
            .contentShape(shape)
    }

    private func labelColor(destructive: Bool) -> Color {
        if destructive { return Skeuo.ledRed }
        return prominent ? Color(white: 0.12) : Skeuo.ink
    }
}

extension ButtonStyle where Self == SkeuoButtonStyle {
    static var skeuo: SkeuoButtonStyle { SkeuoButtonStyle() }
    static func skeuo(prominent: Bool = false, compact: Bool = false) -> SkeuoButtonStyle {
        SkeuoButtonStyle(prominent: prominent, compact: compact)
    }
}

// MARK: - text fields

/// A text field set into a recessed well. `.textFieldStyle(.skeuo)`.
/// Inside a Form/List row, keep the native look instead (the row is the plate).
struct SkeuoTextFieldStyle: TextFieldStyle {
    func _body(configuration: TextField<_Label>) -> some View {
        configuration
            .foregroundStyle(Skeuo.ink)
            .tint(Skeuo.ink)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(RecessedWell(shape: RoundedRectangle(cornerRadius: 7, style: .continuous)))
    }
}

extension TextFieldStyle where Self == SkeuoTextFieldStyle {
    static var skeuo: SkeuoTextFieldStyle { SkeuoTextFieldStyle() }
}

// MARK: - toggles

/// The iOS 6 switch: a recessed rounded track that reads ON / OFF, with a
/// glossy round knob. Monochrome: ON lights the track with a pale ink fill,
/// not a colour. `.toggleStyle(.skeuo)`.
struct SkeuoToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack {
            configuration.label
            Spacer(minLength: 8)
            SkeuoSwitch(isOn: configuration.$isOn)
        }
    }
}

private struct SkeuoSwitch: View {
    @Binding var isOn: Bool
    private let width: CGFloat = 64
    private let height: CGFloat = 26

    var body: some View {
        let track = Capsule()
        ZStack(alignment: isOn ? .trailing : .leading) {
            RecessedWell(shape: track)
                .overlay(
                    track.inset(by: 2).fill(isOn ? Color(white: 0.72) : .clear)
                        .overlay(track.inset(by: 2).fill(LinearGradient(colors: [.black.opacity(isOn ? 0.25 : 0), .clear],
                                                                        startPoint: .top, endPoint: .center)))
                )
                .overlay(alignment: isOn ? .leading : .trailing) {
                    Text(isOn ? "ON" : "OFF")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(isOn ? Color(white: 0.15) : Skeuo.inkSecondary)
                        .padding(.horizontal, 9)
                }
            RaisedGloss(shape: Circle())
                .frame(width: height, height: height)
        }
        .frame(width: width, height: height)
        .contentShape(track)
        .onTapGesture { withAnimation(.easeOut(duration: 0.15)) { isOn.toggle() } }
        .accessibilityElement()
        .accessibilityLabel(isOn ? "On" : "Off")
        .accessibilityAddTraits(.isButton)
    }
}

extension ToggleStyle where Self == SkeuoToggleStyle {
    static var skeuo: SkeuoToggleStyle { SkeuoToggleStyle() }
}

// MARK: - labels and headers

/// An engraved, tracked caps label: section headers, stat captions, field
/// names. `Text("SENT TODAY").skeuoLabel()` or as a List Section header.
@MainActor
extension Text {
    func skeuoLabel() -> some View {
        self.font(Skeuo.labelFont)
            .tracking(1.2)
            .textCase(.uppercase)
            .engraved()
    }
}

/// A Section header in the engraved style. `Section { … } header: { SkeuoSectionHeader("Today") }`.
struct SkeuoSectionHeader: View {
    let title: String
    init(_ title: String) { self.title = title }

    var body: some View {
        Text(title).skeuoLabel()
    }
}

/// A horizontal groove: a dark line with a light line under it.
struct SkeuoDivider: View {
    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(Skeuo.groove).frame(height: 1)
            Rectangle().fill(Skeuo.highlight).frame(height: 1)
        }
    }
}

// MARK: - UIKit appearance

extension Skeuo {
    /// The controls SwiftUI can't style directly — segmented pickers, nav bar
    /// titles, the tab bar's unselected items — set once through UIKit's
    /// appearance proxies. Call from the app's init (iOS only; no-op on macOS).
    @MainActor static func installAppearance() {
        #if canImport(UIKit) && !os(watchOS)
        let ink = UIColor(Skeuo.ink)
        let titleShadow = NSShadow()
        titleShadow.shadowColor = UIColor.black.withAlphaComponent(0.7)
        titleShadow.shadowOffset = CGSize(width: 0, height: -1)
        titleShadow.shadowBlurRadius = 0

        let navTitle: [NSAttributedString.Key: Any] = [
            .foregroundColor: ink,
            .shadow: titleShadow,
            .font: UIFont.systemFont(ofSize: 17, weight: .bold),
        ]
        UINavigationBar.appearance().titleTextAttributes = navTitle
        UINavigationBar.appearance().largeTitleTextAttributes = [
            .foregroundColor: ink,
            .shadow: titleShadow,
        ]

        let segmented = UISegmentedControl.appearance()
        segmented.backgroundColor = UIColor(white: 0.08, alpha: 1)
        segmented.selectedSegmentTintColor = UIColor(white: 0.30, alpha: 1)
        segmented.setTitleTextAttributes([.foregroundColor: UIColor(white: 0.62, alpha: 1)], for: .normal)
        segmented.setTitleTextAttributes([.foregroundColor: ink, .shadow: titleShadow], for: .selected)

        // Nav and tab bars: raised graphite gradients with a dark bottom/top
        // edge, set app-wide here so no screen needs its own modifier.
        let navBar = UINavigationBarAppearance()
        navBar.configureWithOpaqueBackground()
        navBar.backgroundImage = gradientImage(top: 0.25, bottom: 0.14)
        navBar.shadowColor = UIColor.black
        navBar.titleTextAttributes = navTitle
        navBar.largeTitleTextAttributes = [.foregroundColor: ink, .shadow: titleShadow]
        UINavigationBar.appearance().standardAppearance = navBar
        UINavigationBar.appearance().compactAppearance = navBar
        UINavigationBar.appearance().scrollEdgeAppearance = navBar

        let tabBar = UITabBarAppearance()
        tabBar.configureWithOpaqueBackground()
        tabBar.backgroundImage = gradientImage(top: 0.20, bottom: 0.08)
        tabBar.shadowColor = UIColor.black
        for layout in [tabBar.stackedLayoutAppearance, tabBar.inlineLayoutAppearance, tabBar.compactInlineLayoutAppearance] {
            layout.normal.iconColor = UIColor(white: 0.45, alpha: 1)
            layout.normal.titleTextAttributes = [.foregroundColor: UIColor(white: 0.45, alpha: 1)]
            layout.selected.iconColor = ink
            layout.selected.titleTextAttributes = [.foregroundColor: ink]
        }
        UITabBar.appearance().standardAppearance = tabBar
        UITabBar.appearance().scrollEdgeAppearance = tabBar
        #endif
    }

    #if canImport(UIKit) && !os(watchOS)
    /// A 1×64 pt vertical gradient with a 1 pt light line on top, stretched
    /// across a bar — the raised-bar look.
    private static func gradientImage(top: CGFloat, bottom: CGFloat) -> UIImage {
        let size = CGSize(width: 1, height: 64)
        return UIGraphicsImageRenderer(size: size).image { context in
            let colors = [UIColor(white: top, alpha: 1).cgColor, UIColor(white: bottom, alpha: 1).cgColor] as CFArray
            if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
                context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: 0, y: size.height), options: [])
            }
            UIColor.white.withAlphaComponent(0.10).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
        }.resizableImage(withCapInsets: .zero, resizingMode: .stretch)
    }
    #endif
}
