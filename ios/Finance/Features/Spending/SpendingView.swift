import Charts
import SwiftUI

/// Where the money went (or came from), grouped by category, payee, account, kind or the bank's
/// type, against an earlier period.
struct SpendingView: View {
    @Environment(AppModel.self) private var model
    @State private var period: Period = .thisMonth
    @State private var groupBy: BreakdownGrouping = .category
    @State private var direction: MoneyDirection = .out
    @State private var accountId: String?
    @State private var comparison: Comparison = .previous_period
    /// The chosen currency, kept between launches; else the one with the most transactions.
    @AppStorage(Self.currencyKey) private var currency: String?
    /// Home sets it too, to open Spending on a currency.
    static let currencyKey = "spending.currency"

    var body: some View {
        NavigationStack {
            LoadingView(id: Filters(period: period, groupBy: groupBy, direction: direction, accountId: accountId, comparison: comparison)) {
                [period, groupBy, direction, accountId, comparison] in
                try await model.api.spending(period.span, by: groupBy, direction: direction, accountId: accountId, comparedWith: comparison)
            } content: { breakdown in
                SpendingContent(
                    breakdown: breakdown, direction: $direction, period: period, groupBy: groupBy,
                    currency: $currency, accountId: accountId, comparison: comparison
                )
            }
            .navigationTitle(direction == .out ? "Spending" : "Income")
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    NavigationLink(value: PayeesRoute()) {
                        Label("Payee Categories", systemImage: "tag")
                    }
                    filters
                }
            }
            .navigationDestination(for: PayeesRoute.self) { _ in PayeesView() }
            .financeDestinations()
        }
    }

    private struct Filters: Equatable {
        let period: Period
        let groupBy: BreakdownGrouping
        let direction: MoneyDirection
        let accountId: String?
        let comparison: Comparison
    }

    /// Pushes the payee categories, which decide every category shown here.
    private struct PayeesRoute: Hashable {}

    /// The period, the grouping and what changes less often. Spending or income, and the
    /// accounts' currency, are on the screen.
    private var filters: some View {
        Menu {
            Section {
                Menu {
                    Picker("Period", selection: $period) {
                        ForEach(Period.allCases) { Text($0.name).tag($0) }
                    }
                } label: {
                    Label("Period", systemImage: "calendar")
                    Text(period.name)
                }
                Menu {
                    Picker("Group By", selection: $groupBy) {
                        ForEach(BreakdownGrouping.allCases) { Text($0.name).tag($0) }
                    }
                } label: {
                    Label("Group By", systemImage: "square.grid.2x2")
                    Text(groupBy.name)
                }
            }
            Menu {
                Picker("Compare With", selection: $comparison) {
                    ForEach(Comparison.allCases) { Text($0.name).tag($0) }
                }
            } label: {
                Label("Compare With", systemImage: "arrow.left.arrow.right")
                Text(comparison.name)
            }
            AccountMenu(accountId: $accountId)
        } label: {
            FilterLabel(isFiltered: accountId != nil)
        }
    }
}

/// The loaded breakdown: the period and grouping pickers, the total against the earlier
/// period, and the groups, each opening its transactions where the search can find them.
private struct SpendingContent: View {
    @Environment(AppModel.self) private var model
    let breakdown: BreakdownResponse
    @Binding var direction: MoneyDirection
    let period: Period
    let groupBy: BreakdownGrouping
    @Binding var currency: String?
    let accountId: String?
    let comparison: Comparison

