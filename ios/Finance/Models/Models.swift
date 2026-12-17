import Foundation

// The JSON API's answers (GET /api/v1 lists their schemas). Amounts stay exact decimal strings
// until they are shown; currencies are never combined.

/// A value the API may add to later: one this app doesn't know decodes as `unknown` instead of
/// failing the whole answer.
nonisolated protocol LenientEnum: RawRepresentable, Decodable, Sendable where RawValue == String {
    static var unknown: Self { get }
}

nonisolated extension LenientEnum {
    init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

/// Money in or out.
nonisolated enum MoneyDirection: String, LenientEnum, Hashable, CaseIterable, Identifiable {
    case out, `in`, unknown
    static var allCases: [Self] { [.out, .in] }
    var id: Self { self }

    /// Money in for a credit, else money out.
    init(_ direction: Direction) {
        self = direction == .credit ? .in : .out
    }

    /// The payee category list for money this way: spending categories for money out, income ones for money in.
    var categoriesName: String {
        self == .in ? String(localized: "Income") : String(localized: "Spending")
    }

    /// For AmountText: money in is shown as a credit.
    var transactionDirection: Direction {
        switch self {
        case .in: .credit
        case .out: .debit
        case .unknown: .unknown
        }
    }
}

/// What spending and income totals are grouped by.
nonisolated enum BreakdownGrouping: String, Hashable, Sendable, CaseIterable, Identifiable {
    case category, payee, account, kind, bank_category
    var id: Self { self }
    var name: String {
        switch self {
        case .category: String(localized: "Categories")
        case .payee: String(localized: "Payees")
        case .account: String(localized: "Accounts")
        case .kind: String(localized: "Kinds")
        case .bank_category: String(localized: "Bank's Types")
        }
    }
}

/// What totals are compared with.
nonisolated enum Comparison: String, Hashable, Sendable, CaseIterable, Identifiable {
    case previous_period, previous_year, none
    var id: Self { self }
    var name: String {
        switch self {
        case .previous_period: String(localized: "Previous Period")
        case .previous_year: String(localized: "Same Period Last Year")
        case .none: String(localized: "No Comparison")
        }
    }

    /// Follows a change badge, as in "+5% vs. last year"; nil without a comparison.
    var versus: String? {
        switch self {
        case .previous_period: String(localized: "vs. previous period")
        case .previous_year: String(localized: "vs. last year")
        case .none: nil
        }
    }
}

/// A bank login for a person or for a business.
nonisolated enum PSUType: String, LenientEnum, Hashable, Encodable {
    case personal, business, unknown
    var name: String {
        switch self {
        case .personal: String(localized: "Personal")
        case .business: String(localized: "Business")
        case .unknown: String(localized: "Unknown")
        }
    }
}

// MARK: Accounts and balances

nonisolated struct Account: Decodable, Hashable, Sendable, Identifiable {
    let accountId: String
    let institution: String
    let country: String
    let currency: String
    let name: String?
    let product: String?
    let description: String?
    let usage: String?
    let cashAccountType: String
    let connectionId: String?
    /// The owner's own name for the account, set in the app or by an agent: the account's, not
    /// the bank's ("Pro" for Revolut Pro), so it takes the place of the bank's label only.
    let nickname: String?
    /// The last four characters of its IBAN or number (a card's last digits); never the whole.
    let numberEnding: String?

    var id: String { accountId }

    /// This account with the owner's name for it changed.
    func named(_ nickname: String?) -> Account {
        Account(
            accountId: accountId, institution: institution, country: country, currency: currency, name: name,
            product: product, description: description, usage: usage, cashAccountType: cashAccountType,
            connectionId: connectionId, nickname: nickname, numberEnding: numberEnding
        )
    }

    var title: String {
        Self.title(nickname: nickname, product: product, description: description, cashAccountType: cashAccountType)
    }

    /// The owner's name for the account, else its own label, else its type: wherever an account shows.
    static func title(nickname: String?, product: String?, description: String?, cashAccountType: String) -> String {
        nickname ?? product ?? description ?? typeName(cashAccountType)
    }

    var typeName: String { Self.typeName(cashAccountType) }

    /// The number's ending as the app shows it: "•••• 6278".
    var maskedNumber: String? { numberEnding.map { "•••• \($0)" } }

    static func typeName(_ cashAccountType: String) -> String {
        switch cashAccountType {
        case "current": String(localized: "Current account")
        case "card": String(localized: "Card")
        case "savings": String(localized: "Savings")
        case "loan": String(localized: "Loan")
        case "cash": String(localized: "Cash account")
        default: String(localized: "Account")
        }
    }

    var symbol: String {
        switch cashAccountType {
        case "card": "creditcard.fill"
        case "savings": "banknote.fill"
        case "loan": "building.columns.fill"
        default: "wallet.bifold.fill"
        }
    }
}

nonisolated enum ConnectionState: String, LenientEnum {
    case active, expiring_soon, expired, needs_reconnect, unavailable, unknown

    /// Its accounts stop updating until the owner renews access.
    var needsAttention: Bool { self == .expired || self == .needs_reconnect }

    var name: String {
        switch self {
        case .active: String(localized: "Connected")
        case .expiring_soon: String(localized: "Expiring soon")
        case .expired: String(localized: "Expired")
        case .needs_reconnect: String(localized: "Needs reconnecting")
        case .unavailable: String(localized: "Unavailable")
        case .unknown: String(localized: "Unknown state; update the app")
        }
    }
}

nonisolated struct ConnectionSummary: Decodable, Hashable, Sendable {
    let institution: String?
    let country: String?
    let state: ConnectionState
    let consentExpiresAt: String?
}

nonisolated struct AccountsResponse: Decodable, Sendable {
    let accounts: [Account]
    let connections: [ConnectionSummary]
    let dataAsOf: String

    var freshness: Freshness { Freshness(dataAsOf: dataAsOf) }
}


nonisolated struct Balance: Decodable, Hashable, Sendable {
    let accountId: String
    let institution: String
    let country: String
    let currency: String
    let amount: String
    let balanceType: String
    let referenceDate: Day?

    /// The few kinds the app shows for every bank alike, whatever the bank calls them.
    enum Kind: Int, Comparable, Sendable {
        /// What the bank has booked.
        case balance
        /// What can be spent now: the balance less money held, plus any overdraft.
        case available
        /// The arranged overdraft, or a card's credit limit.
        case limit

        var name: String {
            switch self {
            case .balance: String(localized: "Balance")
            case .available: String(localized: "Available")
            case .limit: String(localized: "Limit")
            }
        }

        static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
    }

    /// Every balance type, best answer to "how much is in the account" first, with the kind it
    /// shows as: nil for those the app leaves out (opening, value-dated, a bank's own "other").
    private static let types: [(type: String, kind: Kind?)] = [
        ("interim_booked", .balance), ("closing_booked", .balance), ("instant", .balance),
        ("interim_available", .available), ("closing_available", .available), ("expected", .balance),
        ("forward_available", .available), ("opening_booked", nil), ("opening_available", nil),
        ("value_date", nil), ("previously_closed_booked", nil), ("informational", .limit), ("other", nil),
    ]

    /// Lower is better; a type the app doesn't know comes last.
    private var rank: Int { Self.types.firstIndex { $0.type == balanceType } ?? Self.types.count }
    var kind: Kind? { Self.types.first { $0.type == balanceType }?.kind ?? nil }

    /// An account's balances as the app shows them, the same for every bank: the best one of
    /// each kind, in order; Available only when it differs from Balance, and a limit only when
    /// there is one. An account with none of these kinds shows its best balance as Balance.
    static func lines(_ balances: [Balance]) -> [Line] {
        var best: [Kind: Balance] = [:]
        for balance in balances {
            guard let kind = balance.kind else { continue }
            if let kept = best[kind], kept.rank <= balance.rank { continue }
            best[kind] = balance
        }
        if best.isEmpty, let any = balances.min(by: { $0.rank < $1.rank }) { return [Line(kind: .balance, balance: any)] }
        if let booked = best[.balance], let available = best[.available], booked.value == available.value {
            best[.available] = nil
        }
        if let limit = best[.limit], limit.value == 0 { best[.limit] = nil }
        return best.sorted { $0.key < $1.key }.map { Line(kind: $0.key, balance: $0.value) }
    }

    /// One of an account's balances as the app shows it, with the kind it shows as.
    struct Line: Hashable, Sendable {
        let kind: Kind
        let balance: Balance
    }

    private var value: Decimal? { amount.decimal }
}

nonisolated struct AccountProblem: Decodable, Hashable, Sendable {
    let accountId: String
    let institution: String
    let country: String
    let code: String
    let message: String
}

nonisolated struct BalancesResponse: Decodable, Sendable {
    let balances: [Balance]
    let errors: [AccountProblem]
    let dataAsOf: String?
}

// MARK: Transactions

/// Credit is money in, debit money out.
nonisolated enum Direction: String, LenientEnum {
    case credit, debit, unknown
}

/// A transaction's lifecycle status.
nonisolated enum TransactionStatus: String, LenientEnum, Hashable, CaseIterable {
    case booked, pending, held, scheduled, cancelled, rejected, other
    static var unknown: Self { .other }

    var name: String {
        switch self {
        case .booked: String(localized: "Booked")
        case .pending: String(localized: "Pending")
        case .held: String(localized: "Held")
        case .scheduled: String(localized: "Scheduled")
        case .cancelled: String(localized: "Cancelled")
        case .rejected: String(localized: "Rejected")
        case .other: String(localized: "Other")

        }
    }
}

nonisolated struct Transaction: Decodable, Hashable, Sendable {
    let accountId: String
    let amount: String
    let currency: String
    let direction: Direction
    let status: TransactionStatus
    let transactionDate: Day?
    let bookingDate: Day?
    let valueDate: Day?
    /// The day the analysis places it on, and lists sort it by: the transaction date, else the
    /// earlier of booking and value date, as the Worker decides it. Nil only when it has none.
    let date: Day?
    let counterparty: String?
    let description: String?
    let reference: String?
    let paymentReference: String?
    let originalAmount: String?
    let originalCurrency: String?
    let bankTransactionDescription: String?
    /// The owner's own note on it, in their words; search matches it as it matches the bank's text.
    let note: String?
    let payee: String
    let payeeKey: String
    /// The payee's category as stored when this page loaded; nil while none is decided.
    let payeeCategory: PayeeCategory?
    /// The payee's income category (for money it sends) as stored when this page loaded.
    let payeeIncomeCategory: PayeeCategory?
    /// The payee as the bank named it, when that name counts as `payee` (a merged name).
    let bankPayee: BankPayee?
    /// For a move between the owner's own accounts, its other side when found: the account it
    /// went to or came from, and what arrived or left there.
    let otherSide: OtherSide?

    /// The other side of a move between the owner's own accounts, as the Worker links it.
    struct OtherSide: Decodable, Hashable, Sendable {
        let accountId: String
        let date: Day
        let amount: String
        let currency: String
    }

    /// The other side, when what arrived or left there is not this amount: another currency, or a fee.
    var otherSideIfDifferent: OtherSide? {
        guard let otherSide, otherSide.currency != currency || otherSide.amount.decimal != amount.decimal else { return nil }
        return otherSide
    }

    struct BankPayee: Decodable, Hashable, Sendable {
        let payeeKey: String
        let payee: String
    }

    /// A payee's decided spending or income category, and who decided it.
    struct PayeeCategory: Decodable, Hashable, Sendable {
        let category: Category
        let source: CategorySource
    }

    var isPending: Bool { status == .pending || status == .held }
}

/// A transaction as the analysis sees it: with kind and category.
nonisolated struct AnalyzedTransaction: Decodable, Hashable, Sendable {
    let accountId: String
    let date: Day
    let amount: String
    let currency: String
    let direction: Direction
    let status: TransactionStatus
    let payee: String
    let payeeKey: String
    let kind: Kind
    let category: Category?
    let description: String?
    let reference: String?
    /// The owner's own note on it.
    let note: String?
}

// MARK: Analysis

nonisolated struct Change: Decodable, Hashable, Sendable {
    let amount: String
    let percent: String?

    /// What a change badge shows: the percentage and the amount; nil without a percentage, or
    /// when nothing moved.
    var badge: (percent: String, amount: Decimal)? {
        guard let percent, let value = amount.decimal, value != 0 else { return nil }
        return (percent, value)
    }
}

nonisolated struct CashFlowTotals: Decodable, Hashable, Sendable {
    let income: String
    let spending: String
    /// Money given back by payees paid; not in `income`, but `net` counts it.
    let refunds: String
    /// income + refunds − spending.
    let net: String
    let transactions: Int
}

nonisolated struct CashFlowResponse: Decodable, Sendable {
    struct Comparison: Decodable, Sendable {
        let changeByCurrency: [String: [String: Change]]
    }

    let totalsByCurrency: [String: CashFlowTotals]
    let comparison: Comparison?
    let complete: Bool
    let incompleteReasons: [IncompleteReason]
    let dataAsOf: String?
    let lateAccounts: [LateAccount]?

    var freshness: Freshness { Freshness(dataAsOf: dataAsOf, incompleteReasons: incompleteReasons, lateAccounts: lateAccounts) }
}

nonisolated struct BreakdownGroup: Decodable, Hashable, Sendable, Identifiable {
    let key: String
    let label: String
    let total: String
    let count: Int
    let sharePercent: String
    let change: Change?

    var id: String { key }

    /// The category, when the breakdown is by category.
    var category: Category? { Category(rawValue: key) }

    func name(groupedBy grouping: BreakdownGrouping) -> String {
        switch grouping {
        case .category: category?.name ?? label
        case .kind: Kind(rawValue: key)?.name ?? label
        case .bank_category: label.prefix(1).uppercased() + label.dropFirst()
        case .payee, .account: label
        }
    }
}

nonisolated struct BreakdownCurrency: Decodable, Sendable {
    struct Others: Decodable, Sendable {
        let groups: Int
        let total: String
        let count: Int
    }

    let total: String
    let count: Int
    let groups: [BreakdownGroup]
    let otherGroups: Others?
    let change: Change?
}

nonisolated struct BreakdownResponse: Decodable, Sendable {
    let byCurrency: [String: BreakdownCurrency]
    let complete: Bool
    let incompleteReasons: [IncompleteReason]
    let dataAsOf: String?
    let lateAccounts: [LateAccount]?

    var freshness: Freshness { Freshness(dataAsOf: dataAsOf, incompleteReasons: incompleteReasons, lateAccounts: lateAccounts) }
}

nonisolated struct RecurringPayment: Decodable, Hashable, Sendable, Identifiable {
    enum AmountPattern: String, LenientEnum {
        case fixed, variable
        static var unknown: Self { .variable }
        var name: String { self == .fixed ? String(localized: "Fixed") : String(localized: "Varies") }
    }

    enum Trend: String, LenientEnum {
        case rising, falling, stable, unknown
        var name: String {
            switch self {
            case .rising: String(localized: "Rising")
            case .falling: String(localized: "Falling")
            case .stable: String(localized: "Stable")
            case .unknown: String(localized: "Unknown")
            }
        }
    }

    enum Status: String, LenientEnum {
        case active, stopped, unknown
    }

    /// What a regular payment not seen past its expected date most likely means, as the Worker judges it.
    enum Overdue: String, LenientEnum {
        /// Income, or a move between own accounts: worth a look.
        case missed
        /// A payment out to others: most often cancelled, for information.
        case looks_stopped
        case unknown
    }

    let payee: String
    let payeeKey: String
    let direction: MoneyDirection
    let kind: Kind
    let currency: String
    let cadence: String
    let typicalAmount: String
    let lastAmount: String
    let amountPattern: AmountPattern
    let trend: Trend
    let monthlyEquivalent: String
    let occurrences: Int
    let firstDate: Day
    let lastDate: Day
    let nextExpectedDate: Day
    let status: Status
    /// Active, but not seen for more than a few days after its expected date, as the Worker judges it.
    let overdue: Overdue?
    let accountIds: [String]
    let bankCategory: String?

    var id: String { Self.id(payeeKey, direction, currency) }
    static func id(_ payeeKey: String, _ direction: MoneyDirection, _ currency: String) -> String {
        "\(payeeKey)|\(direction.rawValue)|\(currency)"
    }
    var isIncoming: Bool { direction == .in }
    var isStopped: Bool { status == .stopped }

    var cadenceName: String {
        switch cadence {
        case "weekly": String(localized: "Weekly")
        case "fortnightly": String(localized: "Every two weeks")
        case "monthly": String(localized: "Monthly")
        case "quarterly": String(localized: "Quarterly")
        case "yearly": String(localized: "Yearly")
        default: cadence.capitalized
        }
    }
}

nonisolated struct UpcomingPayment: Decodable, Hashable, Sendable {
    let date: Day
    let payee: String
    let payeeKey: String
    let direction: MoneyDirection
    let kind: Kind
    let amount: String
    let currency: String
    let late: Bool?

    /// The recurring payment it is the next of.
    var recurringID: String { RecurringPayment.id(payeeKey, direction, currency) }
}

nonisolated struct RecurringResponse: Decodable, Sendable {
    struct Monthly: Decodable, Sendable {
        let out: String
        let `in`: String
    }

    let recurring: [RecurringPayment]
    let monthlyByCurrency: [String: Monthly]
    let upcoming: [UpcomingPayment]?
    let complete: Bool
    let incompleteReasons: [IncompleteReason]
    let dataAsOf: String?

    var freshness: Freshness { Freshness(dataAsOf: dataAsOf, incompleteReasons: incompleteReasons) }

    /// The recurring payments by id, for the upcoming payments that open one.
    var recurringByID: [String: RecurringPayment] {
        Dictionary(recurring.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

/// What kind of thing a finding points at.
nonisolated enum FindingType: String, LenientEnum, Hashable {
    case possible_duplicate, fee, price_increase, missed_recurring, unusual_amount, large_payment, new_payee, unknown

    var title: String {
        switch self {
        case .possible_duplicate: String(localized: "Possible duplicate")
        case .fee: String(localized: "Fee")
        case .price_increase: String(localized: "Price increase")
        case .missed_recurring: String(localized: "Missed payment")
        case .unusual_amount: String(localized: "Unusual amount")
        case .large_payment: String(localized: "Large payment")
        case .new_payee: String(localized: "New payee")
        case .unknown: String(localized: "Other")
        }
    }

    var symbol: String {
        switch self {
        case .possible_duplicate: "square.on.square"
        case .fee: "percent"
        case .price_increase: "arrow.up.right"
        case .missed_recurring: "calendar.badge.exclamationmark"
        case .unusual_amount: "exclamationmark.triangle"
        case .large_payment: "arrow.up.circle"
        case .new_payee: "person.badge.plus"
        case .unknown: "questionmark.circle"
        }
    }
}

nonisolated struct Finding: Decodable, Hashable, Sendable {
    let type: FindingType
    let detail: String
    let payee: String?
    let payeeKey: String?
    let currency: String
    let amount: String?
    let date: Day?
    /// For a missed recurring payment: income (in) or a payment (out).
    let direction: MoneyDirection?
    /// Whether the owner should act on it, as the Worker judges it: false for a payee never paid
    /// before, or a regular payment out to others not seen since due (most often cancelled).
    let needsYou: Bool
    let transactions: [AnalyzedTransaction]
}

nonisolated struct ReviewResponse: Decodable, Hashable, Sendable {
    let findings: [Finding]
    let complete: Bool
    let incompleteReasons: [IncompleteReason]
    let dataAsOf: String?

    var freshness: Freshness { Freshness(dataAsOf: dataAsOf, incompleteReasons: incompleteReasons) }
}

// MARK: Payee categories

/// Who chose a payee's category; none yet when the payee is undecided.
nonisolated enum CategorySource: String, LenientEnum {
    /// kind: follows from the kind (fees, cash, own transfers), or money_back from the bank's cashback wording.
    case you, model, kind, unknown

    var chosenBy: String {
        switch self {
        case .you: String(localized: "You")
        case .model: String(localized: "Model")
        case .kind: String(localized: "The bank's wording or the kind")
        case .unknown: String(localized: "Nobody yet")
        }
    }
}

nonisolated enum PayeeFilter: String, Hashable, Sendable, CaseIterable, Identifiable {
    case all, undecided, model
    var id: Self { self }
    var name: String {
        switch self {
        case .all: String(localized: "All")
        case .undecided: String(localized: "Undecided")
        case .model: String(localized: "By Model")
        }
    }
}

nonisolated struct PayeeCategory: Decodable, Hashable, Sendable, Identifiable {
    let payeeKey: String
    let payee: String
    let category: Category
    let source: CategorySource?
    /// Set in the other list: the owner's Transfers there decides this direction's money too,
    /// until the owner sets this list's own category.
    let fromList: MoneyDirection?
    let modelChoice: Category?
    let confidence: Double?
    let transactions: Int
    let lastDate: Day
    /// Other names decided to count as this payee.
    let alsoKnownAs: [OtherName]?

    struct OtherName: Decodable, Hashable, Sendable, Identifiable {
        let payeeKey: String
        let payee: String
        let source: CategorySource
        var id: String { payeeKey }
    }

    var id: String { payeeKey }
    var isYours: Bool { source == .you }
    var chosenBy: String { (source ?? .unknown).chosenBy }
}

nonisolated struct PayeesResponse: Decodable, Equatable, Sendable {
    struct Totals: Decodable, Equatable, Sendable {
        let payees: Int
        let byYou: Int
        let byModel: Int
        /// Money back by the bank's cashback wording, until the model or the owner decides.
        let byWording: Int
        let undecided: Int
    }

    let payees: [PayeeCategory]
    let totals: Totals
    let dataAsOf: String?
}

/// Both payee lists from one read: spending categories (out) and income categories (in).
nonisolated struct PayeeListsResponse: Decodable, Sendable {
    let out: PayeesResponse
    let `in`: PayeesResponse
}

nonisolated struct SetCategoryRequest: Encodable, Sendable {
    let payeeKey: String
    let direction: MoneyDirection
    let category: Category?

    // `category: null` hands the payee back to the model, so null must be sent, not left out.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(payeeKey, forKey: .payeeKey)
        try container.encode(direction.rawValue, forKey: .direction)
        if let category { try container.encode(category.rawValue, forKey: .category) } else { try container.encodeNil(forKey: .category) }
    }

    enum CodingKeys: String, CodingKey { case payeeKey, direction, category }
}

nonisolated struct SetCategoryResponse: Decodable, Sendable {
    let payeeKey: String
    let category: Category?
}

nonisolated struct SetSamePayeeRequest: Encodable, Sendable {
    let payeeKey: String
    let sameAsKey: String?

    // `sameAsKey: null` keeps the payee apart, so null must be sent, not left out.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(payeeKey, forKey: .payeeKey)
        try container.encode(sameAsKey, forKey: .sameAsKey)
    }

    enum CodingKeys: String, CodingKey { case payeeKey, sameAsKey }
}

nonisolated struct SetAccountNameRequest: Encodable, Sendable {
    let name: String?

    // `name: null` clears the name, so null must be sent, not left out.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(name, forKey: .name)
    }

    enum CodingKeys: String, CodingKey { case name }
}

nonisolated struct SetAccountNameResponse: Decodable, Sendable {
    let accountId: String
    let name: String?
}

nonisolated struct SetTransactionNoteRequest: Codable, Sendable {
    let note: String?

    // `note: null` clears the note, so null must be sent, not left out.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(note, forKey: .note)
    }

    enum CodingKeys: String, CodingKey { case note }
}

