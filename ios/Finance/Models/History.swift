import Foundation

/// The whole analysed history (GET /snapshot): every stored transaction of every account,
/// labelled by the same analysis the Worker's tools use, so totals made from it agree with theirs.
/// With the Worker's own decisions (dates, what the analysis leaves out, each account's coverage,
/// merged payees), so lists made from it pick what the Worker's list and search would.
nonisolated struct Snapshot: Decodable, Sendable {
    /// Newest first.
    let transactions: [HistoryTransaction]
    /// Every synced account is stored from this day; earlier days are unknown for some.
    let knownFrom: Day?
    /// Each synced account's ID and the day it is stored from. Nil in a copy kept by an older app.
    let storedFrom: [String: Day]?
    /// Each payee key that counts under another, and the key it counts under.
    let samePayees: [String: String]?
    /// Accounts not synced yet: their transactions are missing.
    let accountErrors: [AccountProblem]?
    let dataAsOf: String?
}

/// One stored transaction, with its id and, when the analysis counts it, its labels.
nonisolated struct HistoryTransaction: Decodable, Hashable, Sendable, Identifiable {
    /// Opaque, and the same in every snapshot while the bank describes the transaction the same
    /// way; a pending payment can get a new one once booked.
    let id: String
    let transaction: Transaction
    /// Nil for records the analysis leaves out, which count in no total.
    let analysis: Analysis?
    /// Why the analysis leaves it out; nil when it counts.
    let leftOut: LeftOut?
    /// For a move between the owner's own accounts whose other side was found: that record's id.
    let transferWith: String?

    var isTransfer: Bool { analysis?.kind == .internal_transfer }

    /// The category its kind decides, whatever its payee's: the Worker's (cash for a cash
    /// withdrawal, fees for a bank fee), or uncategorised if this app doesn't know it. Nil when
    /// the payee's category decides it.
    var kindCategory: Category? {
        guard let analysis, analysis.kind.decidesCategory else { return nil }
        return analysis.category ?? .uncategorised
    }

    nonisolated struct Analysis: Hashable, Sendable {
        let kind: Kind
        /// Nil when the Worker sent one this app doesn't know.
        let category: Category?
        /// Which of the payee's categories decides `category`: spending (out) or income (in).
        let categoryList: MoneyDirection?
    }

    nonisolated enum LeftOut: String, LenientEnum, Hashable {
        /// No usable date: an incomplete answer, as the footer says.
        case missingDate
        /// A status the bank did not name: an incomplete answer too.
        case unknownStatus
        /// Not money that moved: cancelled, rejected, scheduled or zero.
        case notMoney
        case unknown
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, category, categoryList, leftOut, transferWith
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        // The bank fields and payee sit beside the labels, as in a transaction page.
        transaction = try Transaction(from: decoder)
        leftOut = try container.decodeIfPresent(LeftOut.self, forKey: .leftOut)
        transferWith = try container.decodeIfPresent(String.self, forKey: .transferWith)
        if let kind = try container.decodeIfPresent(Kind.self, forKey: .kind) {
            // One label the app doesn't know must not lose the whole history.
            analysis = Analysis(
                kind: kind,
                category: try? container.decodeIfPresent(Category.self, forKey: .category),
                // A list this app doesn't know is no list: the money's own direction stands in.
                categoryList: (try? container.decodeIfPresent(MoneyDirection.self, forKey: .categoryList)).flatMap { $0 == .unknown ? nil : $0 }
            )
        } else {
            analysis = nil
        }
    }
}

/// What went to and came from someone in one currency.
nonisolated struct CurrencyTotal: Hashable, Sendable {
    let currency: String
    var paid: Decimal = 0
    /// Money given back for what was paid: it lowers the spending, it isn't income.
    var refunded: Decimal = 0
    /// Money in that isn't a refund.
    var received: Decimal = 0
    var count = 0

    /// What the payments cost once refunds are taken off, as the totals count it.
    var spent: Decimal { paid - refunded }
}

nonisolated struct PayeeTotals: Sendable {
    let totals: [CurrencyTotal]
    /// The day of the first one.
    let since: Day?
    /// The newest one.
    let last: Transaction?

    /// Something was counted and none of it was paid or refunded: the payee only sends money,
    /// so it is told as income.
    var onlyReceived: Bool { !totals.isEmpty && totals.allSatisfy { $0.paid == 0 && $0.refunded == 0 } }
    var hasRefunds: Bool { totals.contains { $0.refunded != 0 } }
}

