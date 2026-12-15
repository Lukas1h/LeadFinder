import SwiftUI

/// An email quick action, in steps: the address (prefilled with the one on
/// file, editable), the portfolio page when the template has
/// {{portfolioLink}} (made on "Next"), then the exact email as it will go.
/// Nothing is sent until "Send" on the preview.
struct EmailQuickSendView: View {
    let messageId: String
    let agent: PortfolioAgentMatch
    let action: QuickAction
    var onSent: (_ note: String) -> Void

    private enum Step { case email, portfolio, preview }

    @Environment(\.dismiss) private var dismiss
    @State private var step: Step = .email
    @State private var typedEmail = ""
    @State private var error: String?
    @State private var working = false

    // Portfolio step
    @State private var draft: PortfolioDraft?
    @State private var editing = false
    @State private var made: APIClient.SavedPortfolioLink?
    @State private var madeFrom: PortfolioContent?

    // Preview step
    @State private var preview: APIClient.QuickActionEmailPreview?

    private var usesPortfolio: Bool { action.usesPortfolioLink == true }
    private var onFile: String? { agent.email?.nilIfBlank }
    private var validEmail: String? { Self.firstEmail(in: typedEmail.trimmingCharacters(in: .whitespacesAndNewlines)) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    switch step {
                    case .email: emailStep
                    case .portfolio: portfolioStep
                    case .preview: previewStep
                    }
                    if let error {
                        Text(error).font(.footnote).foregroundStyle(Theme.danger)
                    }
                }
                .padding(16)
            }
            .safeAreaInset(edge: .bottom) { buttons }
            .skeuoBackground()
            .navigationTitle(action.name)
            .titleDisplay(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .sheet(isPresented: $editing) {
                if let draft {
                    PortfolioBuilderView(start: .draft(draft), onDone: { self.draft = $0 })
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.background)
        .interactiveDismissDisabled(working)
        .onAppear { if typedEmail.isEmpty { typedEmail = onFile ?? "" } }
    }

    // MARK: - Steps

    private var emailStep: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Email address").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondaryText)
            HStack(spacing: 8) {
                TextField("agent@example.com", text: $typedEmail)
                    .keyboard(.email)
                    .contentType(.email)
                    .autocapitalization(.never)
                    .autocorrectionDisabled()
                    .foregroundStyle(Theme.primaryText)
                Button("Paste") {
                    if let pasted = Platform.pasteboardString, let found = Self.firstEmail(in: pasted) { typedEmail = found }
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.primaryText)
                .buttonStyle(.plain)
            }
            .card()
            if let caption = emailCaption {
                Text(caption).font(.caption).foregroundStyle(Theme.tertiaryText)
            }
        }
    }

    private var emailCaption: String? {
        guard let typed = validEmail else { return nil }
        guard let onFile else { return "Saves this address to them." }
        return typed.caseInsensitiveCompare(onFile) == .orderedSame ? nil : "Saves this as their email, replacing \(onFile)."
    }

    @ViewBuilder private var portfolioStep: some View {
        if let draft {
            PortfolioDraftSummary(draft: draft, agentName: agent.name)
            Text("The email links to this page. Next makes it (or saves your edits).")
                .font(.caption).foregroundStyle(Theme.tertiaryText)
        } else if error == nil {
            loading("Filling in their page…")
        }
    }

    @ViewBuilder private var previewStep: some View {
        if let p = preview {
            VStack(alignment: .leading, spacing: 8) {
                field("To", p.to)
                field("Subject", p.subject)
                SkeuoDivider()
                Text(p.body)
                    .font(.footnote)
                    .foregroundStyle(Theme.primaryText)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if !p.attachments.isEmpty || p.inlinePhotos > 0 {
                    SkeuoDivider()
                    if !p.attachments.isEmpty {
                        Label(p.attachments.joined(separator: " · "), systemImage: "paperclip")
                            .font(.footnote).foregroundStyle(Theme.secondaryText)
                    }
                    if p.inlinePhotos > 0 {
                        Label("\(p.inlinePhotos) inline photo\(p.inlinePhotos == 1 ? "" : "s")", systemImage: "photo")
                            .font(.footnote).foregroundStyle(Theme.secondaryText)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        } else if error == nil {
            loading("Writing the email…")
        }
    }

    private func field(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label).font(.footnote.weight(.semibold)).foregroundStyle(Theme.tertiaryText).frame(width: 56, alignment: .leading)
            Text(value).font(.footnote).foregroundStyle(Theme.primaryText).textSelection(.enabled)
        }
    }

    private func loading(_ text: String) -> some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(text).font(.footnote).foregroundStyle(Theme.tertiaryText)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }

    // MARK: - Buttons

    private var buttons: some View {
        HStack(spacing: 10) {
            if step != .email {
                secondary("Back", "chevron.left") { goBack() }
            }
            if step == .portfolio {
                secondary("Edit", "slider.horizontal.3") { editing = true }
                    .disabled(draft == nil)
            }
            Button { Task { await primary() } } label: {
                HStack(spacing: 8) {
                    if working {
                        ProgressView().controlSize(.small).tint(Skeuo.ink)
                    } else if step == .preview {
                        Image(systemName: "paperplane.fill")
                    }
                    Text(step == .preview ? "Send" : "Next")
                }
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity)
                .frame(height: 48)
                .background(RaisedGloss(shape: RoundedRectangle(cornerRadius: 12, style: .continuous)))
                .foregroundStyle(Theme.primaryText)
                .opacity(primaryEnabled ? 1 : 0.4)
            }
            .buttonStyle(.plain)
            .disabled(working || !primaryEnabled)
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(RaisedGloss(shape: Rectangle()))
    }

    private func secondary(_ title: String, _ icon: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Label(title, systemImage: icon)
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity)
                .frame(height: 48)
                .background(RaisedGloss(shape: RoundedRectangle(cornerRadius: 12, style: .continuous)))
                .foregroundStyle(Theme.primaryText)
        }
        .buttonStyle(.plain)
        .frame(maxWidth: 110)
        .disabled(working)
    }

    private var primaryEnabled: Bool {
        switch step {
        case .email: validEmail != nil
        case .portfolio: draft != nil
        case .preview: preview != nil
        }
    }

    private func goBack() {
        error = nil
        switch step {
        case .email: break
        case .portfolio: step = .email
        case .preview: step = usesPortfolio ? .portfolio : .email
        }
    }

    private func primary() async {
        error = nil
        switch step {
        case .email:
            if usesPortfolio {
                step = .portfolio
                await loadDraft()
            } else {
                await showPreview()
            }
        case .portfolio:
            if await saveLink() { await showPreview() }
        case .preview:
            await send()
        }
    }

    // MARK: - Network

    private func loadDraft() async {
        guard draft == nil else { return }
        do {
            let prefill = try await APIClient.shared.portfolioPrefill(agentId: agent.id)
            draft = PortfolioDraft(prefill: prefill, agent: agent)
        } catch {
            self.error = Self.message(error)
        }
    }

    /// Makes the link, or saves the one already made if edited since.
    private func saveLink() async -> Bool {
        guard let draft else { return false }
        working = true
        defer { working = false }
        let content = draft.content
        do {
            if let made, let id = made.id {
                if madeFrom != content {
                    self.made = try await APIClient.shared.updatePortfolioLink(id: id, agentId: agent.id, content: content)
                    madeFrom = content
                }
            } else {
                made = try await APIClient.shared.createPortfolioLink(agentId: agent.id, content: content)
                madeFrom = content
            }
        } catch {
            self.error = Self.message(error)
            return false
        }
        guard made?.id != nil else {
            error = "Link made (\(made?.url ?? "")) but the server didn't return its id, so it can't go in the email."
            return false
        }
        return true
    }

    private func showPreview() async {
        guard let email = validEmail else { return }
        working = true
        defer { working = false }
        preview = nil
        step = .preview
        do {
            preview = try await APIClient.shared.previewQuickActionEmail(
                messageId: messageId,
                presetId: action.presetId,
                email: email,
                portfolioLinkId: usesPortfolio ? made?.id : nil
            )
        } catch {
            self.error = Self.message(error)
        }
    }

    private func send() async {
        guard let email = validEmail, let preview else { return }
        working = true
        defer { working = false }
        do {
            let note = try await APIClient.shared.sendQuickActionEmail(
                messageId: messageId,
                presetId: action.presetId,
                email: email,
                portfolioLinkId: usesPortfolio ? made?.id : nil,
                variantId: preview.variantId
            )
            onSent(note ?? "Emailed to \(agent.name?.nilIfBlank ?? email).")
            dismiss()
        } catch {
            self.error = Self.message(error)
        }
    }

    private static func message(_ error: Error) -> String {
        (error as? APIError)?.errorDescription ?? error.localizedDescription
    }

    static func firstEmail(in text: String) -> String? {
        text.range(of: #"[^\s@<>()\"',;:]+@[^\s@<>()\"',;:]+\.[A-Za-z]{2,}"#, options: .regularExpression)
            .map { String(text[$0]) }
    }
}