nonisolated struct SetTransactionNoteResponse: Codable, Sendable {
    let id: String
    /// The note as saved: on one line, trimmed. Nil once cleared.
    let note: String?
}

/// Every note of the owner's (GET /notes), newest first.
nonisolated struct NotesResponse: Decodable, Sendable {
    let notes: [OwnerNote]
    let dataAsOf: String?
}

/// A note with the transaction it is on, or the copy kept of one the bank no longer returns.
nonisolated struct OwnerNote: Decodable, Hashable, Sendable, Identifiable {
    /// The transaction's id, or the id it had: clears the note either way.
    let id: String
    let note: String
    /// True when the bank no longer returns the transaction and no single one is clearly it.
    let unattached: Bool?
    let transaction: NotedTransaction

    var isAttached: Bool { unattached != true }

    /// What the note's transaction was: as now, or as kept when last noted.
    nonisolated struct NotedTransaction: Decodable, Hashable, Sendable {
        let accountId: String
        let date: Day?
        let amount: String
        let currency: String
        let direction: Direction
        let status: TransactionStatus
        let payee: String
        let description: String?
    }
}

nonisolated struct SetSamePayeeResponse: Decodable, Sendable {
    let payeeKey: String
    let sameAsKey: String?
}

// MARK: Setup

nonisolated struct ConnectionAccount: Decodable, Hashable, Sendable {
    let accountId: String
    let currency: String
    let cashAccountType: String
    let product: String?
    let description: String?
    /// The owner's own name for the account, as on `Account`.
    let nickname: String?

    var title: String {
        Account.title(nickname: nickname, product: product, description: description, cashAccountType: cashAccountType)
    }
}

