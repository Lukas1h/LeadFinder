#if os(iOS)

import SwiftUI

/// The iPhone app: five tabs in a `TabView`, one window, portrait only.
///
/// The Mac app's entry point is `Mac/LeadFinderMacApp.swift`. Both compile the
/// same `LeadFinder/` sources, so this file plus `AppTab.swift` is the whole of
/// the iOS-specific shell.
@main
struct LeadFinderApp: App {
    @State private var appState = AppState()
    @Environment(\.scenePhase) private var scenePhase

    init() {
        // Nav/tab bars, segmented pickers and titles in the iOS 6 look
        // (Design/STYLE-GUIDE.md) — the parts SwiftUI can't style itself.
        Skeuo.installAppearance()
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if AppConfig.isConfigured {
                    RootTabView()
                        .environment(appState)
                        .task { await appState.warmCache() }
                } else {
                    SetupRequiredView(error: nil)
                }
            }
            .preferredColorScheme(.dark)
            // Browse for Flambient's Mac only while the app is on screen.
            .onChange(of: scenePhase, initial: true) { _, phase in
                FlambientLink.shared.handleScenePhase(phase)
            }
        }
    }
}

#endif