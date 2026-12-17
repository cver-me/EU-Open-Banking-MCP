import SwiftUI

/// Subscriptions, bills, salary and regular transfers, with what's due in the next month.
struct RecurringView: View {
    @Environment(AppModel.self) private var model
    @State private var includeStopped = false
    @State private var accountId: String?

    private struct Filters: Equatable {
        let includeStopped: Bool
        let accountId: String?
    }

    var body: some View {
        NavigationStack {
            LoadingView(id: Filters(includeStopped: includeStopped, accountId: accountId)) { [includeStopped, accountId] in
                try await model.api.recurring(upcomingUntil: Day.today.adding(days: 30), includeStopped: includeStopped, accountId: accountId)
            } content: { recurring in
                content(recurring)
            }
            .navigationTitle("Recurring")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Toggle("Show Stopped", isOn: $includeStopped)
                        AccountMenu(accountId: $accountId)
                    } label: {
                        FilterLabel(isFiltered: accountId != nil)
                    }
                }
            }
            .financeDestinations()
        }
    }

    @ViewBuilder
    private func content(_ recurring: RecurringResponse) -> some View {
        let payments = recurring.recurring.filter(\.isPayment)
            .sorted { ($0.monthlyEquivalent.decimal ?? 0) > ($1.monthlyEquivalent.decimal ?? 0) }
        let outgoing = payments.filter { !$0.looksStopped }
        let stopping = payments.filter(\.looksStopped)
        let incoming = recurring.recurring.filter(\.isIncome)
            .sorted { ($0.monthlyEquivalent.decimal ?? 0) > ($1.monthlyEquivalent.decimal ?? 0) }
        let own = recurring.recurring.filter { $0.kind == .internal_transfer }

        // A list even when empty, so pull to refresh still works.
        List {
            if !recurring.recurring.isEmpty {
                Section {
                    ForEach(recurring.monthlyByCurrency.sorted { $0.key < $1.key }, id: \.key) { currency, monthly in
                        HStack(spacing: 12) {
                            monthlyFigure(String(localized: "Out each month"), monthly.out, currency, color: .red)
                            monthlyFigure(String(localized: "In each month"), monthly.in, currency, color: .green)
                        }
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    }
                } footer: {
                    Text("Monthly equivalents of what's still active, without moves between your own accounts.")
                }

                if let upcoming = recurring.upcoming, !upcoming.isEmpty {
                    let byID = recurring.recurringByID
                    Section("Next 30 Days") {
                        ForEach(upcoming, id: \.self) { payment in
                            UpcomingLink(payment: payment, item: byID[payment.recurringID])
                        }
                    }
                }
                list(String(localized: "Payments"), outgoing)
                list(String(localized: "Income"), incoming)
                list(String(localized: "Between Your Accounts"), own)
                list(String(localized: "Looks Stopped"), stopping, footer: String(localized: "Not seen since they were due: cancelled, or worth a look if it was a bill. They show as stopped once the Worker is sure."))

                Section {
                } footer: {
                    FreshnessFooter(recurring.freshness)
                }
            }
        }
        .overlay {
            if recurring.recurring.isEmpty {
                ContentUnavailableView("No Recurring Payments", systemImage: "arrow.trianglehead.2.clockwise", description: Text("Payments need to repeat at least three times (twice for yearly ones) to show here."))
            }
        }
    }

    private func monthlyFigure(_ title: String, _ amount: String, _ currency: String, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(AmountText.compact(amount, currency))
                .font(.title2.weight(.bold))
                .monospacedDigit()
                // Rolls to the new figure when Show Stopped or the account changes, like Spending's total.
                .contentTransition(.numericText(value: (amount.decimal ?? 0).double))
                .foregroundStyle(color)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 22))
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func list(_ title: String, _ items: [RecurringPayment], footer: String? = nil) -> some View {
        if !items.isEmpty {
            Section {
                ForEach(items) { item in
                    NavigationLink(value: item) {
                        RecurringRow(item: item)
                    }
                }
            } header: {
                Text(title)
            } footer: {
                if let footer { Text(footer) }
            }
        }
    }
}