nonisolated extension Snapshot {
    /// Everything the analysis counts to and from a payee over the whole history kept, or in
    /// `span`, per currency (largest paid first), with the day of the first one and the newest.
    func totals(payeeKey: String, in span: DaySpan? = nil) -> PayeeTotals {
        var byCurrency: [String: CurrencyTotal] = [:]
        var since: Day?
        var last: Transaction?
        // As the list below picks it: a merged payee's old key counts under the payee it is now.
        let payeeKey = samePayees?[payeeKey] ?? payeeKey
        for item in transactions where item.transaction.payeeKey == payeeKey {
            guard item.analysis != nil, let date = item.transaction.date, let amount = item.transaction.amount.decimal,
                  span?.contains(date) ?? true else { continue }
            // Newest first, so the first one counted is the last made.
            if last == nil { last = item.transaction }
            let currency = item.transaction.currency
            var total = byCurrency[currency] ?? CurrencyTotal(currency: currency)
            switch (item.transaction.direction, item.analysis?.kind) {
            case (.credit, .refund): total.refunded += amount
            case (.credit, _): total.received += amount
            default: total.paid += amount
            }
            total.count += 1
            byCurrency[currency] = total
            since = min(since ?? date, date)
        }
        return PayeeTotals(totals: byCurrency.values.sorted { $0.paid > $1.paid }, since: since, last: last)
    }
}

/// Which transactions a list shows, picked from the kept history by the Worker's own decisions
/// as its list and search pick them, so a list and the analysis it came from agree.
nonisolated enum TransactionQuery: Hashable, Sendable {
    /// Every record, cancelled and scheduled ones too, when any of its dates is in the period or it
    /// has none (finance_list_transactions).
    case recent(accountId: String?, status: TransactionStatus? = nil)
    /// The transactions the analysis counts, by the date it gives them, matching a text, payee
    /// or category (finance_search_transactions). `categoryList` keeps a category to one payee
    /// list: people, transfers and uncategorised are both spending and income categories.
    case search(query: String?, payeeKey: String?, category: Category?, categoryList: MoneyDirection? = nil, accountId: String?)

    /// The payee listed, when this is one payee's transactions.
    var payeeKey: String? {
        if case .search(nil, let payeeKey?, nil, _, _) = self { payeeKey } else { nil }
    }

    var accountId: String? {
        switch self {
        case .recent(let accountId, _), .search(_, _, _, _, let accountId): accountId
        }
    }
}

nonisolated extension Snapshot {
    /// The transactions `query` picks in `span` (nil: the whole history kept), newest first.
    func transactions(_ query: TransactionQuery, in span: DaySpan?) -> [HistoryTransaction] {
        switch query {
        case .recent(let accountId, let status):
            return transactions.filter { item in
                let transaction = item.transaction
                if let accountId, transaction.accountId != accountId { return false }
                if let status, transaction.status != status { return false }
                return item.touches(span)
            }
        case .search(let text, let payeeKey, let category, let categoryList, let accountId):
            let needle = text?.lowercased()
            // A key from before two payees were decided to be one finds the payee it now counts under.
            let payee = payeeKey.map { samePayees?[$0] ?? $0 }
            return transactions.filter { item in
                guard let analysis = item.analysis, let date = item.transaction.date else { return false }
                let transaction = item.transaction
                if let span, !span.contains(date) { return false }
                if let accountId, transaction.accountId != accountId { return false }
                if let category, analysis.category != category { return false }
                if let categoryList, analysis.categoryList != categoryList { return false }
                if let payee, transaction.payeeKey != payee { return false }
                guard let needle else { return true }
                return [transaction.counterparty, transaction.description, transaction.reference,
                        transaction.paymentReference, transaction.bankTransactionDescription, transaction.note]
                    .compactMap { $0 }
                    .joined(separator: " ")
                    .lowercased()
                    .contains(needle)
            }
        }
    }

    /// What may be missing from what `query` picks in `span`, in the footer's words: as the
    /// Worker's coverage for the same list or search.
    func freshness(_ query: TransactionQuery, in span: DaySpan?) -> Freshness {
        let accountId = query.accountId
        let start = accountId.map { storedFrom?[$0] } ?? knownFrom
        var reasons: [IncompleteReason] = []
        if let span, let start, span.from < start { reasons.append(.history_unavailable) }
        if accountErrors?.contains(where: { accountId == nil || $0.accountId == accountId }) == true {
            reasons.append(.not_synced)
        }
        // Only a search leaves records out, counting those of the account and period asked.
        if case .search = query {
            let left = Set(transactions.lazy
                .filter { accountId == nil || $0.transaction.accountId == accountId }
                .filter { $0.touches(span) }
                .compactMap(\.leftOut))
            if left.contains(.missingDate) { reasons.append(.missing_dates) }
            if left.contains(.unknownStatus) { reasons.append(.unknown_status) }
        }
        return Freshness(dataAsOf: dataAsOf, incompleteReasons: reasons, dataStartsOn: start)
    }
}

