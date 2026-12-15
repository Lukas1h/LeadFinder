#if DEBUG
import SwiftUI

/// Every piece of the skeuomorphic look on one screen: the reference the style
/// guide points at, and what the Mac app renders with `-skeuo-gallery`
/// (`-snapshot /tmp/x.png` to save it). Debug builds only.
struct SkeuoGallery: View {
    @State private var sent = 23
    @State private var autoSend = true
    @State private var segment = 0
    @State private var note = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                header
                statStrip
                lineCard
                controls
                listSample
                DotMatrixTicker(items: ["Sacramento · sending · 23 of 40 sent", "3 replies today", "Portland · paused"])
                    .dotMatrixPanel(padding: 6)
            }
            .padding(20)
        }
        .skeuoBackground()
        .task {
            // Tick a number so the flip animation shows up in a live preview.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                sent = sent >= 40 ? 23 : sent + 1
            }
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 16) {
            DotMatrixText("7:06", size: 40).dotMatrixPanel()
            VStack(alignment: .leading, spacing: 2) {
                Text("Monday").font(.title2.weight(.semibold)).embossed()
                Text("December 14").font(.title3).foregroundStyle(Skeuo.inkSecondary)
            }
            Spacer()
        }
    }

    private var statStrip: some View {
        HStack(spacing: 22) {
            SkeuoStat("Sent today", value: "\(sent)", suffix: "of 40")
            SkeuoStat("Replies", value: "3")
            SkeuoStat("7-day rate", value: "13", suffix: "%")
        }
        .skeuoWell(padding: 14)
    }

    private var lineCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Sacramento").font(.title3.weight(.semibold)).embossed()
                    Text("(916) 820-4640").font(.subheadline).foregroundStyle(Skeuo.inkTertiary)
                }
                Spacer()
                DotMatrixText("4:12", size: 22).dotMatrixPanel(padding: 8)
            }
            Label { Text("Sending").foregroundStyle(Skeuo.ink) } icon: { StatusLight(.ok) }
            HStack(spacing: 6) {
                BadgeChip(text: "New", tint: Theme.emerald)
                BadgeChip(text: "Price cut", tint: Theme.orange)
                BadgeChip(text: "Warm", tint: Theme.rose, filled: true)
                BadgeChip(text: "Class D airspace", tint: Theme.amber, icon: "exclamationmark.triangle.fill")
            }
        }
        .card(padding: 14)
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Controls").skeuoLabel()
            HStack(spacing: 10) {
                Button("Book shoot") {}.buttonStyle(.skeuo(prominent: true))
                Button("Later") {}.buttonStyle(.skeuo)
                Button("Delete", role: .destructive) {}.buttonStyle(.skeuo)
                Button("Home") {}.buttonStyle(.skeuo(compact: true))
            }
            Toggle("Auto send", isOn: $autoSend).toggleStyle(.skeuo).foregroundStyle(Skeuo.ink)
            Picker("View", selection: $segment) {
                Text("Today").tag(0)
                Text("Week").tag(1)
                Text("Month").tag(2)
            }
            .pickerStyle(.segmented)
            TextField("Note to self", text: $note).textFieldStyle(.skeuo)
            SkeuoDivider()
            HStack(spacing: 14) {
                Label { Text("OK") } icon: { StatusLight(.ok) }
                Label { Text("Look") } icon: { StatusLight(.attention) }
                Label { Text("Broken") } icon: { StatusLight(.error) }
                Label { Text("Idle") } icon: { StatusLight(.off) }
            }
            .foregroundStyle(Skeuo.inkSecondary)
        }
        .card(padding: 14)
    }

    private var listSample: some View {
        VStack(alignment: .leading, spacing: 0) {
            SkeuoSectionHeader("Recent replies").padding(.bottom, 6)
            VStack(spacing: 0) {
                ForEach(["Nicolette R. · “Sure”", "Magdalena G. · “I already paid…”", "Antoinette M. · “Thank you”"], id: \.self) { row in
                    HStack {
                        Text(row).foregroundStyle(Skeuo.ink)
                        Spacer()
                        Image(systemName: "chevron.right").foregroundStyle(Skeuo.inkTertiary)
                    }
                    .padding(12)
                    if row != "Antoinette M. · “Thank you”" { SkeuoDivider() }
                }
            }
            .background(RaisedPanel(shape: RoundedRectangle(cornerRadius: 10, style: .continuous)))
        }
    }
}

#Preview { SkeuoGallery().preferredColorScheme(.dark) }
#endif
