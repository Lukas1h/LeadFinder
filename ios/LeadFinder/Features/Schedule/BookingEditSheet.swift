import SwiftUI

/// Add a booking, or edit / delete an existing one — the web's booking form.
///
/// A new booking here is a job with no tracked listing behind it (a cold call,
/// a referral), so it needs a city. A booking that's tied to a listing takes
/// its address from that listing, so those fields aren't offered.
struct BookingEditSheet: View {
    /// Nil to add a new booking.
    let booking: Booking?
    /// Called after a save (`false`) or a delete (`true`).
    var onDone: (_ deleted: Bool) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var address: String
    @State private var city: String
    @State private var state: String
    @State private var contactName: String
    @State private var contactPhone: String
    @State private var hasDate: Bool
    @State private var jobDate: Date
    @State private var lockbox: String
    @State private var notes: String
    @State private var invoiceNote: String
    @State private var items: [ItemRow]
    @State private var editingHours: String
    @State private var shootingHours: String
    @State private var logisticsHours: String
    @State private var showcase: Bool
    @State private var dateTentative: Bool
    @State private var dropboxFolderLink: String
    @State private var stagingRequests: Bool
    @State private var hidePayOnline: Bool
    @State private var isSaving = false
    @State private var confirmDelete = false
    @State private var error: String?

    private struct ItemRow: Identifiable {
        let id = UUID()
        var description: String
        var amount: String
    }

    init(booking: Booking? = nil, onDone: @escaping (Bool) -> Void) {
        self.booking = booking
        self.onDone = onDone
        _address = State(initialValue: booking?.address ?? "")
        _city = State(initialValue: booking?.city ?? "")
        _state = State(initialValue: booking?.state ?? "OR")
        _contactName = State(initialValue: booking?.contactName ?? "")
        _contactPhone = State(initialValue: booking?.contactPhone ?? "")
        let existing = DateFormatting.parse(booking?.jobDate)
        _hasDate = State(initialValue: booking == nil || existing != nil)
        _jobDate = State(initialValue: existing ?? Self.defaultDate())
        _lockbox = State(initialValue: booking?.lockboxCode ?? "")
        _notes = State(initialValue: booking?.notes ?? "")
        _invoiceNote = State(initialValue: booking?.invoiceNote ?? "")
        _items = State(initialValue: (booking?.lineItems ?? []).map {
            ItemRow(description: $0.description, amount: String($0.amount))
        })
        _editingHours = State(initialValue: Self.text(booking?.editingHours))
        _shootingHours = State(initialValue: Self.text(booking?.shootingHours))
        _logisticsHours = State(initialValue: Self.text(booking?.logisticsHours))
        _showcase = State(initialValue: booking?.isShowcase ?? false)
        _dateTentative = State(initialValue: booking?.dateTentative ?? false)
        _dropboxFolderLink = State(initialValue: booking?.dropboxFolderLink ?? "")
        _stagingRequests = State(initialValue: booking?.stagingRequestsEnabled ?? false)
        _hidePayOnline = State(initialValue: booking?.hidePayOnline ?? false)
    }

    private var hasListing: Bool { booking?.listingId != nil }
    private var isCompleted: Bool { booking?.currentStage == .completed }

