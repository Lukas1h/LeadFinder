import SwiftUI

// The read-only Finances tabs: Overview, Jobs and Taxes, laid out as the web's
// src/app/finances pages. Numbers are the server's, shown as they come.

private let twoColumns = [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)]

/// A headline total: a flip-number stat with its context line underneath.
/// Equatable so an unchanged tile skips its SkeuoStat/FlipTile subtree when
/// the parent re-evaluates.
struct HeadlineStat: View, Equatable {
    let label: String
    let value: String
    let sub: String
    var size: CGFloat = 22

    init(_ label: String, _ value: String, _ sub: String, size: CGFloat = 22) {
        self.label = label
        self.value = value
        self.sub = sub
        self.size = size
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SkeuoStat(label, value: value, size: size)
            Text(sub)
                .font(.caption2)
                .foregroundStyle(Theme.tertiaryText)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A card with a title over a grid of headline stats, the web's Card + Stat grid.
private struct StatCard<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.subheadline.weight(.medium))
                .embossed()
            LazyVGrid(columns: twoColumns, spacing: 14) { content }
                .skeuoWell(padding: 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 14)
    }
}

private func footnote(_ text: String) -> some View {
    Text(text)
        .font(.caption)
        .foregroundStyle(Theme.tertiaryText)
        .fixedSize(horizontal: false, vertical: true)
}

private func mpgText(_ value: Double) -> String {
    value.formatted(.number.precision(.fractionLength(0...1)))
}

// MARK: - Overview

/// This month and this year, month by month, and where the money went.
struct FinanceOverviewTab: View {
    let report: FinanceOverview
    var shooters: ShooterSummary?
    @State private var monthsCache = DerivedCache<[FinanceOverview.Month], [FinanceOverview.Month]>()

    var body: some View {
        let month = report.thisMonth
        let year = report.yearToDate

        VStack(alignment: .leading, spacing: 14) {
            StatCard(title: "\(FinanceFormat.monthLabel(report.month, withYear: false)) so far") {
                HeadlineStat("Revenue", FinanceFormat.dollars(month.revenue), "\(month.jobs) jobs").equatable()
                HeadlineStat("Costs", FinanceFormat.dollars(month.costs), "\(FinanceFormat.dollars(month.gas)) of it gas").equatable()
                HeadlineStat("Real profit", FinanceFormat.dollars(month.profit), "revenue − gas − expenses").equatable()
                HeadlineStat("Per hour", FinanceFormat.perHour(month.perHour), "\(Int(month.hours.rounded())) h worked").equatable()
            }

            StatCard(title: "\(String(report.year)) so far") {
                HeadlineStat("Revenue", FinanceFormat.dollars(year.revenue), "\(year.jobs) jobs").equatable()
                HeadlineStat("Costs", FinanceFormat.dollars(year.costs), "\(FinanceFormat.dollars(year.gas)) of it gas").equatable()
                HeadlineStat("Real profit", FinanceFormat.dollars(year.profit), year.perHour.map { FinanceFormat.perHour($0) } ?? "").equatable()
                HeadlineStat("Tax on it (est.)", FinanceFormat.dollars(report.yearTaxOwed), "set aside, see Taxes").equatable()
            }

            if let shooters, !shooters.owed.isEmpty || !shooters.byShooter.isEmpty {
                ShootersCard(summary: shooters)
            }

            months

            footnote("Gas is business miles at \(mpgText(report.mpg)) mpg and the latest fill-up's price, not the gas receipts (those also cover personal driving). Yearly subscriptions are spread over their 12 months. Deductions are the mileage deduction plus deductible expenses as paid.")

            if !report.spend.isEmpty { spend }
        }
    }