nonisolated extension HistoryTransaction {
    /// Whether the Worker reads it for `span`: any of its dates is in it, or it has none.
    func touches(_ span: DaySpan?) -> Bool {
        guard let span else { return true }
        let dates = [transaction.transactionDate, transaction.bookingDate, transaction.valueDate].compactMap { $0 }
        return dates.isEmpty || dates.contains(where: span.contains)
    }

    /// The payee's category list that decides this transaction's category, as the Worker says;
    /// for a record no total counts, the list for money its way.
    var categoryDirection: MoneyDirection {
        analysis?.categoryList ?? MoneyDirection(transaction.direction)
    }

    /// The payee's category for that list, as the transaction came with it.
    var knownCategory: Transaction.PayeeCategory? {
        categoryDirection == .out ? transaction.payeeCategory : transaction.payeeIncomeCategory
    }
}

/// One row of a list: a transaction, or both sides of a move between the owner's accounts.
nonisolated struct HistoryRow: Identifiable, Hashable, Sendable {
    /// The transaction shown; for a move shown whole, the side the money left.
    let item: HistoryTransaction
    /// The side the money arrived on, when both sides are in the list and shown as this one row.
    let arrival: HistoryTransaction?

    var id: String { item.id }
}

nonisolated extension Array where Element == HistoryTransaction {
    /// These transactions as list rows, in their order: a move whose two sides are both here is
    /// one row where the money left; one side alone (the other in another account, or out of
    /// the period) stays a row of its own. `hidingTransfers` leaves moves out altogether.
    func rows(hidingTransfers: Bool = false) -> [HistoryRow] {
        if hidingTransfers { return filter { !$0.isTransfer }.map { HistoryRow(item: $0, arrival: nil) } }
        let transfers = Dictionary(filter(\.isTransfer).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return compactMap { item in
            let other = item.isTransfer ? item.transferWith.flatMap { transfers[$0] } : nil
            // The arrival is shown with the side that left.
            if other != nil && item.transaction.direction != .debit { return nil }
            return HistoryRow(item: item, arrival: other)
        }
    }
}

/// Spending added up to the end of one day of the month.
nonisolated struct DayTotal: Identifiable, Sendable {
    /// The day of the month, from 1.
    let day: Int
    let total: Double
    var id: Int { day }
}

nonisolated extension Snapshot {
    /// What went out in `currency` over `span`, added up day by day, as the cash flow counts
    /// spending: everything the analysis counts but income, money back and moves between the
    /// owner's own accounts.
    func spentByDay(_ currency: String, in span: DaySpan) -> [DayTotal] {
        var byDay: [Day: Decimal] = [:]
        for item in transactions where item.transaction.currency == currency {
            guard let kind = item.analysis?.kind, let date = item.transaction.date, span.contains(date),
                  let amount = item.transaction.amount.decimal else { continue }
            switch kind {
            case .income, .refund, .internal_transfer: continue
            case .spending, .fee, .cash_withdrawal, .unknown: byDay[date, default: 0] += amount
            }
        }
        var totals: [DayTotal] = []
        var total: Decimal = 0
        var day = span.from
        var number = 1
        while day <= span.to {
            total += byDay[day] ?? 0
            totals.append(DayTotal(day: number, total: total.double))
            day = day.adding(days: 1)
            number += 1
        }
        return totals
    }
}
