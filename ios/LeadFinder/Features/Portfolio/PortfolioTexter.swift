import Foundation

/// Texts a saved portfolio link to its agent the way the web's "Text it" does:
/// the "Portfolio link" template's messages in order — the body ("Thanks!"),
/// then the link, then anything else the template has. Once the first is sent
/// it's recorded on the server (recordPortfolioLinkText: one send in their
/// history, their last message marked replied), so replies are attributed like
/// any other template's.
enum PortfolioTexter {
    enum Outcome {
        case sent
        /// The first text went but a later one didn't; the unsent texts are on
        /// the clipboard, joined by a newline.
        case firstOnly
        case cancelled
        case failed(String)
    }

    @MainActor
    static func send(linkId: String) async -> Outcome {
        let texts: APIClient.PortfolioLinkTexts
        do {
            texts = try await APIClient.shared.portfolioLinkTexts(linkId: linkId)
        } catch {
            return .failed((error as? APIError)?.errorDescription ?? error.localizedDescription)
        }
        let digits = texts.phone.filter { $0.isNumber || $0 == "+" }
        let messages = textMessages(body: texts.first, second: texts.second, messages: texts.messages)

        // A number a LeadFinder line already talks to sends the whole list in
        // one request (`present(messages:)` routes it there on its own). The
        // phone's composer opens one sheet per text instead, which is what lets
        // a cancelled later text be reported and kept on the clipboard.
        var sent = 0
        if await usesLeadFinder(digits) {
            switch await MessageComposer.present(recipients: [digits], messages: messages) {
            case .cancelled: return .cancelled
            case .unavailable: return .failed("This device can't send texts.")
            case .sent: sent = messages.count
            }
        } else {
            sending: for text in messages {
                switch await MessageComposer.present(recipients: [digits], body: text) {
                case .sent:
                    sent += 1
                case .cancelled:
                    break sending
                case .unavailable:
                    if sent == 0 { return .failed("This device can't send texts.") }
                    break sending
                }
            }
        }

        // Nothing went out: nothing to record, nothing to keep.
        guard sent > 0 else { return .cancelled }
        if sent < messages.count {
            Platform.copy(messages.dropFirst(sent).joined(separator: "\n"))
        }

        do {
            try await APIClient.shared.recordPortfolioLinkText(linkId: linkId)
        } catch {
            return .failed("The text was sent, but recording it failed: \((error as? APIError)?.errorDescription ?? error.localizedDescription)")
        }
        return sent == messages.count ? .sent : .firstOnly
    }

    /// Whether `MessageComposer.present(messages:)` will hand this number to a
    /// LeadFinder conversation (one send of every part) rather than the phone's
    /// composer (one sheet per part).
    private static func usesLeadFinder(_ phone: String) async -> Bool {
        guard let route = await ConversationRouter.route(for: phone) else { return false }
        return route.lineId?.nilIfBlank != nil && route.handle?.nilIfBlank != nil
    }
}