    private var months: some View {
        let allMonths = report.months
        let shown = monthsCache.value(for: allMonths) {
            allMonths.filter { $0.revenue != 0 || $0.costs != 0 }
        }
        return VStack(alignment: .leading, spacing: 0) {
            Text("By month")
                .font(.subheadline.weight(.medium))
                .embossed()
                .padding(.bottom, 8)
            ForEach(Array(shown.enumerated()), id: \.element.id) { index, m in
                if index > 0 { Divider().overlay(Theme.hairline) }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(FinanceFormat.monthLabel(m.month))
                            .font(.subheadline)
                            .foregroundStyle(Theme.primaryText)
                        Spacer()
                        Text(FinanceFormat.dollars(m.profit))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(m.profit < 0 ? Theme.danger : Theme.primaryText)
                    }
                    Text([
                        "\(FinanceFormat.dollars(m.revenue)) revenue",
                        "\(FinanceFormat.dollars(m.gas)) gas",
                        "\(FinanceFormat.dollars(m.costs - m.gas)) other",
                        FinanceFormat.perHour(m.perHour),
                    ].joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                    Text("\(FinanceFormat.miles(m.miles)) · \(FinanceFormat.dollars(m.mileageDeduction + m.deductibleExpenses)) deductions")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                }
                .padding(.vertical, 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 14)
    }

    private var spend: some View {
        let biggest = max(report.spend.first?.amount ?? 1, 1)
        return VStack(alignment: .leading, spacing: 10) {
            Text("Where the money went in \(String(report.year))")
                .font(.subheadline.weight(.medium))
                .embossed()
            ForEach(report.spend) { row in
                HStack(spacing: 10) {
                    Text(row.label)
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                        .lineLimit(1)
                        .frame(width: 112, alignment: .leading)
                    GeometryReader { proxy in
                        ZStack(alignment: .leading) {
                            RecessedWell(shape: Capsule())
                            Capsule()
                                .fill(Theme.primaryText.opacity(0.7))
                                .frame(width: max(4, proxy.size.width * row.amount / biggest))
                        }
                    }
                    .frame(height: 8)
                    Text(FinanceFormat.dollars(row.amount))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Theme.primaryText)
                        .frame(width: 56, alignment: .trailing)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 14)
    }
}

// MARK: - Shooters

/// What's owed to subcontracted photographers right now, and what each has been
/// paid this year (flagged once they cross the 1099 threshold).
private struct ShootersCard: View {
    let summary: ShooterSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text("Shooters")
                    .font(.subheadline.weight(.medium))
                    .embossed()
                Spacer()
                if summary.owedTotal > 0 {
                    BadgeChip(text: "Owed \(FinanceFormat.dollars(summary.owedTotal))", tint: Theme.amber, filled: true)
                }
            }

            if !summary.owed.isEmpty {
                label("Owed now")
                ForEach(summary.owed) { o in
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text([o.address, o.city].compactMap { $0?.nilIfBlank }.joined(separator: ", ").nilIfBlank ?? "No address")
                                .font(.subheadline)
                                .foregroundStyle(Theme.primaryText)
                                .lineLimit(1)
                            Text([o.shooterName, ShooterFormat.day(o.jobDate.map { String($0.prefix(10)) })]
                                .filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption)
                                .foregroundStyle(Theme.secondaryText)
                        }
                        Spacer()
                        Label {
                            Text(FinanceFormat.dollars(Double(o.pay)))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.primaryText)
                        } icon: {
                            StatusLight(.attention)
                        }
                    }
                }
            }

            if !summary.byShooter.isEmpty {
                if !summary.owed.isEmpty { Divider().overlay(Theme.hairline) }
                label("Paid in \(String(summary.year))")
                ForEach(summary.byShooter) { s in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(s.name)
                            .font(.subheadline)
                            .foregroundStyle(Theme.primaryText)
                        Text("\(s.jobs) job\(s.jobs == 1 ? "" : "s")")
                            .font(.caption)
                            .foregroundStyle(Theme.tertiaryText)
                        if s.needs1099 {
                            BadgeChip(text: "1099 needed", tint: Theme.danger, filled: true)
                        }
                        Spacer()
                        Text(FinanceFormat.dollars(s.paidTotal))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.primaryText)
                    }
                }
            }

            footnote("A 1099-NEC is due for anyone paid \(FinanceFormat.dollars(summary.form1099Threshold))+ in a year; get a W-9 before paying.")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 14)
    }

    private func label(_ text: String) -> some View {
        SkeuoSectionHeader(text)
    }
}

// MARK: - Jobs

