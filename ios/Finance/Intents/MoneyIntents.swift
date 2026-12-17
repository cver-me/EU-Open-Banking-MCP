import AppIntents
import SwiftUI

/// What Home answers first, asked from Siri or Shortcuts: how much is in the accounts. A tool,
/// so Siri AI can call it.
@AppIntent(.tool)
struct GetBalanceIntent: AppIntent {
    static let title: LocalizedStringResource = "Get Balance"
    static let description = IntentDescription(
        "Tells you how much is in your bank accounts, added up per currency.",
        searchKeywords: ["money", "accounts", "bank balance", "funds"]
    )
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Dependency private var model: AppModel
    @Dependency private var navigation: AppNavigation

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<[IntentCurrencyAmount]> & ProvidesDialog & ShowsSnippetView {
        if try await openIfLocked({ navigation.tab = .home }) {
            return .result(value: [], dialog: "Unlock Finance to see your balance.", view: Optional<AnswerSnippet>.none)
        }
        try FinanceIntentError.requireSignedIn(model)
        let ((accounts, balances), kept) = try await model.api.freshOrKept {
            async let accounts = model.loadAccounts()
            let balances = try await model.api.balances()
            return (try await accounts, balances)
        }
        let all = CurrencyPot.pots(accounts: accounts.accounts, balances: balances)
        // A currency none of whose accounts could be read still counts as unread.
        let unread = all.map(\.unread).reduce(0, +) + balances.errors.count
        let pots = all.filter { $0.unread < $0.lines.count }
        if try await openIfLocked({ navigation.tab = .home }) {
            return .result(value: [], dialog: "Unlock Finance to see your balance.", view: Optional<AnswerSnippet>.none)
        }
        guard !pots.isEmpty else {
            return .result(value: [], dialog: "No balance could be read from your banks.", view: Optional<AnswerSnippet>.none)
        }
        let amounts = pots.map { AnswerAmount(currency: $0.currency, amount: "\($0.total)") }
        let said = amounts.map { AmountText.format($0.amount, $0.currency) }.formatted(.list(type: .and))
        let notes = [
            kept ? FinanceIntentError.keptNote : nil,
            unread > 0 ? String(localized: "Some accounts couldn't be read, so it may be more.") : nil,
        ].compactMap(\.self)
        let note = notes.isEmpty ? nil : notes.joined(separator: " ")
        let snippet = AnswerSnippet(symbol: "banknote.fill", tint: .green, title: String(localized: "Balance"), amounts: amounts, note: note)
        return .result(
            value: amounts.map(\.value),
            dialog: IntentDialog(full: "You have \(said).\(note.map { " \($0)" } ?? "")", supporting: ""),
            view: snippet
        )
    }
}

/// How the month is going, asked from Siri or Shortcuts: spending in total or in one category.
/// A tool, so Siri AI can call it.
@AppIntent(.tool)
struct GetSpendingIntent: AppIntent {
    static let title: LocalizedStringResource = "Get Spending"
    static let description = IntentDescription(
        "Tells you how much you spent this month, last month or on any dates, in total or in one category, per currency. Money moved between your own accounts isn't spending.",
        searchKeywords: ["spent", "expenses", "costs", "budget"]
    )
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Period", description: "This month so far, or the whole of last month. For any other dates, use Dates instead.", default: .thisMonth)
    var period: SpendingPeriod

    @Parameter(title: "Dates", description: "Any other days, from the first to the last, such as October 2026, March to June 2025, or the whole of 2024. Leave it empty for this month or last month.")
    var dates: SpendingDates?

    @Parameter(title: "Category", description: "One kind of spending, such as groceries; leave it empty for all spending. For one shop, company or person, Get Payee Spending answers instead.")
    var category: SpendingCategory?

    static var parameterSummary: some ParameterSummary {
        Summary("Get spending on \(\.$category) \(\.$period)") {
            \.$dates
        }
    }

