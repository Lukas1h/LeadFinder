#if os(iOS)

import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The compose sheet for a number a LeadFinder line already talks to: looks
/// like the Messages composer, but the text goes out from that line (its Mac
/// bridge) so it lands in the existing conversation instead of on the phone.
///
/// Nothing is sent until the user taps Send. `.sent` is reported only once the
/// server accepted the text; the caller books it, as after the Messages sheet
/// (`callerRecords: true`).
struct LeadFinderComposeSheet: View {
    let route: ConversationRoute
    let lineId: String
    let handle: String
    /// Called once, after the sheet is fully dismissed.
    let finish: (MessageComposer.Outcome) -> Void
    /// "Send from my iPhone instead": close this and open the system composer
    /// with the current texts and files.
    let fallback: (_ messages: [String], _ attachments: [MessageComposer.Attachment]) -> Void

    /// One editable text per message. The first is the message; the rest go
    /// right after it in the same send.
    private struct Draft: Identifiable {
        let id = UUID()
        var text: String
    }

    @State private var drafts: [Draft]
    @State private var files: [File]
    @State private var thread: InboxThread?
    @State private var loadError: String?
    @State private var isSending = false
    @State private var sendError: String?
    @State private var tooLarge = false
    @FocusState private var focused: Bool

    struct File: Identifiable {
        let id = UUID()
        let attachment: MessageComposer.Attachment
        let thumbnail: UIImage?
    }

    init(
        route: ConversationRoute,
        lineId: String,
        handle: String,
        messages: [String],
        attachments: [MessageComposer.Attachment],
        finish: @escaping (MessageComposer.Outcome) -> Void,
        fallback: @escaping ([String], [MessageComposer.Attachment]) -> Void
    ) {
        self.route = route
        self.lineId = lineId
        self.handle = handle
        self.finish = finish
        self.fallback = fallback
        _drafts = State(initialValue: messages.map { Draft(text: $0) })
        _files = State(initialValue: attachments.map { attachment in
            let isImage = UTType(attachment.typeIdentifier)?.conforms(to: .image) ?? false
            return File(
                attachment: attachment,
                thumbnail: isImage ? UIImage(downsampled: attachment.data, maxPixel: 160) : nil
            )
        })
    }

    /// The texts as they will go: trimmed, blanks dropped, in order.
    private var parts: [String] {
        drafts.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    private var recipientName: String {
        thread?.agent?.name?.nilIfBlank ?? formattedHandle(handle)
    }

    private var lineLabel: String {
        (route.linePhone ?? thread?.linePhone).map(formattedHandle) ?? "your LeadFinder line"
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header
                Divider().overlay(Theme.hairline)
                history
            }
            .background(Theme.background)
            .safeAreaInset(edge: .bottom, spacing: 0) { composer }
            .navigationTitle("New Message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { finish(.cancelled) }
                        .disabled(isSending)
                }
            }
            .toolbarBackground(Theme.card, for: .navigationBar)
            .alert("Files are too large to send through LeadFinder", isPresented: $tooLarge) {
                Button("Send from my iPhone instead") {
                    fallback(parts, files.map(\.attachment))
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Remove some files, or send this one from the phone's Messages app.")
            }
            .alert(
                "Couldn't send",
                isPresented: Binding(get: { sendError != nil }, set: { if !$0 { sendError = nil } })
            ) {
                Button("Retry") { send() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(sendError ?? "")
            }
        }
        .preferredColorScheme(.dark)
        .tint(Theme.accent)
        .task { await load() }
    }

    // MARK: - To / From

