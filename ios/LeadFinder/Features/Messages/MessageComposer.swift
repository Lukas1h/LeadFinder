import Foundation

#if os(iOS)
import UIKit
#endif

/// The shared shape of "put this text in front of the user so they can send it".
///
/// Both platforms fill in the recipient and the message and then hand over to
/// the system's own composer. Nothing is ever sent from inside this app: the
/// composer window is the user's to read and send, and what comes back decides
/// whether anything is recorded.
///
/// iOS uses `MFMessageComposeViewController` (see `MessageComposer+iOS.swift`);
/// the Mac uses the Messages share sheet (see `MessageComposer+macOS.swift`).
///
/// On a phone that texts only some markets (`TextingLine`), the iOS path asks
/// the server who the number is first and warns when they're in another
/// market. That check lives here rather than at each call site because this is
/// the one door every text goes through.
@MainActor
enum MessageComposer {
    enum Outcome {
        /// The user sent it. The only outcome that records anything.
        case sent
        /// The composer was closed without sending. Nothing is recorded.
        case cancelled
        /// There is no way to compose on this machine right now.
        case unavailable
    }

    /// A file to put in the message: a vCard, a photo, a price sheet.
    struct Attachment: Sendable {
        var data: Data
        /// A uniform type identifier, e.g. "public.vcard" or "public.jpeg".
        /// iOS needs it to tell MessageUI what the file is; the Mac goes by
        /// the filename's extension, so this is only used there to check the
        /// file can be written at all.
        var typeIdentifier: String
        var filename: String
    }

    /// Shows the system composer with everything filled in, and calls back when
    /// it has been sent or dismissed.
    static func present(
        recipients: [String],
        body: String,
        attachments: [Attachment] = [],
        onFinish: @escaping (Outcome) -> Void
    ) {
        present(recipients: recipients, messages: [body], attachments: attachments, onFinish: onFinish)
    }

    /// The same for a template that sends several texts: each opens its own
    /// composer in order, and the first is the one that decides the outcome
    /// (a cancelled second message doesn't undo the first). A LeadFinder
    /// conversation gets all of them as one send instead.
    static func present(
        recipients: [String],
        messages: [String],
        attachments: [Attachment] = [],
        onFinish: @escaping (Outcome) -> Void
    ) {
        let texts = messages.compactMap(\.nilIfBlank)
        guard !texts.isEmpty else {
            onFinish(.cancelled)
            return
        }
        #if os(iOS)
        routeThroughLine(recipients: recipients, messages: texts, attachments: attachments, onFinish: onFinish)
        #else
        MessageComposerMac.present(recipients: recipients, messages: texts, attachments: attachments, onFinish: onFinish)
        #endif
    }

    /// `present`, awaited: returns once the composer has been sent or closed.
    static func present(
        recipients: [String],
        body: String,
        attachments: [Attachment] = []
    ) async -> Outcome {
        await withCheckedContinuation { continuation in
            present(recipients: recipients, body: body, attachments: attachments) { outcome in
                continuation.resume(returning: outcome)
            }
        }
    }

    /// The same, for a list of messages.
    static func present(
        recipients: [String],
        messages: [String],
        attachments: [Attachment] = []
    ) async -> Outcome {
        await withCheckedContinuation { continuation in
            present(recipients: recipients, messages: messages, attachments: attachments) { outcome in
                continuation.resume(returning: outcome)
            }
        }
    }

    /// Whether this machine can open a composer at all. Used to disable the
    /// send buttons rather than failing after the tap.
    static var isAvailable: Bool {
        #if os(iOS)
        return MessageComposerIOS.isAvailable
        #else
        return MessageComposerMac.isAvailable
        #endif
    }

    #if os(iOS)
    // MARK: - This phone's markets

    /// Numbers this phone has already been told are in another market, by their
    /// last ten digits. "Text anyway" puts one here, so a preset's second text
    /// to the same agent doesn't ask again.
    private static var confirmedRecipients: Set<String> = []

    /// A single recipient some LeadFinder line already talks to gets the
    /// LeadFinder compose sheet, so the texts land in that conversation — all
    /// of them in one send. Everyone else goes through the market check and the
    /// phone's composer, one sheet per message. Each sheet reports only once it
    /// is fully dismissed, so the next one opens cleanly.
    private static func routeThroughLine(
        recipients: [String],
        messages: [String],
        attachments: [Attachment],
        onFinish: @escaping (Outcome) -> Void
    ) {
        guard recipients.count == 1, let recipient = recipients.first else {
            checkMarket(recipients: recipients, messages: messages, attachments: attachments, onFinish: onFinish)
            return
        }
        let callback = Callback(onFinish)
        Task { @MainActor in
            if let route = await ConversationRouter.route(for: recipient),
               let lineId = route.lineId?.nilIfBlank,
               let handle = route.handle?.nilIfBlank,
               LeadFinderComposePresenter.present(
                   route: route,
                   lineId: lineId,
                   handle: handle,
                   recipients: recipients,
                   messages: messages,
                   attachments: attachments,
                   onFinish: callback.body
               ) {
                return
            }
            checkMarket(recipients: recipients, messages: messages, attachments: attachments, onFinish: callback.body)
        }
    }

