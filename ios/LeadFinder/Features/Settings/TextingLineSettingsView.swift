import SwiftUI

/// Per-device texting line: which number(s) this phone sends from and which
/// markets it texts. Stored on the device via `TextingLine` (never synced).
struct TextingLineSettingsView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @AppStorage(TextingLine.numbersKey) private var numbers = ""
    @AppStorage(TextingLine.marketsKey) private var markets = ""

    private static let fallback: [(key: String, label: String)] = [
        ("local", "Local"), ("regional", "Regional"), ("portland", "Portland"),
        ("central_coast", "Coast"), ("sacramento", "Sacramento"),
    ]

    /// Known markets, plus any stored key not among them so it can be unticked.
    private var rows: [(key: String, label: String)] {
        var list: [(key: String, label: String)] = appState.leadMarkets.isEmpty
            ? Self.fallback
            : appState.leadMarkets.map { ($0.key, $0.label) }
        let known = Set(list.map(\.key))
        for key in picked.subtracting(known).sorted() { list.append((key, key)) }
        return list
    }

    private var picked: Set<String> { TextingLine.parse(markets) }

    private func toggle(_ key: String) {
        var set = picked
        if set.contains(key) { set.remove(key) } else { set.insert(key) }
        markets = TextingLine.encode(set)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("541-555-0100, 971-555-0100", text: $numbers)
                        .keyboard(.signedNumber)
                        .autocorrectionDisabled()
                } header: {
                    Text("This phone texts from")
                } footer: {
                    Text("Shown in the warning when you text an agent outside this phone's markets.")
                }
                .listRowBackground(Theme.card)

                Section {
                    ForEach(rows, id: \.key) { market in
                        Button { toggle(market.key) } label: {
                            HStack {
                                Text(market.label).foregroundStyle(Theme.primaryText)
                                Spacer()
                                if picked.contains(market.key) {
                                    Image(systemName: "checkmark")
                                        .fontWeight(.semibold)
                                        .foregroundStyle(Theme.accent)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } header: {
                    Text("Markets")
                } footer: {
                    Text("Only these markets show on Leads, and texting an agent in another market asks first. None picked = every market, no warnings.")
                }
                .listRowBackground(Theme.card)

                Section("Presets") {
                    Button("Sacramento phone") { markets = TextingLine.encode(["sacramento"]) }
                    Button("Oregon phone") {
                        markets = TextingLine.encode(Set(rows.map(\.key)).subtracting(["sacramento"]))
                    }
                    if !picked.isEmpty {
                        Button("Clear (every market)", role: .destructive) { markets = "" }
                    }
                }
                .listRowBackground(Theme.card)
            }
            .scrollContentBackground(.hidden)
            .background(Theme.background)
            .tint(Theme.accent)
            .navigationTitle("Texting line")
            .titleDisplay(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.background)
    }
}