/// What each shot job really made, and the days with several jobs on one drive.
struct FinanceJobsTab: View {
    let report: FinanceJobsReport
    var onOpenBooking: (String) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !report.multiJobDays.isEmpty {
                SkeuoSectionHeader("Days with several jobs")
                ForEach(report.multiJobDays) { day in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline) {
                            Text("\(FinanceFormat.dayLabel(day.date)) · \(day.purpose)")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Theme.primaryText)
                                .lineLimit(2)
                            Spacer(minLength: 8)
                            Text(FinanceFormat.dollars(day.profit))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.primaryText)
                        }
                        Text(day.jobs.map(\.label).joined(separator: " + "))
                            .font(.caption)
                            .foregroundStyle(Theme.tertiaryText)
                        Text(
                            "\(FinanceFormat.dollars(day.revenue)) revenue − \(FinanceFormat.dollars(day.gas)) gas"
                                + (day.expenses > 0 ? " − \(FinanceFormat.dollars(day.expenses)) expenses" : "")
                                + " · \(FinanceFormat.miles(day.miles)) · \(FinanceFormat.hours(day.hours)) · \(FinanceFormat.perHour(day.perHour))"
                        )
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card(padding: 14)
                }
            }

            if report.jobs.isEmpty {
                EmptyStateView(icon: "camera", title: "No jobs shot yet")
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(report.jobs.enumerated()), id: \.element.id) { index, job in
                        if index > 0 { Divider().overlay(Theme.hairline) }
                        Button { onOpenBooking(job.bookingId) } label: { row(job) }
                            .buttonStyle(.plain)
                    }
                }
                .card(padding: 0)
            }

            footnote("A trip's miles, gas and drive time are split across its jobs by revenue. \"W/ car wear\" charges the IRS rate per mile (gas plus the car's upkeep and depreciation) instead of just gas. Hours are the shooting, editing and logistics recorded on the booking plus its share of the drive.")
        }
    }

    private func row(_ job: FinanceJobsReport.Job) -> some View {
        let hasTrip = !job.tripIds.isEmpty
        let place = [job.date.map(FinanceFormat.dayLabel), job.city.flatMap { $0 != job.label ? $0 : nil }]
            .compactMap { $0 }
            .joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                Text(job.label)
                    .font(.subheadline)
                    .foregroundStyle(Theme.primaryText)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text(FinanceFormat.dollars(job.profit))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(job.profit < 0 ? Theme.danger : Theme.primaryText)
            }
            HStack(alignment: .firstTextBaseline) {
                Text(place)
                    .font(.caption)
                    .foregroundStyle(Theme.secondaryText)
                Spacer(minLength: 8)
                if hasTrip {
                    Text("\(FinanceFormat.dollars(job.profitAfterCarWear)) w/ car wear")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryText)
                }
            }
            Text([
                "\(FinanceFormat.dollars(job.revenue)) revenue",
                hasTrip ? "\(FinanceFormat.dollars(job.gas)) gas" : "no trip",
                job.expenses > 0 ? "\(FinanceFormat.dollars(job.expenses)) expenses" : nil,
                job.hours > 0 ? FinanceFormat.hours(job.hours) : nil,
                FinanceFormat.perHour(job.perHour),
                hasTrip ? FinanceFormat.miles(job.miles) : nil,
            ].compactMap { $0 }.joined(separator: " · "))
                .font(.caption)
                .foregroundStyle(Theme.tertiaryText)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}

// MARK: - Taxes

/// The year the way the tax return sees it, the estimate on it, and the two
/// settings it rests on.
struct FinanceTaxesTab: View {
    let report: TaxReport

