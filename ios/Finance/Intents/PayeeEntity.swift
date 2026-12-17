import AppIntents
import CoreSpotlight
import CryptoKit
import os

/// A payee from the payee lists (the 1000 busiest each way, over the whole history), as Spotlight, Siri and Shortcuts know it:
/// its name and category, never an amount, so a search on the phone shows no money.
struct PayeeEntity: IndexedEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Payee"
    static let defaultQuery = PayeeQuery()

    /// The payee key.
    let id: String
    @Property(title: "Name", description: "The payee's name as the bank writes it: a shop, a company or a person.", indexingKey: \.displayName)
    var name: String
    let category: Category

    @ComputedProperty(title: "Category", description: "The payee's spending category when you paid it, else the income category of what it sent you.")
    var categoryName: String { category.name }

    init(id: String, name: String, category: Category) {
        self.id = id
        self.category = category
        self.name = name
    }

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: "\(category.name)", image: .init(systemName: category.symbol))
    }
}

extension PayeeEntity {
    /// Every loaded payee once, those with the most transactions (both ways) first, so a payee
    /// that only pays you, like an employer, is suggested too. With its spending category when
    /// it was paid, else its income one.
    @MainActor
    static func all(in model: AppModel) -> [PayeeEntity] {
        let lists = [MoneyDirection.out, .in].flatMap { model.payees($0)?.payees ?? [] }
        let transactions = Dictionary(lists.map { ($0.payeeKey, $0.transactions) }, uniquingKeysWith: +)
        var seen = Set<String>()
        // `sorted` is stable: equal counts keep the lists' order.
        return lists
            .filter { seen.insert($0.payeeKey).inserted }
            .sorted { transactions[$0.payeeKey, default: 0] > transactions[$1.payeeKey, default: 0] }
            .map { PayeeEntity(id: $0.payeeKey, name: $0.payee, category: $0.category) }
    }

    /// As `all(in:)`, reloading lists more than a few minutes old first, as one asked from Siri
    /// may name a payee that is new since the app loaded them. When that reload fails, the lists
    /// already loaded answer.
    @MainActor
    static func loaded(in model: AppModel) async throws -> [PayeeEntity] {
        try FinanceIntentError.requireSignedIn(model)
        await model.recentReferenceData()
        try Task.checkCancellation()
        try FinanceIntentError.requireSignedIn(model)
        guard model.payees(.out) != nil else { throw model.referenceDataError ?? FinanceIntentError.notLoaded }
        return all(in: model)
    }
}

/// Siri AI finds payees in Spotlight and looks them up here by key; the system asks it to
/// write them to Spotlight again when the index lost them.
struct PayeeQuery: EntityStringQuery, IndexedEntityQuery {
    @Dependency private var model: AppModel

    @MainActor
    func entities(for identifiers: [PayeeEntity.ID]) async throws -> [PayeeEntity] {
        let byKey = Dictionary(try await PayeeEntity.loaded(in: model).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return identifiers.compactMap { byKey[$0] }
    }

    @MainActor
    func entities(matching string: String) async throws -> [PayeeEntity] {
        try await PayeeEntity.loaded(in: model).filter { $0.name.localizedStandardContains(string) }
    }

    @MainActor
    func suggestedEntities() async throws -> [PayeeEntity] {
        Array(try await PayeeEntity.loaded(in: model).prefix(10))
    }

    /// The index holds every payee in one batch, so some missing means writing them all.
    nonisolated func reindexEntities(for identifiers: [PayeeEntity.ID], indexDescription: CSSearchableIndexDescription) async throws {
        try await reindexAll()
    }

    nonisolated func reindexAllEntities(indexDescription: CSSearchableIndexDescription) async throws {
        try await reindexAll()
    }

    @MainActor
    private func reindexAll() async throws {
        // Signed out, the index holds no payees.
        guard model.auth.state == .signedIn else { return }
        await PayeeSpotlight.rewrite(try await PayeeEntity.loaded(in: model))
    }
}

/// The payees in the phone's Spotlight index, kept the same as the loaded payee lists. The
/// index's batch client state is a hash of the payees it holds, stored by Spotlight with the
/// items themselves. Every update compares it, so the index is written only when a payee was
/// added, removed, renamed or recategorised, or when the last write failed.
enum PayeeSpotlight {
    private nonisolated static let log = Logger(subsystem: "com.example.finance", category: "spotlight")
    /// One update at a time, in order, so an older list never lands after a newer one.
    private static var last: Task<Outcome, Never>?
    /// True until a write succeeds, and again after one fails or the payees change.
    private(set) static var needsWrite = true