    @Dependency private var model: AppModel
    @Dependency private var navigation: AppNavigation

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<[IntentCurrencyAmount]> & ProvidesDialog & ShowsSnippetView {
        if try await openIfLocked({ navigation.tab = .spending }) {
            return .result(value: [], dialog: "Unlock Finance to see your spending.", view: Optional<AnswerSnippet>.none)
        }
        try FinanceIntentError.requireSignedIn(model)
        let span = try dates?.span ?? period.span
        let category = self.category
        // A month is compared with the period before, as Home compares the month. Other dates
        // aren't: years would be read twice over, and a comparison reaching before the history
        // would mark the answer incomplete.
        let comparison: Comparison = dates == nil ? .previous_period : .none
        let ((found, complete), kept) = try await model.api.freshOrKept { () async throws -> ([AnswerAmount], Bool) in
            if let category {
                let breakdown = try await model.api.spending(span, by: .category, direction: .out, comparedWith: comparison)
                let found = breakdown.byCurrency.compactMap { currency, data in
                    data.groups.first { $0.key == category.rawValue }.map { AnswerAmount(currency: currency, amount: $0.total, change: $0.change) }
                }
                return (found, breakdown.complete)
            }
            let flow = try await model.api.cashFlow(span, comparedWith: comparison)
            let found = flow.totalsByCurrency.map { currency, totals in
                AnswerAmount(currency: currency, amount: totals.spending, change: flow.comparison?.changeByCurrency[currency]?["spending"])
            }
            return (found, flow.complete)
        }
        if try await openIfLocked({ navigation.tab = .spending }) {
            return .result(value: [], dialog: "Unlock Finance to see your spending.", view: Optional<AnswerSnippet>.none)
        }
        let amounts = found.filter { ($0.amount.decimal ?? 0) != 0 }.sorted { $0.currency < $1.currency }
        let spent = amounts.map { AmountText.format($0.amount, $0.currency) }
        let shown = category.flatMap { Category(rawValue: $0.rawValue) }
        let what = shown.map { String(localized: " on \($0.name.lowercased())") } ?? ""
        let when = dates?.phrase ?? period.phrase
        let answer = spent.isEmpty
            ? String(localized: "You spent nothing\(what) \(when).")
            : String(localized: "You spent \(spent.formatted(.list(type: .and)))\(what) \(when).")
        let notes = [
            kept ? FinanceIntentError.keptNote : nil,
            complete ? nil : String(localized: "Some of your banks' data is missing, so it may be more."),
        ].compactMap(\.self)
        let note = notes.isEmpty ? nil : notes.joined(separator: " ")
        let snippet = AnswerSnippet(
            symbol: shown?.symbol ?? "chart.pie.fill",
            tint: shown?.color ?? .orange,
            title: shown?.name ?? String(localized: "Spending"),
            subtitle: dates?.title ?? period.title,
            amounts: amounts,
            // The Worker compares with the same number of days just before.
            comparison: dates == nil ? Comparison.previous_period.versus : nil,
            note: note
        )
        return .result(
            value: amounts.map(\.value),
            dialog: IntentDialog(full: "\(answer)\(note.map { " \($0)" } ?? "")", supporting: ""),
            view: snippet
        )
    }
}

enum SpendingPeriod: String, AppEnum {
    case thisMonth, lastMonth

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Period"
    static let caseDisplayRepresentations: [SpendingPeriod: DisplayRepresentation] = [
        .thisMonth: DisplayRepresentation(title: "This month", image: .init(systemName: "calendar")),
        .lastMonth: DisplayRepresentation(title: "Last month", image: .init(systemName: "calendar.badge.clock")),
    ]

    var phrase: String {
        switch self {
        case .thisMonth: String(localized: "this month")
        case .lastMonth: String(localized: "last month")
        }
    }

    var title: String {
        switch self {
        case .thisMonth: String(localized: "This month")
        case .lastMonth: String(localized: "Last month")
        }
    }

    /// As Home and the Spending tab count it.
    var span: DaySpan {
        switch self {
        case .thisMonth: Period.thisMonth.span
        case .lastMonth: Period.lastMonth.span
        }
    }
}

/// Any days to total spending over, written by Siri's model from what was asked ("in October",
/// "last year", "from March to June"): a value, not something the app stores.
@AppEntity(.generable)
struct SpendingDates {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Dates"