    var body: some View {
        let currencies = breakdown.byCurrency.sorted { $0.value.count > $1.value.count }.map(\.key)
        let selected = currency.flatMap { currencies.contains($0) ? $0 : nil } ?? currencies.first
        List {
            Section {
                Picker("Direction", selection: $direction) {
                    ForEach(MoneyDirection.allCases) { Text($0.categoriesName).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }

            if let selected, let data = breakdown.byCurrency[selected] {
                Section {
                    SpendingHeader(
                        data: data, currency: selected, currencies: currencies, choice: $currency,
                        groupBy: groupBy, period: period, direction: direction, comparison: comparison
                    )
                }
                Section {
                    ForEach(data.groups) { group in
                        let row = GroupRow(group: group, currency: selected, groupBy: groupBy, direction: direction)
                        if let route = route(for: group) {
                            NavigationLink(value: route) { row }
                        } else {
                            row
                        }
                    }
                    if let others = data.otherGroups {
                        LabeledContent {
                            AmountText(amount: others.total, currency: selected)
                        } label: {
                            Text("\(others.groups) more")
                            Text("\(others.count) transactions")
                        }
                    }
                } footer: {
                    VStack(alignment: .leading, spacing: 8) {
                        if groupBy == .kind || groupBy == .bank_category {
                            Text("These groups can't be opened: the search finds transactions by payee or category only.")
                        }
                        FreshnessFooter(breakdown.freshness)
                    }
                }
            } else {
                ContentUnavailableView(
                    direction == .out ? "No Spending" : "No Income",
                    systemImage: "chart.pie",
                    description: Text("Nothing \(direction == .out ? "went out" : "came in") \(period.name.lowercased()).")
                )
                .listRowBackground(Color.clear)
            }
        }
        .listSectionSpacing(.compact)
    }

    /// The group's transactions in the period; nil for groups the API can't look up.
    private func route(for group: BreakdownGroup) -> FeedRoute? {
        let source: TransactionFeed.Source
        switch groupBy {
        case .category: source = .search(query: nil, payeeKey: nil, category: group.category, categoryList: direction, accountId: accountId)
        case .payee: source = .search(query: nil, payeeKey: group.key, category: nil, accountId: accountId)
        case .account: source = .recent(accountId: group.key)
        case .kind, .bank_category: return nil
        }
        return FeedRoute(title: model.name(of: group, groupedBy: groupBy), source: source, span: period.span)
    }
}

private struct SpendingHeader: View {
    let data: BreakdownCurrency
    let currency: String
    /// Every currency with something to show, the busiest first.
    let currencies: [String]
    /// The chosen currency, kept between launches.
    @Binding var choice: String?
    let groupBy: BreakdownGrouping
    let period: Period
    let direction: MoneyDirection
    let comparison: Comparison

    var body: some View {
        VStack(spacing: 16) {
            VStack(spacing: 4) {
                HStack(spacing: 4) {
                    Text(period.name)
                    if currencies.count > 1 {
                        Text("·")
                        AccountsPicker(currency: currency, currencies: currencies, choice: $choice)
                    }
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                Text(AmountText.compact(data.total, currency))
                    .font(.system(.largeTitle, design: .rounded, weight: .bold))
                    .monospacedDigit()
                    // Rolls the digits up or down to the new total when the figures change.
                    .contentTransition(.numericText(value: (data.total.decimal ?? 0).double))
                if let change = data.change, let versus = comparison.versus {
                    HStack(spacing: 6) {
                        ChangeBadge(change: change, upIsGood: direction == .in)
                        Text(versus).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if groupBy == .category, !data.groups.isEmpty {
                Chart(data.groups) { group in
                    SectorMark(
                        angle: .value("Amount", (group.total.decimal ?? 0).double),
                        innerRadius: .ratio(0.6),
                        angularInset: 1.5
                    )
                    .cornerRadius(4)
                    .foregroundStyle((group.category ?? .other).color)
                    .accessibilityLabel(group.name(groupedBy: .category))
                    .accessibilityValue(AmountText.format(group.total, currency))
                }
                .frame(height: 200)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }
}

private struct GroupRow: View {
    @Environment(AppModel.self) private var model
    let group: BreakdownGroup
    let currency: String
    let groupBy: BreakdownGrouping
    let direction: MoneyDirection

    var body: some View {
        let category = groupBy == .category ? group.category : nil
        HStack(spacing: 12) {
            if let category {
                CategoryIcon(category: category)
            } else if groupBy == .account, let account = model.account(group.key) {
                Image(systemName: account.symbol)
                    .foregroundStyle(.tint)
                    .frame(width: 32, height: 32)
            } else {
                InitialsIcon(name: model.name(of: group, groupedBy: groupBy))
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(model.name(of: group, groupedBy: groupBy))
                        .lineLimit(1)
                    Spacer()
                    AmountText(amount: group.total, currency: currency)
                }
                HStack {
                    ProgressView(value: min(Double(group.sharePercent) ?? 0, 100), total: 100)
                        .tint(category?.color ?? .accentColor)
                    Text("\(group.sharePercent)%")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .frame(minWidth: 40, alignment: .trailing)
                    if let change = group.change {
                        ChangeBadge(change: change, upIsGood: direction == .in)
                            .frame(minWidth: 56, alignment: .trailing)
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}