    nonisolated enum Outcome: Sendable { case unchanged, written, failed }

    /// Makes the index hold these payees; an empty list removes them all, as on sign-out.
    static func update(_ payees: [PayeeEntity]) {
        enqueue(payees, always: false)
    }

    /// Writes these payees even when the index's state says it holds them, as the system asks
    /// when Spotlight lost them; done once they are written or the write failed.
    static func rewrite(_ payees: [PayeeEntity]) async {
        _ = await enqueue(payees, always: true)?.value
    }

    @discardableResult
    private static func enqueue(_ payees: [PayeeEntity], always: Bool) -> Task<Outcome, Never>? {
        #if DEBUG
        // Demo payees are made up: the real ones stay in Spotlight.
        guard !Demo.isEnabled else { return nil }
        #endif
        let previous = last
        let task = Task {
            _ = await previous?.value
            let outcome = await write(payees, always: always)
            needsWrite = outcome == .failed
            // The Shortcuts app's payee tiles follow the lists too.
            if outcome == .written { FinanceShortcuts.updateAppShortcutParameters() }
            return outcome
        }
        last = task
        return task
    }

    /// Replaces the index's payees in one batch when they changed, or `always`.
    @concurrent
    nonisolated static func write(_ payees: [PayeeEntity], toIndexNamed name: String = "Payees", always: Bool = false) async -> Outcome {
        let index = CSSearchableIndex(name: name)
        let wanted = fingerprint(payees)
        if !always {
            do {
                guard try await index.fetchLastClientState() != wanted else { return .unchanged }
            } catch {
                log.error("payees not indexed, reading the index's state: \(String(describing: error), privacy: .public)")
                return .failed
            }
        }
        index.beginBatch()
        var outcome = Outcome.written
        do {
            try await index.deleteAppEntities(ofType: PayeeEntity.self)
            if !payees.isEmpty { try await index.indexAppEntities(payees) }
        } catch {
            log.error("payees not indexed, writing them: \(String(describing: error), privacy: .public)")
            outcome = .failed
        }
        // Every batch is ended once. A failed one stores a state no payees hash to, so the
        // next update writes them all again.
        do {
            try await index.endBatch(withClientState: outcome == .written ? wanted : failedState)
        } catch {
            log.error("payees not indexed, ending the batch: \(String(describing: error), privacy: .public)")
            return .failed
        }
        return outcome
    }

    /// Stored after a failed write: one byte, so it never equals a hash.
    nonisolated static let failedState = Data([0])

    /// A SHA-256 of what the index shows for each payee: 32 bytes, as a batch's client state
    /// holds up to 250.
    private nonisolated static func fingerprint(_ payees: [PayeeEntity]) -> Data {
        struct Shown: Encodable { let id, name: String; let category: Category }
        let shown = payees.map { Shown(id: $0.id, name: $0.name, category: $0.category) }.sorted { $0.id < $1.id }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return Data(SHA256.hash(data: (try? encoder.encode(shown)) ?? Data()))
    }
}

/// Opens a payee's transactions; Spotlight runs it when a payee is tapped.
struct OpenPayeeIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open Payee"
    static let description = IntentDescription("Shows everything paid to or received from a payee, with the totals.")

    @Parameter(title: "Payee", description: "Someone you paid or who paid you.")
    var target: PayeeEntity

    @Dependency private var navigation: AppNavigation

    init() {}
    init(target: PayeeEntity) { self.target = target }

    @MainActor
    func perform() async throws -> some IntentResult {
        navigation.showPayee(target.id, title: target.name)
        return .result()
    }
}

