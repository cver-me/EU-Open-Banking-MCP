import Charts
import SwiftUI

/// Home answers, in order: does anything need me, how much have I got and how is this month
/// going, what just happened, and what's due in the next two weeks.
struct OverviewView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNavigation.self) private var navigation
    /// Opens the Spending tab, from this month's spending.
    var openSpending: () -> Void = {}

    struct Overview {
        var accounts: AccountsResponse
        var balances: BalancesResponse
        var month: Result<CashFlowResponse, Error>
        var upcoming: Result<RecurringResponse, Error>
        var review: Result<ReviewResponse, Error>
    }

    var body: some View {
        NavigationStack {
            LoadingView(load: load) { overview in
                List {
                    ReferenceDataProblem()
                    NeedsYouSection(connections: overview.accounts.connections, review: overview.review) { navigation.showsSettings = true }
                    SummarySection(
                        pots: CurrencyPot.pots(accounts: overview.accounts.accounts, balances: overview.balances),
                        problems: overview.balances.errors, month: overview.month, openSpending: openSpending
                    )
                    RecentSection { navigation.tab = .activity }
                    upcomingSection(overview.upcoming)
                    Section {
                    } footer: {
                        FreshnessFooter(overview.accounts.freshness)
                    }
                }
                .listSectionSpacing(.compact)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        ReviewButton(review: overview.review)
                    }
                }
            }
            .navigationTitle("Home")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Settings", systemImage: "gearshape") { navigation.showsSettings = true }
                }
            }
            .sheet(isPresented: Bindable(navigation).showsSettings) { SettingsView() }
            .navigationDestination(for: CurrencyPot.self) { CurrencyAccountsView(pot: $0) }
            .navigationDestination(for: AccountRoute.self) { AccountDetailView(account: $0.account, balances: $0.balances) }
            .financeDestinations()
        }
    }

    private func load() async throws -> Overview {
        let today = Day.today
        let reviewSpan = DaySpan.last(days: ReviewView.defaultDays)
        async let accounts = model.loadAccounts()
        async let balances = model.api.balances()
        async let month = Result.section { try await model.api.cashFlow(Period.thisMonth.span) }
        async let upcoming = Result.section { try await model.api.recurring(upcomingUntil: today.adding(days: 14)) }
        async let review = Result.section { try await model.api.review(reviewSpan) }
        return Overview(accounts: try await accounts, balances: try await balances, month: try await month, upcoming: try await upcoming, review: try await review)
    }

    @ViewBuilder
    private func upcomingSection(_ result: Result<RecurringResponse, Error>) -> some View {
        if case .success(let recurring) = result, let upcoming = recurring.upcoming, !upcoming.isEmpty {
            let byID = recurring.recurringByID
            Section("Coming Up") {
                ForEach(upcoming.prefix(6), id: \.self) { payment in
                    UpcomingLink(payment: payment, item: byID[payment.recurringID])
                }
            }
        }
    }
}

// MARK: Sections

/// Banks to reconnect, and a review that didn't load. Nothing shows when nothing needs the
/// owner; findings worth a look are counted on the toolbar's review button.
private struct NeedsYouSection: View {
    let connections: [ConnectionSummary]
    let review: Result<ReviewResponse, Error>
    /// Opens Settings, where a connection is renewed.
    let openSettings: () -> Void

    private var flagged: [ConnectionSummary] {
        connections.filter { $0.state.needsAttention || $0.state == .unknown }
    }

    private var reviewError: Error? {
        if case .failure(let error) = review { error } else { nil }
    }

    var body: some View {
        if !flagged.isEmpty || reviewError != nil {
            Section("Needs You") {
                // By position: two connections to one bank can have equal summaries.
                ForEach(Array(flagged.enumerated()), id: \.offset) { _, connection in
                    let bank = connection.institution ?? String(localized: "A bank")
                    Button(action: openSettings) {
                        AlertLabel(
                            title: connection.state == .unknown
                                ? String(localized: "\(bank) is in a state this app doesn't know")
                                : String(localized: "\(bank) needs reconnecting"),
                            detail: connection.state == .unknown
                                ? String(localized: "Settings shows the connection; an app update may explain it.")
                                : String(localized: "Its accounts won't update until you renew access. Tap to open Settings."),
                            symbol: "exclamationmark.triangle.fill",
                            tint: .orange
                        )
                    }
                    .tint(.primary)
                }
                if let reviewError {
                    AlertLabel(
                        title: String(localized: "Couldn't check recent activity"),
                        detail: String(localized: "\(reviewError.localizedDescription) Pull to refresh."),
                        symbol: "exclamationmark.triangle.fill",
                        tint: .orange
                    )
                }
            }
        }
    }
}

/// Opens the review of the last days: findings worth checking, and those for information.
private struct ReviewButton: View {
    let review: Result<ReviewResponse, Error>

    var body: some View {
        NavigationLink(value: ReviewRoute(preloaded: try? review.get())) {
            Label("Worth Checking", systemImage: "checklist")
        }
    }
}