nonisolated struct Connection: Decodable, Hashable, Sendable, Identifiable {
    let institution: String?
    let country: String?
    let state: ConnectionState
    let consentExpiresAt: String?
    let connectionId: String
    let psuType: PSUType?
    let connectedAt: String?
    let accounts: [ConnectionAccount]?

    var id: String { connectionId }
    var name: String { institution ?? String(localized: "Bank") }
    var expiresAt: Date? { Timestamp.parse(consentExpiresAt) }
}

nonisolated struct ConnectionProblem: Decodable, Hashable, Sendable {
    let banks: String
    let problem: SyncProblem
}

/// Why banks could not be read, as the Worker sorts it.
nonisolated enum SyncProblem: String, LenientEnum, Hashable {
    case consent_ended, worker_credentials_wrong, bank_limit_reached, temporary, no_bank_connected, too_many_accounts, other
    static var unknown: Self { .other }

    var text: String {
        switch self {
        case .consent_ended: String(localized: "Access ended; reconnect the bank.")
        case .worker_credentials_wrong: String(localized: "The Worker's provider credentials are wrong.")
        case .bank_limit_reached: String(localized: "The bank's daily limit was reached.")
        case .temporary: String(localized: "A temporary problem; the next sync retries.")
        case .no_bank_connected: String(localized: "No bank is connected.")
        case .too_many_accounts: String(localized: "Too many accounts to sync.")
        case .other: String(localized: "Something went wrong; the Worker's logs say more.")
        }
    }
}

