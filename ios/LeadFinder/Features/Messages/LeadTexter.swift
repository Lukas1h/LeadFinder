import Foundation

/// Texting a lead's agent, shared by the contact sheet and the card's
/// one-tap Text button.
///
/// Nothing here sends on its own: every text goes through the system's
/// Messages composer, and only a `.sent` from it records anything.
@MainActor
enum LeadTexter {
    /// The option a send dialog opens on: the recommended template, else Blank,
    /// else the first.
    static func defaultOption(in options: [MessageOption]) -> MessageOption? {
        let presets = options.filter { !$0.aiDraft }
        return presets.first { $0.recommended ?? false }
            ?? presets.first { $0.blank ?? false }
            ?? presets.first
    }

    /// What the one-tap Text button sends: the recommended hand-written
    /// template. Nil when the app recommends nothing it can send as is (the AI
    /// draft, Blank, an empty template), so the caller opens the contact sheet.
    static func autoOption(in options: [MessageOption]) -> MessageOption? {
        guard let pick = options.first(where: { $0.recommended ?? false }),
              !pick.aiDraft, !(pick.blank ?? false),
              pick.text.nilIfBlank != nil
        else { return nil }
        return pick
    }

    /// After the first text went out: the template's remaining texts, each in
    /// its own Messages sheet, then `close`, then the card comes off the board
    /// at once while the send is recorded and the board reloaded in the
    /// background. `remaining` is what's still to send; nil means the preset's
    /// own list, and `[]` means the composer already opened them.
    static func finishSend(
        appState: AppState,
        listingId: String,
        type: String,
        body: String,
        option: MessageOption?,
        recipient: String?,
        remaining: [String]? = nil,
        close: @escaping @MainActor () -> Void = {},
        onChange: (() -> Void)? = nil
    ) {
        finishSend(
            appState: appState,
            target: .listing(listingId),
            type: type,
            body: body,
            option: option,
            recipient: recipient,
            remaining: remaining,
            close: close,
            onChange: onChange
        )
    }

    /// The same, for any lead: a listing, or an agent with no listing.
    static func finishSend(
        appState: AppState,
        target: LeadTarget,
        type: String,
        body: String,
        option: MessageOption?,
        recipient: String?,
        remaining: [String]? = nil,
        close: @escaping @MainActor () -> Void = {},
        onChange: (() -> Void)? = nil
    ) {
        let pending = remaining ?? Array(textMessages(
            body: body,
            second: option?.secondMessage,
            messages: option?.messages
        ).dropFirst())
        Task {
            // The first text is recorded while the rest are being sent.
            let recording = Task {
                try await APIClient.shared.confirmTextSent(
                    target: target,
                    type: type,
                    presetId: option?.presetId ?? "",
                    variantId: option?.variantId ?? "",
                    text: body
                )
            }
            // Closing a later sheet without sending is fine: the first text
            // went, and that's the one on record.
            if !pending.isEmpty, let recipient {
                _ = await MessageComposer.present(recipients: [recipient], messages: pending)
            }
            close()
            if let listingId = target.listingId { appState.hideLead(listingId: listingId) }
            do {
                _ = try await recording.value
                MessageOptionsCache.shared.forget(target: target)
            } catch {
                let reason = (error as? APIError)?.errorDescription ?? error.localizedDescription
                appState.leadsAlert = "The text went out, but it couldn't be recorded: \(reason)"
            }
            // Recorded (or not): let the server's board decide from here.
            if let listingId = target.listingId { appState.showLead(listingId: listingId) }
            await appState.leads.load(force: true)
            onChange?()
        }
    }
}
