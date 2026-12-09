import SwiftUI

/// What the conversation's quick-action sheet opens on: the full list, or
/// straight to one action's confirm step (from the suggestion card).
enum QuickActionSheetRoute: Identifiable {
    case list
    case confirm(presetId: String, email: String?)
    /// An address tapped in a message: the email actions, each confirming to it.
    case emailTo(email: String)

    var id: String {
        switch self {
        case .list: return "list"
        case let .emailTo(email): return "email-\(email)"
        case let .confirm(presetId, _): return "confirm-\(presetId)"
        }
    }
}

/// The thread's quick actions, each pushing to its confirm step. Nothing is
/// sent from the list.
struct QuickActionsSheet: View {
    let thread: InboxThread
    let route: QuickActionSheetRoute
    let onSent: (String) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                switch route {
                case .list:
                    if thread.quickActions.isEmpty {
                        EmptyStateView(
                            icon: "bolt.slash",
                            title: "No quick actions yet",
                            message: "Quick actions appear once something templated has been sent to this agent."
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.background)
                        .navigationTitle("Quick actions")
                        .titleDisplay(.inline)
                    } else {
                        list(thread.quickActions, title: "Quick actions", email: nil)
                    }
                case let .emailTo(email):
                    let actions = thread.quickActions.filter(\.isEmail)
                    if actions.isEmpty {
                        EmptyStateView(icon: "envelope.badge", title: "No email quick actions yet")
                    } else {
                        list(actions, title: email, email: email)
                    }
                case let .confirm(presetId, email):
                    if let action = thread.quickActions.first(where: { $0.presetId == presetId }) {
                        QuickActionConfirmView(thread: thread, action: action, suggestedEmail: email, onSent: onSent)
                    } else {
                        EmptyStateView(icon: "bolt.slash", title: "That action isn't available anymore")
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        #if os(iOS)
        .presentationDetents([.medium, .large])
        #else
        .frame(minWidth: 420, minHeight: 460)
        #endif
        .tint(Theme.accent)
    }

    /// Each action pushes its confirm step; nothing is sent from the list.
    /// `email` (a tapped address) overrides the suggestion's address.
    private func list(_ actions: [ThreadQuickAction], title: String, email: String?) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(Array(actions.enumerated()), id: \.element.id) { offset, action in
                    if offset > 0 { Divider().overlay(Theme.hairline).padding(.leading, 12) }
                    NavigationLink {
                        QuickActionConfirmView(
                            thread: thread,
                            action: action,
                            suggestedEmail: email ?? suggestedEmail(for: action),
                            onSent: onSent
                        )
                    } label: {
                        row(action)
                    }
                    .buttonStyle(.plain)
                }
            }
            .card(padding: 0)
            .padding(16)
        }
        .background(Theme.background)
        .navigationTitle(title)
        .titleDisplay(.inline)
    }

    /// The address the suggestion found, when the suggestion points at this action.
    private func suggestedEmail(for action: ThreadQuickAction) -> String? {
        guard let suggestion = thread.suggestion,
              suggestion.resolvedPresetId(in: thread.quickActions) == action.presetId
        else { return nil }
        return suggestion.action?.email?.nilIfBlank
    }

    private func row(_ action: ThreadQuickAction) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(action.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                        .lineLimit(1)
                    channelTag(action)
                }
                if !action.attachments.isEmpty {
                    Label(action.attachments.joined(separator: ", "), systemImage: "paperclip")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .font(.caption.weight(.bold))
                .foregroundStyle(Theme.tertiaryText)
                .padding(.top, 3)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 11)
        .contentShape(Rectangle())
    }
}

func channelTag(_ action: ThreadQuickAction) -> some View {
    BadgeChip(
        text: action.isEmail ? "Email" : "Text",
        tint: action.isEmail ? Theme.sky : Theme.accent,
        icon: action.isEmail ? "envelope.fill" : "message.fill"
    )
}

/// Exactly what goes out, and the one button that sends it.
struct QuickActionConfirmView: View {
    let thread: InboxThread
    let action: ThreadQuickAction
    let suggestedEmail: String?
    let onSent: (String) -> Void

    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    @State private var to: String

    init(thread: InboxThread, action: ThreadQuickAction, suggestedEmail: String?, onSent: @escaping (String) -> Void) {
        self.thread = thread
        self.action = action
        self.suggestedEmail = suggestedEmail
        self.onSent = onSent
        // The address in their reply, else the one on file.
        _to = State(initialValue: suggestedEmail ?? thread.agent?.email?.nilIfBlank ?? "")
    }

    private var store: InboxStore { appState.inbox }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 6) {
                    Text(action.name)
                        .font(.headline)
                        .foregroundStyle(Theme.primaryText)
                    channelTag(action)
                }

                if action.isEmail { emailFields }

                VStack(alignment: .leading, spacing: 6) {
                    sectionLabel(action.isEmail ? "Body" : "Text")
                    Text(action.text)
                        .font(.body)
                        .foregroundStyle(Theme.primaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .card()
                }

                if !action.attachments.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        sectionLabel("Files")
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(action.attachments, id: \.self) { name in
                                Label(name, systemImage: "paperclip")
                                    .font(.subheadline)
                                    .foregroundStyle(Theme.secondaryText)
                                    .lineLimit(1)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .card()
                    }
                }

                notice

                if let error = store.threadError {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(Theme.danger)
                }

                Button(action: send) {
                    HStack(spacing: 8) {
                        if store.isSendingQuickAction { ProgressView().tint(Theme.background) }
                        Text(action.isEmail ? "Send email" : "Send text")
                            .font(.headline)
                    }
                    .foregroundStyle(Theme.background)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(
                        store.isSendingQuickAction ? Theme.tertiaryText : Theme.accent,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
                .disabled(store.isSendingQuickAction)
            }
            .padding(16)
        }
        .background(Theme.background)
        .navigationTitle("Confirm")
        .titleDisplay(.inline)
    }

    private var emailFields: some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionLabel("To")
            TextField("Address on file", text: $to)
                .keyboard(.email)
                .contentType(.email)
                .autocapitalization(.never)
                .autocorrectionDisabled()
                .foregroundStyle(Theme.primaryText)
                .card()
            if let subject = action.subject?.nilIfBlank {
                sectionLabel("Subject").padding(.top, 6)
                Text(subject)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.primaryText)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
            }
        }
    }

    private var notice: some View {
        let text = action.isEmail
            ? "Sends a real email"
            : "Sends from \(formattedHandle(thread.linePhone)) in this conversation"
        return Label(text, systemImage: action.isEmail ? "exclamationmark.triangle.fill" : "antenna.radiowaves.left.and.right")
            .font(.caption.weight(.medium))
            .foregroundStyle(action.isEmail ? Theme.warning : Theme.secondaryText)
    }

    private func sectionLabel(_ text: String) -> some View {
        Text(text.uppercased())
            .font(.caption2.weight(.semibold))
            .foregroundStyle(Theme.tertiaryText)
    }

    private func send() {
        let email = action.isEmail ? to.trimmingCharacters(in: .whitespacesAndNewlines).nilIfBlank : nil
        Task {
            if await store.sendQuickAction(presetId: action.presetId, email: email) {
                let note = store.lastQuickAction?.note?.nilIfBlank
                    ?? (action.isEmail ? "Email sent" : "Text queued")
                onSent(note)
                dismiss()
            }
        }
    }
}