    var body: some View {
        let tax = report.tax

        VStack(alignment: .leading, spacing: 14) {
            StatCard(title: "\(String(report.year)) so far, the way the tax return sees it") {
                HeadlineStat("Revenue", FinanceFormat.dollars(report.revenue), "").equatable()
                HeadlineStat("Deductible expenses", "−\(FinanceFormat.dollars(report.deductibleExpenses))", "").equatable()
                HeadlineStat("Mileage deduction", "−\(FinanceFormat.dollars(report.mileageDeduction))", FinanceFormat.miles(report.miles)).equatable()
                HeadlineStat("Taxable profit", FinanceFormat.dollars(report.taxableProfit), "").equatable()
            }

            VStack(alignment: .leading, spacing: 12) {
                Text("What the business owes on that (estimate)")
                    .font(.subheadline.weight(.medium))
                    .embossed()
                LazyVGrid(columns: twoColumns, spacing: 14) {
                    StatTile("Self-employment", FinanceFormat.dollars(tax.selfEmployment), "").equatable()
                    StatTile("Federal income", FinanceFormat.dollars(tax.federal), "").equatable()
                    StatTile("Oregon", FinanceFormat.dollars(tax.oregon), "").equatable()
                    StatTile(
                        "Total to set aside",
                        FinanceFormat.dollars(tax.total),
                        report.effectiveRate.map { "\(FinanceFormat.percent($0)) of profit" } ?? ""
                    ).equatable()
                }
                Divider().overlay(Theme.cardRaised)
                LazyVGrid(columns: twoColumns, spacing: 14) {
                    StatTile("Deductions saved you", FinanceFormat.dollars(report.saved), "\(FinanceFormat.dollars(report.savedByMileage)) from mileage").equatable()
                    StatTile("Next dollar of profit", FinanceFormat.percent(report.marginalRate), "goes to tax").equatable()
                    StatTile("A $100 deduction", FinanceFormat.dollars(report.marginalRate * 100), "saved").equatable()
                }
                footnote("A planning estimate, not tax advice: single filer, standard deduction, \(FinanceFormat.dollars(report.otherWagesYearly)) a year of W-2 wages from other jobs, 2026 federal and Oregon brackets, self-employment tax and the 20% business income deduction. It counts what the business adds on top of the wages, whose tax is already withheld. If the business owes $1,000 or more for the year, the IRS expects quarterly estimated payments.")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card(padding: 14)

            FinanceTaxesSettings(settings: report.settings)
        }
    }
}

/// The taxes tab's editable settings live in their own view so typing a
/// character only re-evaluates this small card, not the report's flip-number
/// stat grids above it.
private struct FinanceTaxesSettings: View {
    let settings: FinanceSettings

    @Environment(AppState.self) private var appState
    @State private var mpg = ""
    @State private var wages = ""
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Settings")
                .font(.subheadline.weight(.medium))
                .embossed()
            field("Car MPG", $mpg)
            field("Other wages a month ($)", $wages)
            HStack {
                if let error {
                    Text(error).font(.caption).foregroundStyle(Theme.danger)
                }
                Spacer()
                Button {
                    Task { await save() }
                } label: {
                    if saving { ProgressView().tint(Skeuo.well) } else { Text("Save").fontWeight(.semibold) }
                }
                .buttonStyle(.skeuo(prominent: true))
                .disabled(saving || !changed || ExpenseFormSheet.parse(mpg) == nil || ExpenseFormSheet.parse(wages) == nil)
            }
            footnote("MPG prices each trip's gas. The wages from other jobs set which tax bracket the business's profit lands in.")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 14)
        .onAppear(perform: fill)
        .onChange(of: settings) { fill() }
    }

    private func field(_ title: String, _ value: Binding<String>) -> some View {
        HStack {
            Text(title)
                .font(.subheadline)
                .foregroundStyle(Theme.secondaryText)
            Spacer()
            TextField("—", text: value)
                .keyboard(.decimal)
                .multilineTextAlignment(.trailing)
                .textFieldStyle(.skeuo)
                .frame(width: 90)
        }
    }

    private var changed: Bool {
        ExpenseFormSheet.parse(mpg) != settings.mpg || ExpenseFormSheet.parse(wages) != settings.otherWagesMonthly
    }

    private func fill() {
        mpg = mpgText(settings.mpg)
        wages = settings.otherWagesMonthly.formatted(.number.precision(.fractionLength(0...2)).grouping(.never))
    }

    private func save() async {
        saving = true
        error = nil
        defer { saving = false }
        do {
            try await APIClient.shared.updateFinanceSettings(mpg: ExpenseFormSheet.parse(mpg), otherWagesMonthly: ExpenseFormSheet.parse(wages))
            await appState.reloadFinances()
        } catch {
            self.error = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
    }
}