    var body: some View {
        NavigationStack {
            Form {
                if !hasListing {
                    Section {
                        TextField("Street address", text: $address)
                            .contentType(.streetAddress)
                        TextField("City", text: $city)
                        TextField("State", text: $state)
                            .autocapitalization(.characters)
                    } header: {
                        SkeuoSectionHeader("Where")
                    }
                    .skeuoRow()
                }

                Section {
                    Toggle("Has a date", isOn: $hasDate.animation())
                        .toggleStyle(.skeuo)
                    if hasDate {
                        DatePicker("Job", selection: $jobDate)
                    }
                    Toggle("Date is tentative", isOn: $dateTentative)
                        .toggleStyle(.skeuo)
                    TextField("Lockbox code", text: $lockbox)
                } header: {
                    SkeuoSectionHeader("When")
                }
                .skeuoRow()

                Section {
                    TextField("Name", text: $contactName)
                        .contentType(.name)
                    TextField("Phone", text: $contactPhone)
                        .keyboard(.phone)
                        .contentType(.phone)
                } header: {
                    SkeuoSectionHeader("Contact")
                } footer: {
                    Text("Matched to an agent by phone number.")
                }
                .skeuoRow()

                Section {
                    ForEach($items) { $item in
                        HStack(spacing: 10) {
                            TextField("Description", text: $item.description)
                            TextField("$", text: $item.amount)
                                .keyboard(.signedNumber)
                                .multilineTextAlignment(.trailing)
                                .frame(width: 80)
                        }
                    }
                    .onDelete { items.remove(atOffsets: $0) }

                    Button {
                        items.append(ItemRow(description: "", amount: ""))
                    } label: {
                        Label("Add line item", systemImage: "plus")
                    }
                    if !items.isEmpty {
                        HStack {
                            Text("Total").foregroundStyle(Theme.secondaryText)
                            Spacer()
                            Text(total.currencyString).fontWeight(.semibold)
                        }
                    }
                } header: {
                    SkeuoSectionHeader("Line items")
                }
                .skeuoRow()

                Section {
                    TextField("Internal notes (never on the invoice)", text: $notes, axis: .vertical)
                        .lineLimit(2...)
                    TextField("Note for the invoice", text: $invoiceNote, axis: .vertical)
                        .lineLimit(2...)
                } header: {
                    SkeuoSectionHeader("Notes")
                }
                .skeuoRow()

                if booking != nil {
                    Section {
                        Toggle("Showcase", isOn: $showcase)
                            .toggleStyle(.skeuo)
                    } footer: {
                        Text("Nice shoot you're happy to show other agents. Cold follow-ups near it offer to share pics from it.")
                    }
                    .skeuoRow()

                    Section {
                        TextField("Dropbox folder link", text: $dropboxFolderLink)
                            .autocapitalization(.never)
                            .autocorrectionDisabled()
                        Toggle("Staging requests", isOn: $stagingRequests)
                            .toggleStyle(.skeuo)
                        Toggle("Hide pay online", isOn: $hidePayOnline)
                            .toggleStyle(.skeuo)
                    } header: {
                        SkeuoSectionHeader("Client gallery")
                    } footer: {
                        Text("Staging requests shows the gallery's \"Request virtual staging\" button. Hide pay online drops \"Pay online\" from the gallery and invoice.")
                    }
                    .skeuoRow()
                }

                if isCompleted {
                    // Drive time and costs come from the job's trips and
                    // expenses now (Time & money on the booking), not here.
                    Section {
                        decimalField("Shooting hours", $shootingHours)
                        decimalField("Editing hours", $editingHours)
                        decimalField("Logistics hours", $logisticsHours)
                    } header: {
                        SkeuoSectionHeader("Hours")
                    } footer: {
                        Text("Driving and costs come from the trip and expenses logged for this job.")
                    }
                    .skeuoRow()
                }

                if let error {
                    Section { Text(error).font(.caption).foregroundStyle(Theme.danger) }
                        .skeuoRow()
                }

                if booking != nil {
                    Section {
                        Button("Delete booking", role: .destructive) { confirmDelete = true }
                    } footer: {
                        Text("Removes the job and its line items.")
                    }
                    .skeuoRow()
                }
            }
            .skeuoList()
            .tint(Theme.accent)
            .navigationTitle(booking == nil ? "New booking" : "Edit booking")
            .titleDisplay(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .fontWeight(.semibold)
                        .disabled(isSaving)
                }
            }
            .confirmationDialog("Delete this booking?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete booking", role: .destructive) { Task { await delete() } }
                Button("Keep it", role: .cancel) {}
            } message: {
                Text("This can't be undone.")
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.background)
    }

    private func decimalField(_ title: String, _ value: Binding<String>) -> some View {
        HStack {
            Text(title)
            Spacer()
            TextField("—", text: value)
                .keyboard(.decimal)
                .multilineTextAlignment(.trailing)
                .frame(width: 90)
        }
    }

    private var total: Int {
        items.reduce(0) { $0 + (Int($1.amount) ?? 0) }
    }

    // MARK: - Actions

    private func save() async {
        if booking == nil, city.nilIfBlank == nil {
            error = "Enter at least a city for a booking with no linked listing"
            return
        }
        isSaving = true
        error = nil
        defer { isSaving = false }

        let edit = APIClient.BookingEdit(
            address: hasListing ? nil : address,
            city: hasListing ? nil : city,
            state: hasListing ? nil : state,
            contactName: contactName,
            contactPhone: contactPhone,
            jobDate: hasDate ? jobDate.formatted(.iso8601) : nil,
            lockboxCode: lockbox,
            notes: notes,
            invoiceNote: invoiceNote,
            lineItems: items
                .filter { $0.description.nilIfBlank != nil }
                .map { .init(description: $0.description, amount: Int($0.amount) ?? 0) },
            editingHours: isCompleted ? Double(editingHours) : nil,
            shootingHours: isCompleted ? Double(shootingHours) : nil,
            logisticsHours: isCompleted ? Double(logisticsHours) : nil,
            showcase: booking != nil ? showcase : nil,
            // Only a change is sent: the server flips tentative ⇄ scheduled.
            dateTentative: booking == nil || dateTentative != (booking?.dateTentative ?? false) ? dateTentative : nil,
            dropboxFolderLink: booking != nil ? dropboxFolderLink : nil,
            stagingRequestsEnabled: booking != nil ? stagingRequests : nil,
            hidePayOnline: booking != nil ? hidePayOnline : nil
        )
        do {
            if let booking {
                try await APIClient.shared.updateBooking(id: booking.id, edit)
            } else {
                try await APIClient.shared.createBooking(edit)
            }
            onDone(false)
            dismiss()
        } catch {
            self.error = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func delete() async {
        guard let booking else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            try await APIClient.shared.deleteBooking(id: booking.id)
            onDone(true)
            dismiss()
        } catch {
            self.error = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
    }

    // MARK: - Helpers

    private static func text(_ value: Double?) -> String {
        guard let value else { return "" }
        return value == value.rounded() ? String(Int(value)) : String(value)
    }

    /// Tomorrow at 10, a sensible start for a new job.
    private static func defaultDate() -> Date {
        let calendar = Calendar.current
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: Date()) ?? Date()
        return calendar.date(bySettingHour: 10, minute: 0, second: 0, of: tomorrow) ?? tomorrow
    }
}