extension RecurringPayment {
    /// A regular payment going out, not a move between the owner's own accounts.
    var isPayment: Bool { !isIncoming && kind != .internal_transfer }

    /// Regular money coming in, not a move between the owner's own accounts.
    var isIncome: Bool { isIncoming && kind != .internal_transfer }

    /// A payment out to others that the Worker finds overdue: most often cancelled, which is no
    /// problem, so it is told apart from missed income and missed moves between own accounts.
    /// Active until the Worker is sure.
    var looksStopped: Bool { overdue == .looks_stopped }
}

private struct RecurringRow: View {
    @Environment(AppModel.self) private var model
    let item: RecurringPayment

    /// Not seen for more than a few days after its expected date, as the Worker judges it.
    private var isOverdue: Bool { item.overdue != nil }

    private var status: String {
        if item.isStopped { return String(localized: "Stopped") }
        let date = item.nextExpectedDate.short
        if item.looksStopped { return String(localized: "\(item.cadenceName) · due \(date), not seen") }
        return isOverdue
            ? String(localized: "\(item.cadenceName) · missed \(date)")
            : String(localized: "\(item.cadenceName) · next \(date)")
    }

    var body: some View {
        HStack(spacing: 12) {
            PayeeIcon(payeeKey: item.payeeKey, name: item.payee, direction: item.direction)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.payee).lineLimit(1)
                Text(status)
                    .font(.caption)
                    .foregroundStyle(isOverdue && !item.looksStopped ? .orange : .secondary)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                AmountText(amount: item.typicalAmount, currency: item.currency)
                if item.trend == .rising {
                    Label("Rising", systemImage: "arrow.up.right")
                        .labelStyle(.compact)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(item.isIncoming ? .green : .red)
                }
            }
        }
        .opacity(item.isStopped ? 0.6 : 1)
        .accessibilityElement(children: .combine)
    }
}

struct RecurringDetailView: View {
    @Environment(AppModel.self) private var model
    let item: RecurringPayment

    var body: some View {
        List {
            Section {
                VStack(spacing: 6) {
                    PayeeIcon(payeeKey: item.payeeKey, name: item.payee, direction: item.direction, size: 56)
                    Text(item.payee).font(.title3.weight(.semibold))
                    AmountText(amount: item.typicalAmount, currency: item.currency)
                        .font(.system(.largeTitle, design: .rounded, weight: .bold))
                    Text(item.cadenceName).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
            Section {
                LabeledContent(item.nextExpectedDate < .today ? LocalizedStringKey("Expected, not seen") : "Next expected", value: item.nextExpectedDate.formatted)
                LabeledContent("Last paid", value: item.lastDate.formatted)
                LabeledContent("Last amount") { AmountText(amount: item.lastAmount, currency: item.currency) }
                LabeledContent("Per month") { AmountText(amount: item.monthlyEquivalent, currency: item.currency) }
                LabeledContent("Amount", value: item.amountPattern.name)
                LabeledContent("Trend", value: item.trend.name)
                LabeledContent("Since", value: item.firstDate.formatted)
                LabeledContent("Payments seen", value: "\(item.occurrences)")
                LabeledContent("Kind", value: item.kind.name)
                if let bankCategory = item.bankCategory { LabeledContent("Bank's type", value: bankCategory) }
            }
            Section("Accounts") {
                ForEach(item.accountIds, id: \.self) { Text(model.accountName($0)) }
            }
            Section {
                NavigationLink("All Payments", value: FeedRoute.payee(item.payeeKey, title: item.payee))
            }
        }
        .navigationTitle(item.payee)
        .navigationBarTitleDisplayMode(.inline)
    }
}