    /// How long to wait for the server before treating the market as unknown.
    /// The composer has to open promptly; a check that doesn't answer is a
    /// check this phone can live without.
    private static let marketLookupSeconds = 3

    /// Opens the composer — or, on a restricted phone, first asks the server
    /// which market the first recipient is in and warns when it isn't one of
    /// this phone's. Unknown, unrestricted, already-confirmed and
    /// no-top-view-controller all just open it, as before.
    private static func checkMarket(
        recipients: [String],
        messages: [String],
        attachments: [Attachment],
        onFinish: @escaping (Outcome) -> Void
    ) {
        guard TextingLine.isRestricted, let recipient = recipients.first else {
            open(recipients: recipients, messages: messages, attachments: attachments, onFinish: onFinish)
            return
        }
        let key = digits(recipient)
        guard !confirmedRecipients.contains(key) else {
            open(recipients: recipients, messages: messages, attachments: attachments, onFinish: onFinish)
            return
        }

        // The check is async; `onFinish` can't cross actors, so it rides along
        // in a box. Everything below stays on the main actor.
        let callback = Callback(onFinish)
        Task { @MainActor in
            let found = await market(for: recipient)
            // No answer, no market, or one of this phone's own: nothing to say.
            guard let market = found?.market, !TextingLine.allows(market) else {
                open(recipients: recipients, messages: messages, attachments: attachments, onFinish: callback.body)
                return
            }
            guard let top = topViewController() else {
                open(recipients: recipients, messages: messages, attachments: attachments, onFinish: callback.body)
                return
            }

            let name = found?.name?.nilIfBlank
            let theirMarket = found?.marketLabel ?? label(market)
            let allowed = TextingLine.markets.sorted().map(label).joined(separator: ", ")
            let numbers = TextingLine.numbers
            let alert = UIAlertController(
                title: "Not this phone's market",
                message: "\(name ?? "This agent") is in \(theirMarket). This phone texts \(allowed)"
                    + (numbers.isEmpty ? "" : " from \(numbers)") + ".",
                preferredStyle: .alert
            )
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in
                afterAlertDismissed { callback.body(.cancelled) }
            })
            alert.addAction(UIAlertAction(title: "Text anyway", style: .destructive) { _ in
                confirmedRecipients.insert(key)
                afterAlertDismissed {
                    open(recipients: recipients, messages: messages, attachments: attachments, onFinish: callback.body)
                }
            })
            top.present(alert, animated: true)
        }
    }

    /// The market the server has for `phone`, raced against a short timeout.
    /// Nil means unknown (no answer, a failed request, or no agent and no
    /// market's area code), which lets the text through.
    private static func market(for phone: String) async -> PhoneMarketResponse? {
        await withTaskGroup(of: PhoneMarketResponse?.self) { group in
            group.addTask {
                try? await APIClient.shared.marketForPhone(phone)
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(marketLookupSeconds))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }

    /// The composer itself. `MessageComposerIOS` resolves the view controller
    /// to present from when it runs, and opens the remaining messages in order.
    private static func open(
        recipients: [String],
        messages: [String],
        attachments: [Attachment],
        onFinish: @escaping (Outcome) -> Void
    ) {
        MessageComposerIOS.present(recipients: recipients, messages: messages, attachments: attachments, onFinish: onFinish)
    }

    /// Runs `work` once the alert has animated away. Presenting from an alert
    /// action starts while the alert is still on screen, and UIKit drops a
    /// presentation that begins mid-dismissal — the same trap
    /// `MessageComposerIOS` documents for a template's next message.
    private static func afterAlertDismissed(_ work: @escaping @MainActor () -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            MainActor.assumeIsolated { work() }
        }
    }

    /// "Sacramento", "Coast": the market's name as the warning says it. The
    /// phone only knows the keys (TextingLine); these are the same labels the
    /// Leads tabs use ("Coast" for central_coast).
    private static func label(_ key: String) -> String {
        switch key {
        case "sacramento": return "Sacramento"
        case "local": return "Local"
        case "regional": return "Regional"
        case "portland": return "Portland"
        case "central_coast": return "Coast"
        default: return key
        }
    }

    /// A number as a key: digits only, a leading country code dropped, so the
    /// same agent typed two ways is one entry.
    private static func digits(_ phone: String) -> String {
        let all = phone.filter(\.isNumber)
        return all.count == 11 && all.hasPrefix("1") ? String(all.dropFirst()) : all
    }

    /// The controller to put the warning on: what's on screen, presented from.
    /// Same as `MessageComposerIOS`'s, which presents the composer this way
    /// (a sheet wrapper came up blank).
    private static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        var top = scene?.keyWindow?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }

    /// `onFinish` in a Sendable box for the `Task` above. Every hop is on the
    /// main actor, so the closure never actually crosses one.
    private struct Callback: @unchecked Sendable {
        let body: (Outcome) -> Void
        init(_ body: @escaping (Outcome) -> Void) { self.body = body }
    }
    #endif
}
