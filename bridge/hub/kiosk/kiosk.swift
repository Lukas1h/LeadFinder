// Hub Display — the iMac's office wall display.
//
// A full-screen WKWebView on the phone hub dashboard (http://127.0.0.1:8790/,
// or the URL in argv[1]). Run by the LaunchAgent com.leadfinder.hubdisplay
// with KeepAlive, so it is always open: quitting or a crash relaunches it.
// Minimizing is the way to put it away — ⌘M leaves full screen and minimizes,
// and it stays in the Dock until clicked, which brings it back full screen.
//
// Self-healing: a failed load (hub restarting) retries every 5 s, a crashed
// web process reloads, and the page reloads every 6 h so a long-running
// MJPEG page can't slowly eat memory on the 2010 iMac.
//
// Build: swiftc -O kiosk.swift -o hubdisplay   (install.sh does this)

import AppKit
import WebKit

let dashboardURL = URL(string: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "http://127.0.0.1:8790/")!
let retryDelay: TimeInterval = 5
let periodicReload: TimeInterval = 6 * 60 * 60

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    /// ⌘M while full screen: leave full screen first, then minimize once the transition ends.
    var minimizeAfterExit = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()

        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self

        let frame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1920, height: 1080)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Hub Display"
        window.backgroundColor = .black
        window.collectionBehavior = [.fullScreenPrimary, .managed]
        window.contentView = webView
        window.delegate = self
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        load()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.enterFullScreen() }
        Timer.scheduledTimer(withTimeInterval: periodicReload, repeats: true) { [weak self] _ in self?.load() }
    }

    func load() {
        webView.load(URLRequest(url: dashboardURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
    }

    var isFullScreen: Bool { window.styleMask.contains(.fullScreen) }

    func enterFullScreen() {
        if !isFullScreen { window.toggleFullScreen(nil) }
    }

    // MARK: menu

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Hub Display", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(minimize), keyEquivalent: "m")
        let fs = NSMenuItem(title: "Toggle Full Screen", action: #selector(toggleFull), keyEquivalent: "f")
        fs.keyEquivalentModifierMask = [.control, .command]
        windowMenu.addItem(fs)
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.mainMenu = main
    }

    @objc func reload() { load() }

    @objc func toggleFull() { window.toggleFullScreen(nil) }

    @objc func minimize() {
        if isFullScreen {
            minimizeAfterExit = true
            window.toggleFullScreen(nil)
        } else {
            window.miniaturize(nil)
        }
    }

    // MARK: window

    func windowDidExitFullScreen(_ notification: Notification) {
        if minimizeAfterExit {
            minimizeAfterExit = false
            window.miniaturize(nil)
        }
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.enterFullScreen() }
    }

    /// The red close button minimizes instead: closing would leave an app with no window.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        minimize()
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        return true
    }

    // MARK: navigation — retry until the hub answers

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { retry(error) }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { retry(error) }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    func retry(_ error: Error) {
        // A load cancelled by a newer load (our own reload) is not a failure.
        if (error as NSError).code == NSURLErrorCancelled { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + retryDelay) { [weak self] in self?.load() }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