    @Property(title: "First Day", description: "The first day included, such as October 1, 2026 for October 2026.")
    var first: Date
    @Property(title: "Last Day", description: "The last day included, such as October 31, 2026 for October 2026. A last day after today counts up to today.")
    var last: Date

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(stringLiteral: title) }

    init() {}

    init(first: Date, last: Date) {
        self.first = first
        self.last = last
    }

    /// The days as the Worker takes them: the dates as the phone's calendar reads them, up to
    /// today. The Worker adds up at most ten years at a time (MAX_DATE_RANGE_DAYS).
    var span: DaySpan {
        get throws {
            let today = Day.today
            let from = Self.day(first), to = min(Self.day(last), today)
            guard from <= today else { throw FinanceIntentError.futureDates }
            guard from <= to else { throw FinanceIntentError.datesReversed }
            guard from.days(until: to) < 3_653 else { throw FinanceIntentError.tooManyDates }
            return DaySpan(from: from, to: to)
        }
    }

    /// A date the model wrote is a day in the phone's time zone; `Day` counts in GMT.
    private static func day(_ date: Date) -> Day {
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
        return Day(iso: String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 1, parts.day ?? 1))
    }

    /// A whole year or month by its name ("2025", "October 2026"); nil for other days.
    private var whole: String? {
        let from = Self.day(first), to = Self.day(last)
        guard from == from.startOfMonth else { return nil }
        if from == from.startOfYear, to == from.adding(months: 12).adding(days: -1) {
            return from.date.formatted(Date.FormatStyle(timeZone: .gmt).year())
        }
        guard to == from.adding(months: 1).adding(days: -1) else { return nil }
        return from.date.formatted(Date.FormatStyle(timeZone: .gmt).month(.wide).year())
    }

    /// For the answer's sentence: "in October 2026", "in 2025", "from 3 Mar 2025 to 18 Jun 2025".
    var phrase: String {
        if let whole { return String(localized: "in \(whole)") }
        return String(localized: "from \(Self.day(first).formatted) to \(Self.day(last).formatted)")
    }

    /// For the answer's card.
    var title: String {
        if let whole { return whole }
        return "\(Self.day(first).formatted) – \(Self.day(last).formatted)"
    }
}

/// The categories money is spent in, as Siri offers them; the raw values are `Category`'s.
/// A copy, as the system reads the cases from the build; FinanceTests keeps its cases, names
/// and symbols the same as `Category`'s.
enum SpendingCategory: String, AppEnum {
    case groceries, eating_out, transport, travel, shopping, home, bills, subscriptions, health
    case leisure, personal_care, taxes_government, gifts_donations, people, transfers, other, fees, cash

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Category"
    // Literals, as the system reads them from the build.
    static let caseDisplayRepresentations: [SpendingCategory: DisplayRepresentation] = [
        .groceries: DisplayRepresentation(title: "Groceries", image: .init(systemName: "cart.fill")),
        .eating_out: DisplayRepresentation(title: "Eating out", image: .init(systemName: "fork.knife"), synonyms: ["restaurants", "food"]),
        .transport: DisplayRepresentation(title: "Transport", image: .init(systemName: "tram.fill")),
        .travel: DisplayRepresentation(title: "Travel", image: .init(systemName: "airplane")),
        .shopping: DisplayRepresentation(title: "Shopping", image: .init(systemName: "bag.fill")),
        .home: DisplayRepresentation(title: "Home", image: .init(systemName: "house.fill")),
        .bills: DisplayRepresentation(title: "Bills", image: .init(systemName: "bolt.fill")),
        .subscriptions: DisplayRepresentation(title: "Subscriptions", image: .init(systemName: "repeat")),
        .health: DisplayRepresentation(title: "Health", image: .init(systemName: "cross.case.fill")),
        .leisure: DisplayRepresentation(title: "Leisure", image: .init(systemName: "theatermasks.fill")),
        .personal_care: DisplayRepresentation(title: "Personal care", image: .init(systemName: "scissors")),
        .taxes_government: DisplayRepresentation(title: "Taxes & government", image: .init(systemName: "building.columns.fill")),
        .gifts_donations: DisplayRepresentation(title: "Gifts & donations", image: .init(systemName: "gift.fill")),
        .people: DisplayRepresentation(title: "People", image: .init(systemName: "person.2.fill")),
        .transfers: DisplayRepresentation(title: "Transfers", image: .init(systemName: "arrow.left.arrow.right")),
        .other: DisplayRepresentation(title: "Other", image: .init(systemName: "ellipsis")),
        .fees: DisplayRepresentation(title: "Fees", image: .init(systemName: "percent")),
        .cash: DisplayRepresentation(title: "Cash", image: .init(systemName: "banknote.fill")),
    ]
}

