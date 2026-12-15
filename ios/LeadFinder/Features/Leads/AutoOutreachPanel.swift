import SwiftUI

/// What the Leads tab shows for a market whose cold texts go out on their own
/// (an iMessage line with automation): today's count against the cap, what
/// happens next, the switch, and the leads in line. No contact buttons — the
/// line's Mac does the texting.
struct AutoOutreachPanel: View {
    let market: String
    let marketLabel: String
    /// Shown under the queue in the same scroll (LeadsView's "Newly licensed"
    /// section, texted by hand). Brings its own 16pt side padding.
    var footer: AnyView? = nil
    /// Extra work on pull-to-refresh, alongside the status refresh.
    var onRefresh: (() async -> Void)? = nil

    @Environment(AppState.self) private var appState
    @State private var confirmingOn = false
    @State private var working = false

    private var store: AutoOutreachStore { appState.autoOutreach }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if let status = store.status(for: market) {
                    ErrorBanner(message: store.errors[market]) {
                        Task { await store.refresh(market: market) }
                    }
                    if let reason = status.line?.pausedReason?.nilIfBlank {
                        pausedBanner(reason)
                    } else if let held = status.held {
                        heldBanner(held)
                    }
                    headerCard(status)
                    queue(status.queue)
                }
                if let footer {
                    // The footer pads itself; undo the stack's own inset.
                    VStack(alignment: .leading, spacing: 14) { footer }
                        .padding(.horizontal, -16)
                        .padding(.top, 8)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .refreshable {
            await store.refresh(market: market)
            await onRefresh?()
        }
        .skeuoBackground()
        .alert("Turn on automatic texting?", isPresented: $confirmingOn) {
            Button("Cancel", role: .cancel) {}
            Button("Turn on") { setAutoSend(true) }
        } message: {
            Text(confirmMessage)
        }
    }

    private var confirmMessage: String {
        let status = store.status(for: market)
        let phone = status?.line.map { formattedHandle($0.phone) } ?? "this line"
        let cap = status?.cap.map(String.init) ?? "a set number of"
        return "Start texting cold \(marketLabel) agents from \(phone) automatically? Up to \(cap) a day, Mon–Fri 9–5."
    }

    private func setAutoSend(_ on: Bool) {
        working = true
        Task {
            await store.refresh(market: market)
            await store.setAutoSend(on: on)
            working = false
        }
    }

    // MARK: - Header

    private func headerCard(_ status: AutoOutreachStatus) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 8) {
                SkeuoStat(
                    "Texts sent today",
                    value: "\(status.sentToday)",
                    suffix: status.cap.map { "of \($0)" }
                )
                if let progress = status.progress {
                    GeometryReader { proxy in
                        ZStack(alignment: .leading) {
                            Capsule().fill(Theme.cardRaised)
                            Capsule().fill(Theme.primaryText)
                                .frame(width: max(0, proxy.size.width * progress))
                        }
                    }
                    .frame(height: 4)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .skeuoWell(padding: 14)

            AutoOutreachStatusLine(status: status)

            if let health = status.health, status.held == nil {
                Text("\(health.observed) \(health.observed == 1 ? "reply" : "replies") · ~\(Int(health.expected.rounded())) expected")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Theme.tertiaryText)
            }

            if let line = status.line {
                lineRow(line)
                SkeuoDivider()
                Toggle(isOn: Binding(
                    get: { line.autoSend },
                    set: { on in
                        if on { confirmingOn = true } else { setAutoSend(false) }
                    }
                )) {
                    Text("Automatic texting")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.primaryText)
                }
                .toggleStyle(.skeuo)
                .disabled(working)
            }
        }
        .card(padding: 14)
    }

    private func lineRow(_ line: AutoOutreachStatus.Line) -> some View {
        HStack(spacing: 6) {
            StatusLight(line.online ? .ok : .off, size: 8)
            Text(formattedHandle(line.phone))
                .font(.footnote.weight(.medium).monospacedDigit())
                .foregroundStyle(Theme.secondaryText)
            if !line.online {
                Text(offlineText(line))
                    .font(.footnote)
                    .foregroundStyle(Theme.tertiaryText)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
    }

    private func offlineText(_ line: AutoOutreachStatus.Line) -> String {
        let seen = DateFormatting.relative(line.lastSeenAt)
        return seen.isEmpty ? "· Mac offline" : "· Mac offline · last seen \(seen)"
    }

    private func pausedBanner(_ reason: String) -> some View {
        HStack(spacing: 10) {
            StatusLight(.attention)
            VStack(alignment: .leading, spacing: 1) {
                Text("Paused")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.primaryText)
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("Resume") {
                working = true
                Task {
                    await store.refresh(market: market)
                    await store.resume()
                    working = false
                }
            }
            .buttonStyle(.skeuo(compact: true))
            .disabled(working)
        }
        .skeuoWell(padding: 12)
    }

    /// Stopped early for the day (e.g. replies running well under what's
    /// expected); it picks up again on its own at `until`.
    private func heldBanner(_ held: AutoOutreachStatus.Held) -> some View {
        HStack(spacing: 10) {
            StatusLight(.attention)
            VStack(alignment: .leading, spacing: 1) {
                Text("Stopped for today")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.primaryText)
                Text(held.reason)
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Resumes \(held.until.formatted(.dateTime.weekday(.wide).hour().minute()))")
                    .font(.caption)
                    .foregroundStyle(Theme.tertiaryText)
            }
            Spacer(minLength: 0)
            Button("Keep sending") {
                working = true
                Task {
                    await store.refresh(market: market)
                    await store.keepSending()
                    working = false
                }
            }
            .buttonStyle(.skeuo(compact: true))
            .disabled(working)
        }
        .skeuoWell(padding: 12)
    }

    // MARK: - Queue

    @ViewBuilder
    private func queue(_ entries: [AutoOutreachStatus.QueueEntry]) -> some View {
        HStack(spacing: 6) {
            SkeuoSectionHeader("Queue")
            Text("\(entries.count)")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.tertiaryText)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(RecessedWell(shape: Capsule()))
            Spacer(minLength: 0)
        }
        .padding(.top, 6)

        if entries.isEmpty {
            EmptyStateView(icon: "tray", title: "Nothing in line", message: "No lead fits the automation right now.")
        } else {
            VStack(spacing: 0) {
                ForEach(Array(entries.enumerated()), id: \.element.id) { offset, entry in
                    if offset > 0 { SkeuoDivider().padding(.leading, 84) }
                    QueueRow(number: offset + 1, entry: entry).equatable()
                }
            }
            .card(padding: 0)
        }
    }
}