    private var header: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("To:").foregroundStyle(Theme.tertiaryText)
                Text(recipientName)
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1)
                if thread?.agent?.name?.nilIfBlank != nil {
                    Text(formattedHandle(handle))
                        .foregroundStyle(Theme.tertiaryText)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .font(.subheadline)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            Divider().overlay(Theme.hairline).padding(.leading, 16)
            HStack(spacing: 6) {
                Image(systemName: "antenna.radiowaves.left.and.right")
                    .font(.caption)
                    .foregroundStyle(Theme.accent)
                Text("from \(lineLabel)")
                    .foregroundStyle(Theme.secondaryText)
                Spacer(minLength: 0)
            }
            .font(.footnote)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(Theme.card)
    }

    // MARK: - Existing conversation

    @ViewBuilder
    private var history: some View {
        if let thread {
            ScrollView {
                LazyVStack(spacing: 0) {
                    let bubbles = thread.messages
                    ForEach(Array(bubbles.enumerated()), id: \.element.id) { index, bubble in
                        let previous = index > 0 ? bubbles[index - 1] : nil
                        BubbleView(
                            bubble: bubble,
                            tightTop: previous.map { $0.direction == bubble.direction } ?? false
                        )
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
        } else if let loadError {
            VStack(spacing: 6) {
                Spacer()
                Text("Couldn't load the conversation")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.secondaryText)
                Text(loadError)
                    .font(.caption)
                    .foregroundStyle(Theme.tertiaryText)
                    .multilineTextAlignment(.center)
                Button("Retry") { Task { await load() } }
                    .font(.caption.weight(.semibold))
                Spacer()
            }
            .padding(.horizontal, 24)
            .frame(maxWidth: .infinity)
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func load() async {
        loadError = nil
        do {
            thread = try await APIClient.shared.inboxThread(line: lineId, handle: handle)
        } catch let apiError as APIError {
            loadError = apiError.errorDescription
        } catch {
            loadError = error.localizedDescription
        }
    }

    // MARK: - Composer

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !files.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(files) { file in chip(file) }
                    }
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach($drafts) { $draft in
                    HStack(alignment: .bottom, spacing: 8) {
                        TextField("Text message", text: $draft.text, axis: .vertical)
                            .font(.body)
                            .foregroundStyle(Theme.primaryText)
                            .lineLimit(1...10)
                            .focused($focused)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(Theme.card, in: RoundedRectangle(cornerRadius: 19, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 19, style: .continuous)
                                    .strokeBorder(Theme.border, lineWidth: 0.5)
                            )
                        if drafts.first?.id != draft.id {
                            Button {
                                drafts.removeAll { $0.id == draft.id }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 18))
                                    .foregroundStyle(Theme.tertiaryText)
                            }
                            .buttonStyle(.plain)
                            .disabled(isSending)
                            .accessibilityLabel("Remove message")
                            .padding(.bottom, 10)
                        }
                        if drafts.last?.id == draft.id {
                            sendButton
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private var sendButton: some View {
        Button(action: send) {
            Group {
                if isSending {
                    ProgressView().tint(Theme.background)
                } else {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 15, weight: .bold))
                }
            }
            .foregroundStyle(Theme.background)
            .frame(width: 34, height: 34)
            .background(parts.isEmpty || isSending ? Theme.tertiaryText : Theme.accent, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(parts.isEmpty || isSending)
        .accessibilityLabel("Send")
        .padding(.bottom, 1)
    }

    private func chip(_ file: File) -> some View {
        HStack(spacing: 6) {
            if let thumbnail = file.thumbnail {
                Image(uiImage: thumbnail)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 28, height: 28)
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            } else {
                Image(systemName: "doc.fill")
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                    .frame(width: 28, height: 28)
                    .background(Theme.cardRaised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            Text(file.attachment.filename)
                .font(.caption)
                .foregroundStyle(Theme.primaryText)
                .lineLimit(1)
                .frame(maxWidth: 140, alignment: .leading)
            Button {
                files.removeAll { $0.id == file.id }
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(Theme.tertiaryText)
            }
            .buttonStyle(.plain)
            .disabled(isSending)
            .accessibilityLabel("Remove \(file.attachment.filename)")
        }
        .padding(4)
        .padding(.trailing, 4)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.border, lineWidth: 0.5))
    }

    private func send() {
        let texts = parts
        guard !texts.isEmpty, !isSending else { return }
        guard let uploads = ConversationRouter.prepareAttachments(files.map(\.attachment)) else {
            tooLarge = true
            return
        }
        isSending = true
        Task {
            defer { isSending = false }
            do {
                try await APIClient.shared.sendInboxText(
                    line: lineId,
                    handle: handle,
                    parts: texts,
                    attachments: uploads,
                    callerRecords: true
                )
                finish(.sent)
            } catch let apiError as APIError {
                sendError = apiError.errorDescription ?? "The text wasn't sent."
            } catch {
                sendError = error.localizedDescription
            }
        }
    }
}

// MARK: - Presenting

/// Puts `LeadFinderComposeSheet` on screen from UIKit (like the Messages
/// composer) and reports the outcome only after it has fully gone, so a
/// template's next text can be presented straight away.
@MainActor
enum LeadFinderComposePresenter {
    /// False when there was nothing to present from; the caller falls back.
    static func present(
        route: ConversationRoute,
        lineId: String,
        handle: String,
        recipients: [String],
        messages: [String],
        attachments: [MessageComposer.Attachment],
        onFinish: @escaping (MessageComposer.Outcome) -> Void
    ) -> Bool {
        guard let top = topViewController() else { return false }
        let box = ControllerBox()
        var done = false
        let sheet = LeadFinderComposeSheet(
            route: route,
            lineId: lineId,
            handle: handle,
            messages: messages,
            attachments: attachments,
            finish: { outcome in
                guard !done else { return }
                done = true
                if outcome == .sent { ConversationRouter.remember(route, for: handle) }
                if let controller = box.controller {
                    controller.dismiss(animated: true) { onFinish(outcome) }
                } else {
                    onFinish(outcome)
                }
            },
            fallback: { texts, files in
                guard !done else { return }
                done = true
                let open = {
                    MessageComposerIOS.present(recipients: recipients, messages: texts, attachments: files, onFinish: onFinish)
                }
                if let controller = box.controller {
                    controller.dismiss(animated: true) { open() }
                } else {
                    open()
                }
            }
        )
        let controller = UIHostingController(rootView: sheet)
        controller.modalPresentationStyle = .pageSheet
        // Swiping away would skip `onFinish`; Cancel is the way out.
        controller.isModalInPresentation = true
        box.controller = controller
        top.present(controller, animated: true)
        return true
    }

    private final class ControllerBox {
        weak var controller: UIViewController?
    }

    private static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        var top = scene?.keyWindow?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}

#endif