/// What went to (or came from) a payee this month and last, and the last payment, from the
/// history kept on the phone, as the payee's screen counts it. A tool, so Siri AI can call it.
@AppIntent(.tool)
struct GetPayeeSpendingIntent: AppIntent {
    static let title: LocalizedStringResource = "Get Payee Spending"
    static let description = IntentDescription(
        "Tells you what you paid a payee (a shop, a company or a person) this month and last month, and the last payment. For a payee that only pays you, what it paid you.",
        searchKeywords: ["merchant", "shop", "paid", "last payment", "how much"]
    )
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Payee", description: "Someone you paid or who paid you.")
    var payee: PayeeEntity

    static var parameterSummary: some ParameterSummary {
        Summary("Get spending at \(\.$payee)")
    }

    @Dependency private var model: AppModel
    @Dependency private var navigation: AppNavigation

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<PayeeSpending> & ProvidesDialog & ShowsSnippetIntent {
        let card = PayeeSnippetIntent(payee: payee)
        let show = { navigation.showPayee(payee.id, title: payee.name) }
        if try await openIfLocked(show) {
            return .result(value: PayeeSpending(payee), dialog: "Unlock Finance to see \(payee.name).", snippetIntent: card)
        }
        let found = try await PayeeAnswer.load(payee, model)
        // Locked while the history loaded: nothing is said past the lock.
        if try await openIfLocked(show) {
            return .result(value: PayeeSpending(payee), dialog: "Unlock Finance to see \(payee.name).", snippetIntent: card)
        }
        guard let answer = found else {
            return .result(value: PayeeSpending(payee), dialog: "There are no payments with \(payee.name) on this phone yet.", snippetIntent: card)
        }
        return .result(
            value: PayeeSpending(payee, answer),
            dialog: IntentDialog(full: "\(answer.spoken(payee.name))", supporting: ""),
            snippetIntent: card
        )
    }
}

/// A payee's money in one month: what was paid (or, for a payee that only pays you, what came
/// in), and what came in besides from a payee you also pay.
struct PayeeMonth {
    let amounts: [AnswerAmount]
    let received: [AnswerAmount]
}

/// A payee's money this month and last, and the newest payment.
struct PayeeAnswer {
    /// The payee only ever sent money, so its figures are what came in.
    let receives: Bool
    let thisMonth: PayeeMonth
    let lastMonth: PayeeMonth
    let last: Transaction

    /// From the history kept on the phone, nil when it holds nothing with the payee. With
    /// `refresh`, asks the Worker first whether it changed (a 304 when not), as a process iOS
    /// kept may hold hours-old data; offline, or when it takes longer than a tool waits
    /// (`APIClient.toolWait`), the kept copy answers.
    @MainActor
    static func load(_ payee: PayeeEntity, _ model: AppModel, refresh: Bool = true) async throws -> PayeeAnswer? {
        try FinanceIntentError.requireSignedIn(model)
        if refresh || model.history.snapshot == nil { await model.refreshHistory(waitingAtMost: APIClient.toolWait) }
        guard let snapshot = model.history.snapshot else { throw model.history.refreshError ?? FinanceIntentError.notLoaded }
        let all = snapshot.totals(payeeKey: payee.id)
        guard let last = all.last else {
            // The kept copy may predate the payee: not knowing isn't "no payments".
            if let error = model.history.refreshError { throw error }
            return nil
        }
        let receives = all.onlyReceived
        func month(_ period: SpendingPeriod) -> PayeeMonth {
            let totals = snapshot.totals(payeeKey: payee.id, in: period.span).totals
            func figures(_ value: (CurrencyTotal) -> Decimal, _ direction: Direction?) -> [AnswerAmount] {
                totals.filter { value($0) != 0 }.map { AnswerAmount(currency: $0.currency, amount: "\(value($0))", direction: direction) }
            }
            return receives
                ? PayeeMonth(amounts: figures(\.received, .credit), received: [])
                // What the payments cost, refunds taken off; income apart.
                : PayeeMonth(amounts: figures({ max($0.spent, 0) }, nil), received: figures(\.received, .credit))
        }
        return PayeeAnswer(receives: receives, thisMonth: month(.thisMonth), lastMonth: month(.lastMonth), last: last)
    }