/// The live "next text in …" line. Its own view so TimelineView's one-second
/// tick only re-evaluates this label and the dot-matrix readout, never the
/// header card or the queue around it.
private struct AutoOutreachStatusLine: View {
    let status: AutoOutreachStatus

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let line = status.statusLine(now: context.date)
            HStack(spacing: 8) {
                StatusLight(lightState)
                if line.hasPrefix("Next text in ") {
                    Text("Next text in")
                        .font(.subheadline.weight(.medium).monospacedDigit())
                        .foregroundStyle(Theme.primaryText)
                    DotMatrixText(String(line.dropFirst("Next text in ".count)), size: 22)
                        .dotMatrixPanel(padding: 8)
                } else {
                    Text(line)
                        .font(.subheadline.weight(.medium).monospacedDigit())
                        .foregroundStyle(Theme.primaryText)
                }
            }
        }
    }

    private var lightState: StatusLight.State {
        if status.line?.pausedReason?.nilIfBlank != nil || status.phase == .paused || status.held != nil { return .attention }
        if status.line == nil || status.line?.autoSend == false || status.phase == .off || status.phase == nil { return .off }
        switch status.phase {
        case .due: return .ok
        case .waitingGap: return .attention
        default: return .off
        }
    }
}

private struct QueueRow: View, @MainActor Equatable {
    let number: Int
    let entry: AutoOutreachStatus.QueueEntry

    var body: some View {
        HStack(spacing: 10) {
            Text("\(number)")
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(Theme.tertiaryText)
                .frame(width: 20, alignment: .trailing)
            thumbnail
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.displayName)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            BadgeChip(text: entry.badge, tint: badgeTint)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private var thumbnail: some View {
        if let photo = entry.photo?.nilIfBlank, !entry.isNewAgent {
            RemoteImage(photo: photo, size: .card)
                .frame(width: 44, height: 44)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        } else {
            InitialsCircle(name: entry.displayName, size: 44)
        }
    }

    private var detail: String {
        if entry.isNewAgent { return "Newly licensed" }
        return [entry.addressLine.nilIfBlank, entry.priceLine].compactMap { $0 }.joined(separator: " · ")
    }

    private var badgeTint: Color {
        switch entry.badge {
        case "Photo": Theme.emerald
        case "Video": Theme.violet
        case "Backup": Theme.slate
        case "Near shoot": Theme.sky
        case "New agent": Theme.amber
        default: Theme.secondaryText
        }
    }
}