/// One currency's accounts at a glance: what they hold, how this month's spending is going
/// against last month's, and the way to the accounts. The currency is Spending's choice, so the
/// two tabs show the same accounts.
private struct SummarySection: View {
    let pots: [CurrencyPot]
    let problems: [AccountProblem]
    let month: Result<CashFlowResponse, Error>
    let openSpending: () -> Void
    @AppStorage(SpendingView.currencyKey) private var choice: String?

    var body: some View {
        let currencies = pots.map(\.currency)
        let currency = choice.flatMap { currencies.contains($0) ? $0 : nil } ?? currencies.first
        if let currency, let pot = pots.first(where: { $0.currency == currency }) {
            Section {
                BalanceHeader(pot: pot, currencies: currencies, choice: $choice)
                Button(action: openSpending) {
                    MonthPace(currency: currency, month: month)
                }
                .tint(.primary)
                NavigationLink(value: pot) {
                    LabeledContent(pot.lines.count == 1 ? String(localized: "1 Account") : String(localized: "\(pot.lines.count) Accounts")) {
                        if pot.unread > 0 { Text("\(pot.unread) not read").foregroundStyle(.orange) }
                    }
                }
                ForEach(problems, id: \.accountId) { problem in
                    Label("\(problem.institution): \(problem.message)", systemImage: "exclamationmark.circle")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}

/// The accounts' currency, as a pop-up when there are several, over what they hold: centred,
/// as Spending's total.
private struct BalanceHeader: View {
    let pot: CurrencyPot
    let currencies: [String]
    @Binding var choice: String?

    var body: some View {
        VStack(spacing: 4) {
            Group {
                if currencies.count > 1 {
                    AccountsPicker(currency: pot.currency, currencies: currencies, choice: $choice)
                } else {
                    Text("\(pot.name) Accounts")
                }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
            Text(AmountText.compact("\(pot.total)", pot.currency))
                .font(.system(.largeTitle, design: .rounded, weight: .bold))
                .monospacedDigit()
                .contentTransition(.numericText(value: pot.total.double))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
        // The divider under it spans the card, as under the rows below, not from the centred text.
        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
    }
}

/// This month's spending in one currency, added up day by day against last month's, so the
/// pace shows at a glance; opens Spending.
private struct MonthPace: View {
    @Environment(AppModel.self) private var model
    let currency: String
    let month: Result<CashFlowResponse, Error>

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch month {
            case .success(let flow):
                let spent = flow.totalsByCurrency[currency]?.spending ?? "0"
                HStack(alignment: .firstTextBaseline) {
                    Text("Spent this month").foregroundStyle(.secondary)
                    Spacer()
                    Text(AmountText.compact(spent, currency))
                        .fontWeight(.semibold)
                        .monospacedDigit()
                        .contentTransition(.numericText(value: (spent.decimal ?? 0).double))
                }
            case .failure(let error):
                Text(error.localizedDescription).foregroundStyle(.secondary)
            }
            if let snapshot = model.history.snapshot {
                let this = snapshot.spentByDay(currency, in: Period.thisMonth.span)
                let last = snapshot.spentByDay(currency, in: Period.lastMonth.span)
                PaceChart(this: this, last: last, currency: currency)
                // What the dashed line says at today: the comparison the chart makes.
                if let today = this.last, let then = last.first(where: { $0.day == today.day }) ?? last.last {
                    Text("\(AmountText.compact("\(then.total)", currency)) by this day last month")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
            }
        }
        .padding(.vertical, 4)
    }
}

/// Spending added up through the month: this month as a line that stops at today, last month
/// dashed behind it.
private struct PaceChart: View {
    let this: [DayTotal]
    let last: [DayTotal]
    let currency: String

    var body: some View {
        Chart {
            ForEach(last) {
                LineMark(x: .value("Day", $0.day), y: .value("Spent", $0.total), series: .value("Month", "Last"))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineStyle(StrokeStyle(lineWidth: 2, dash: [4, 3]))
            }
            ForEach(this) {
                LineMark(x: .value("Day", $0.day), y: .value("Spent", $0.total), series: .value("Month", "This"))
                    .foregroundStyle(Color.accentColor)
                    .lineStyle(StrokeStyle(lineWidth: 2.5, lineCap: .round))
            }
            if let today = this.last {
                PointMark(x: .value("Day", today.day), y: .value("Spent", today.total))
                    .foregroundStyle(Color.accentColor)
                    .symbolSize(30)
            }
        }
        .chartXScale(domain: 1...31)
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .frame(height: 64)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Spending through the month")
        .accessibilityValue(accessibilityValue)
    }

    private var accessibilityValue: String {
        let now = AmountText.compact("\(this.last?.total ?? 0)", currency)
        guard let today = this.last, let then = last.first(where: { $0.day == today.day }) ?? last.last else { return now }
        return String(localized: "\(now) so far; \(AmountText.compact("\(then.total)", currency)) by the same day last month")
    }
}

/// The accounts held in one currency, with the balance each shows; pushed from Home's Money.
struct CurrencyPot: Hashable, Identifiable {
    struct Line: Hashable {
        let account: Account
        let balances: [Balance]
        /// The balance the account's row shows, with its kind: its booked balance, else the best it has.
        let shown: Balance.Line?
        var main: Balance? { shown?.balance }

        init(account: Account, balances: [Balance]) {
            self.account = account
            self.balances = balances
            shown = Balance.lines(balances).first
        }
    }

    let currency: String
    let lines: [Line]
    var id: String { currency }

    /// The main balances added up: each account's own figure, never two kinds of one account.
    var total: Decimal { lines.compactMap { $0.main?.amount.decimal }.reduce(0, +) }
    /// Accounts with no balance read, which the total leaves out.
    var unread: Int { lines.filter { $0.main == nil }.count }

    /// "Euro", "British Pound": the currency in words, else its code.
    var name: String { AmountText.name(of: currency) }

    /// Every account in the currency of the balance it shows (else its own), by currency code.
    static func pots(accounts: [Account], balances: BalancesResponse) -> [CurrencyPot] {
        let byAccount = Dictionary(grouping: balances.balances, by: \.accountId)
        let lines = accounts.map { Line(account: $0, balances: byAccount[$0.accountId] ?? []) }
        return Dictionary(grouping: lines) { $0.main?.currency ?? $0.account.currency }
            .map { CurrencyPot(currency: $0.key, lines: $0.value) }
            .sorted { $0.currency < $1.currency }
    }
}

/// One currency's accounts, fullest first, then any without a balance read, then those
/// holding nothing.
private struct CurrencyAccountsView: View {
    let pot: CurrencyPot

    var body: some View {
        List {
            Section {
                LabeledContent("Total") {
                    Text(AmountText.format("\(pot.total)", pot.currency))
                        .fontWeight(.semibold)
                        .monospacedDigit()
                }
                ForEach(ordered, id: \.account.accountId, content: link)
            } footer: {
                if pot.unread > 0 { Text("Accounts without a balance read aren't in the total.") }
            }
        }
        .navigationTitle(pot.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    private var ordered: [CurrencyPot.Line] {
        func rank(_ line: CurrencyPot.Line) -> Int {
            switch line.main?.amount.decimal {
            case nil: 1
            case 0: 2
            default: 0
            }
        }
        return pot.lines.sorted {
            rank($0) != rank($1) ? rank($0) < rank($1) : ($0.main?.amount.decimal ?? 0) > ($1.main?.amount.decimal ?? 0)
        }
    }

    private func link(_ line: CurrencyPot.Line) -> some View {
        NavigationLink(value: AccountRoute(account: line.account, balances: line.balances)) {
            AccountRow(account: line.account, line: line.shown)
        }
    }
}

/// The last few transactions, as Activity shows them, with the way to all of them.
private struct RecentSection: View {
    @Environment(AppModel.self) private var model
    let openActivity: () -> Void

    var body: some View {
        // Newest first: the head of the history is enough for a few rows.
        if let snapshot = model.history.snapshot, !snapshot.transactions.isEmpty {
            Section {
                ForEach(Array(snapshot.transactions.prefix(40)).rows().prefix(5)) { row in
                    NavigationLink(value: TransactionRoute(row: row)) { TransactionRow(row: row, showsDate: true) }
                }
            } header: {
                HStack {
                    Text("Recent")
                    Spacer()
                    Button("See All", action: openActivity).font(.subheadline)
                }
            }
        }
    }
}

/// An account and its balances, pushed from its currency's accounts.
private struct AccountRoute: Hashable {
    let account: Account
    let balances: [Balance]
}

private struct AccountRow: View {
    @Environment(AppModel.self) private var model
    let account: Account
    let line: Balance.Line?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: account.symbol)
                .font(.body)
                .foregroundStyle(.tint)
                .frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                // Bank and account: one currency's list mixes banks.
                Text(model.name(of: account)).lineLimit(2)
                if let detail = detail {
                    // Too narrow beside a long balance: the ending alone, as it tells accounts apart.
                    ViewThatFits(in: .horizontal) {
                        Text(detail.full)
                        Text(detail.short)
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                }
            }
            // Ahead of the spacer: the name side gets all the balance does not need.
            .layoutPriority(1)
            // The stack's spacing already parts the two sides.
            Spacer(minLength: 0)
            if let line {
                VStack(alignment: .trailing, spacing: 2) {
                    AmountText(amount: line.balance.amount, currency: line.balance.currency)
                        .fontWeight(.semibold)
                    Text(line.kind.name)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                // Never wrapped: the name side gives way instead.
                .fixedSize()
            } else {
                Text("No balance").font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// The same for every bank: the type, unless the title already is it, and the number's
    /// ending. Not the holder, which banks such as Revolut send as the owner's own name on
    /// every account; it is on the account's screen.
    private var detail: (full: String, short: String)? {
        // The account's own title, not the made-unique one ("Current account · EUR 1").
        let type = account.title == account.typeName ? nil : account.typeName
        let ending = account.maskedNumber
        let parts = [type, ending].compactMap(\.self)
        guard let short = ending ?? type else { return nil }
        return (parts.joined(separator: " · "), short)
    }
}