    /// The whole answer in words, for when nothing is on screen.
    func spoken(_ name: String) -> String {
        let thisMonth = Self.phrase(self.thisMonth.amounts), lastMonth = Self.phrase(self.lastMonth.amounts)
        var sentences = [receives
            ? String(localized: "\(name) paid you \(thisMonth) this month and \(lastMonth) last month.")
            : String(localized: "You paid \(name) \(thisMonth) this month and \(lastMonth) last month.")]
        if !self.thisMonth.received.isEmpty || !self.lastMonth.received.isEmpty {
            let inThis = Self.phrase(self.thisMonth.received), inLast = Self.phrase(self.lastMonth.received)
            sentences.append(String(localized: "\(name) paid you \(inThis) this month and \(inLast) last month."))
        }
        let amount = AmountText.format(last.amount, last.currency)
        let when = switch last.date.map({ $0.days(until: .today) }) {
        case 0: String(localized: "today")
        case 1: String(localized: "yesterday")
        default: String(localized: "on \(last.date?.formatted ?? "")")
        }
        sentences.append(last.direction == .credit
            ? String(localized: "The last one was \(amount) from them \(when).")
            : String(localized: "The last one was \(amount) \(when)."))
        return sentences.joined(separator: " ")
    }

    private static func phrase(_ amounts: [AnswerAmount]) -> String {
        amounts.isEmpty
            ? String(localized: "nothing")
            : amounts.map { AmountText.format($0.amount, $0.currency) }.formatted(.list(type: .and))
    }
}

/// The payee answer as data, for Siri to read and for a shortcut's next step.
struct PayeeSpending: TransientAppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Payee Spending"
    /// It holds amounts: Siri asks for Face ID or the passcode before it reads them out.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Property(title: "Payee", description: "The name of the payee these figures are for.")
    var payee: String
    @Property(title: "Pays You", description: "True when the payee only ever sent you money: This Month and Last Month are then what it paid you.")
    var paysYou: Bool
    @Property(title: "This Month", description: "What you paid the payee this month so far, refunds taken off, one amount per currency.")
    var thisMonth: [IntentCurrencyAmount]
    @Property(title: "Last Month", description: "What you paid the payee in the whole of last month, refunds taken off, one amount per currency.")
    var lastMonth: [IntentCurrencyAmount]
    @Property(title: "Received This Month", description: "What a payee you also pay sent you this month so far, one amount per currency.")
    var receivedThisMonth: [IntentCurrencyAmount]
    @Property(title: "Received Last Month", description: "What a payee you also pay sent you in the whole of last month, one amount per currency.")
    var receivedLastMonth: [IntentCurrencyAmount]
    @Property(title: "Last Payment", description: "The amount of the newest payment with the payee, either way.")
    var lastPayment: IntentCurrencyAmount?
    @Property(title: "Last Payment Came In", description: "True when the newest payment came from the payee to you.")
    var lastPaymentCameIn: Bool
    @Property(title: "Last Payment Date", description: "The day of the newest payment with the payee.")
    var lastPaymentDate: Date?

    init() {}

    init(_ entity: PayeeEntity, _ answer: PayeeAnswer? = nil) {
        payee = entity.name
        paysYou = answer?.receives ?? false
        thisMonth = answer?.thisMonth.amounts.map(\.value) ?? []
        lastMonth = answer?.lastMonth.amounts.map(\.value) ?? []
        receivedThisMonth = answer?.thisMonth.received.map(\.value) ?? []
        receivedLastMonth = answer?.lastMonth.received.map(\.value) ?? []
        lastPaymentCameIn = answer?.last.direction == .credit
        if let last = answer?.last {
            lastPayment = IntentCurrencyAmount(amount: abs(last.amount.decimal ?? 0), currencyCode: last.currency)
            lastPaymentDate = last.date?.date
        }
    }

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(payee)") }
}