enum FinanceIntentError: Error, CustomLocalizedStringResourceConvertible {
    case signedOut
    case locked
    case notLoaded
    case futureDates
    case datesReversed
    case tooManyDates

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .signedOut: "Sign in to Finance first."
        case .locked: "Open Finance and unlock it to see this."
        case .notLoaded: "Finance couldn't load your data. Try again."
        case .futureDates: "Those dates are in the future, so nothing has been spent yet."
        case .datesReversed: "The last day is before the first. Ask again with the first day first."
        case .tooManyDates: "Finance adds up at most ten years at a time. Ask for a shorter stretch."
        }
    }

    /// Said with figures from the answers kept on the phone, as the Worker didn't answer in time.
    static var keptNote: String {
        String(localized: "Finance couldn't reach your data just now, so these are the last figures on this phone.")
    }

    @MainActor
    static func requireSignedIn(_ model: AppModel) throws {
        guard model.auth.state == .signedIn else { throw signedOut }
    }
}

extension APIClient {
    /// How long a tool waits for the Worker. Siri gives a request about a minute, and a request
    /// may wait up to 90 seconds for a connection (`URLSessionTransport.api`).
    static let toolWait: Duration = .seconds(20)

    /// Runs `load` against the Worker, waiting at most `limit`. Slower, or when the network
    /// fails, the answers kept on the phone answer instead, and `kept` says so; with none kept,
    /// the network's error is thrown. A request stopped early stops at once (`shared`).
    func freshOrKept<T: Sendable>(
        within limit: Duration = toolWait,
        _ load: @escaping @MainActor () async throws -> T
    ) async throws -> (value: T, kept: Bool) {
        do {
            let value = try await withThrowingTaskGroup(of: T.self) { group in
                group.addTask { try await load() }
                group.addTask {
                    try await Task.sleep(for: limit)
                    throw APIError.network(URLError(.timedOut))
                }
                defer { group.cancelAll() }
                return try await group.next()!
            }
            return (value, false)
        } catch APIError.network(let error) {
            guard let kept = await fromCache(load) else { throw APIError.network(error) }
            return (kept, true)
        }
    }
}

extension AppIntent {
    /// With Require Face ID on, amounts show only in the app, behind it: opens the app where
    /// `show` puts it and says true. Siri never reads them out past the lock, so intents ask
    /// again once their data is in, as the app may have locked while it loaded.
    @MainActor
    func openIfLocked(_ show: () -> Void) async throws -> Bool {
        guard AppLock.shared.showsLockScreen else { return false }
        guard systemContext.currentMode.canContinueInForeground else { throw FinanceIntentError.locked }
        show()
        try await continueInForeground(nil, alwaysConfirm: false)
        return true
    }
}

/// The answers' tiles in Spotlight, the Shortcuts app and the Action button. Siri itself no longer
/// uses these phrases: once an app has a tool intent, Siri calls its tools instead.
struct FinanceShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: GetSpendingIntent(),
            phrases: [
                "How much did I spend in \(.applicationName)",
                "How much did I spend \(\.$period) in \(.applicationName)",
                "How much did I spend on \(\.$category) in \(.applicationName)",
                "\(.applicationName) spending",
            ],
            shortTitle: "Spending",
            systemImageName: "chart.pie"
        )
        AppShortcut(
            intent: GetBalanceIntent(),
            phrases: [
                "What's my balance in \(.applicationName)",
                "How much money do I have in \(.applicationName)",
                "\(.applicationName) balance",
            ],
            shortTitle: "Balance",
            systemImageName: "banknote"
        )
        AppShortcut(
            intent: GetPayeeSpendingIntent(),
            phrases: [
                "How much did I spend at \(\.$payee) in \(.applicationName)",
                "How much did I pay \(\.$payee) in \(.applicationName)",
                "\(\.$payee) in \(.applicationName)",
            ],
            shortTitle: "Payee",
            systemImageName: "person.crop.circle"
        )
    }
}