nonisolated struct StatusResponse: Decodable, Sendable {
    struct Store: Decodable, Sendable {
        struct LastSync: Decodable, Sendable {
            let finishedAt: String
            let trigger: String
            let problems: [SyncProblem]
        }

        struct StaleAccount: Decodable, Sendable {
            let accountId: String
            let institution: String
            let lastSyncedAt: String?
        }

        let available: Bool
        let coveredFrom: String?
        let lastSync: LastSync?
        let staleAccounts: [StaleAccount]?
        let failure: String?
        let help: String?
    }

    struct Alerts: Decodable, Sendable { let configured: Bool }

    let store: Store
    let alerts: Alerts
    let connections: [Connection]
    let connectionErrors: [ConnectionProblem]
}

nonisolated struct BanksResponse: Decodable, Sendable {
    let banks: [String]
    let total: Int
}

/// What connecting a bank takes.
nonisolated struct ConnectRequest: Encodable, Sendable {
    let country: String
    /// Nil where the owner picks the bank on the page the link opens (the UK).
    let bank: String?
    let psuType: PSUType
}


/// A bank login link, or the banks a name fits when it fits more than one (choose_bank).
nonisolated struct ConnectResponse: Decodable, Sendable {
    enum Outcome: String, LenientEnum {
        case link, choose_bank, unknown
    }

    let result: Outcome
    let link: URL?
    let banks: [String]?
    let total: Int?
}

nonisolated struct OneTimeLink: Decodable, Sendable {
    let link: URL
}

nonisolated struct SyncRun: Decodable, Sendable {
    enum State: String, LenientEnum {
        /// running: queued or under way; other: a Workflow status the Worker doesn't name.
        case running, complete, skipped, not_found, failed, other
        static var unknown: Self { .other }

        var isInProgress: Bool { self == .running || self == .other }
    }

    let id: String
    let state: State
    /// Why a failed run failed.
    let error: String?
}

/// The API's error body: `{ error, message }`.
nonisolated struct APIErrorBody: Decodable, Sendable {
    let error: String
    let message: String
}

/// Why an answer may be partial.
nonisolated enum IncompleteReason: String, LenientEnum, Hashable {
    case history_unavailable, not_synced, missing_dates, unknown_status, unknown
}

/// An account whose history starts after the range asked about: its days before `storedFrom`
/// are unknown, not zero (the Worker's `lateAccounts`).
nonisolated struct LateAccount: Decodable, Sendable {
    let storedFrom: Day
}

/// How current an answer is, and why it may be partial.
nonisolated struct Freshness: Sendable {
    var dataAsOf: String?
    var incompleteReasons: [IncompleteReason] = []
    var dataStartsOn: Day?

    init(dataAsOf: String? = nil, incompleteReasons: [IncompleteReason] = [], dataStartsOn: Day? = nil) {
        self.dataAsOf = dataAsOf
        self.incompleteReasons = incompleteReasons
        self.dataStartsOn = dataStartsOn
    }

    /// The latest date any late account is stored from: before it, some banks shared nothing.
    init(dataAsOf: String?, incompleteReasons: [IncompleteReason], lateAccounts: [LateAccount]?) {
        self.init(dataAsOf: dataAsOf, incompleteReasons: incompleteReasons, dataStartsOn: lateAccounts?.map(\.storedFrom).max())
    }

    /// Why the figures may be partial, in words; nil when they are complete.
    var explanation: String? {
        guard !incompleteReasons.isEmpty else { return nil }
        return incompleteReasons.map { reason in
            switch reason {
            case .history_unavailable:
                if let dataStartsOn { String(localized: "Some banks only shared history from \(dataStartsOn.formatted).") }
                else { String(localized: "Some banks didn't share history this far back.") }
            case .not_synced: String(localized: "Some accounts haven't synced yet.")
            case .missing_dates: String(localized: "Some transactions had no date and were left out.")
            case .unknown_status: String(localized: "Some transactions had an unknown status and were left out.")
            case .unknown: String(localized: "Some data may be missing.")
            }
        }.joined(separator: " ")
    }
}

