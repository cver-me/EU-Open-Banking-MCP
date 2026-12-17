import AppIntents
import CoreSpotlight
import Foundation
import Testing
@testable import Finance

/// Siri's categories are a copy of the app's, as the system reads `AppEnum` cases from the
/// build: these keep the copy the same as `Category`'s spending categories.
struct SpendingCategoryTests {
    @Test func casesMatchCategory() {
        let categories = (Category.assignable(.out) + [.fees, .cash]).map(\.rawValue)
        #expect(SpendingCategory.allCases.map(\.rawValue) == categories)
    }

    @Test(arguments: SpendingCategory.allCases)
    func nameAndSymbolMatchCategory(_ spending: SpendingCategory) throws {
        let category = try #require(Category(rawValue: spending.rawValue))
        let shown = try #require(SpendingCategory.caseDisplayRepresentations[spending])
        #expect(String(localized: shown.title) == category.name)
        #expect(shown.image == DisplayRepresentation.Image(systemName: category.symbol))
    }
}

/// A cash withdrawal or bank fee shows the category the Worker gave its kind, as the totals count
/// it, whatever its payee's category says; every other transaction shows its payee's.
struct KindCategoryTests {
    private func item(kind: String, category: String, payeeCategory: String) throws -> HistoryTransaction {
        let json = """
        {"id":"t1","accountId":"a1","amount":"1000.00","currency":"EUR","direction":"debit","status":"booked",
         "date":"2026-08-07","payee":"abi - ATM","payeeKey":"abi atm",
         "payeeCategory":{"category":"\(payeeCategory)","source":"you"},
         "kind":"\(kind)","category":"\(category)","categoryList":"out"}
        """
        return try JSONDecoder().decode(HistoryTransaction.self, from: Data(json.utf8))
    }

    @Test func cashAndFeesFollowTheKind() throws {
        #expect(try item(kind: "cash_withdrawal", category: "cash", payeeCategory: "transfers").kindCategory == .cash)
        #expect(try item(kind: "fee", category: "fees", payeeCategory: "other").kindCategory == .fees)
        #expect(try item(kind: "spending", category: "other", payeeCategory: "other").kindCategory == nil)
    }
}

/// A refund lowers what a payee cost and isn't income: paid, refunded and received apart.
struct PayeeTotalsTests {
    private func row(_ id: String, _ amount: String, _ direction: String, kind: String, list: String) -> String {
        """
        {"id":"\(id)","accountId":"a1","amount":"\(amount)","currency":"EUR","direction":"\(direction)","status":"booked",
         "date":"2026-11-1\(id.suffix(1))","payee":"Shop","payeeKey":"shop",
         "kind":"\(kind)","category":"subscriptions","categoryList":"\(list)"}
        """
    }

    @Test func refundsAreTakenOffNotReceived() throws {
        let json = """
        {"transactions":[\(row("t3", "5.00", "credit", kind: "income", list: "in")),
                         \(row("t2", "22.76", "credit", kind: "refund", list: "out")),
                         \(row("t1", "22.76", "debit", kind: "spending", list: "out"))]}
        """
        let totals = try JSONDecoder().decode(Snapshot.self, from: Data(json.utf8)).totals(payeeKey: "shop")
        let euro = try #require(totals.totals.first)
        #expect(euro.paid == Decimal(string: "22.76"))
        #expect(euro.refunded == Decimal(string: "22.76"))
        #expect(euro.received == 5)
        #expect(euro.spent == 0)
        #expect(totals.hasRefunds && !totals.onlyReceived)
    }
}

/// A section that fails on its own keeps its error to show, but a cancelled load is thrown: the
/// screen keeps what it had instead of showing "CancellationError".
struct SectionResultTests {
    struct Failed: Error {}

    @Test func failureIsKeptCancellationIsThrown() async throws {
        let failed = try await Result<Int, Error>.section { () async throws -> Int in throw Failed() }
        #expect(throws: Failed.self) { try failed.get() }
        let cancelled = Task { () async throws -> Result<Int, Error> in
            while !Task.isCancelled { await Task.yield() }
            return try await Result<Int, Error>.section { () async throws -> Int in throw CancellationError() }
        }
        cancelled.cancel()
        await #expect(throws: CancellationError.self) { _ = try await cancelled.value }
    }

    /// Cancelled from elsewhere (not this load's task): a failure to show, not a silent spinner.
    @Test func strayCancellationIsAFailure() async throws {
        let stray = try await Result<Int, Error>.section { () async throws -> Int in throw CancellationError() }
        #expect(throws: CancellationError.self) { try stray.get() }
    }
}

/// Answers each request when the test releases it, and says when requests were sent or
/// cancelled: tests wait on those, never on time.
private actor HeldTransport: Transport {
    private(set) var sent = 0
    private(set) var cancelled = 0
    private var statuses: [Int: Int] = [:]
    private var failures: Set<Int> = []
    private var keptAnswer: Data?
    private var released: Set<Int> = []
    private var gates: [Int: CheckedContinuation<Void, Error>] = [:]
    private var cancelledEarly: Set<Int> = []
    private var watchers: [(until: @Sendable (Int, Int) -> Bool, continuation: CheckedContinuation<Void, Never>)] = []

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        sent += 1
        let number = sent
        changed()
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (gate: CheckedContinuation<Void, Error>) in
                    if released.contains(number) { gate.resume() }
                    else if cancelledEarly.contains(number) { gate.resume(throwing: CancellationError()) }
                    else { gates[number] = gate }
                }
            } onCancel: {
                Task { await self.cancelGate(number) }
            }
        } catch {
            cancelled += 1
            changed()
            throw error
        }
        if failures.contains(number) { throw APIError.network(URLError(.networkConnectionLost)) }
        let status = statuses[number] ?? 200
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        return (Data(#"{"n":\#(number)}"#.utf8), response)
    }

    func kept(_ request: URLRequest) async -> Data? { keptAnswer }

    func forgetKept() async {}

    func setStatus(_ status: Int, for number: Int) { statuses[number] = status }
    /// The network fails for this request once released.
    func setFailure(for number: Int) { failures.insert(number) }
    func setKept(_ answer: Int) { keptAnswer = Data(#"{"n":\#(answer)}"#.utf8) }

    func release(_ number: Int) {
        released.insert(number)
        gates.removeValue(forKey: number)?.resume()
    }

    private func cancelGate(_ number: Int) {
        if let gate = gates.removeValue(forKey: number) { gate.resume(throwing: CancellationError()) } else { cancelledEarly.insert(number) }
    }

    func waitFor(sent count: Int) async { await wait { sent, _ in sent >= count } }
    func waitFor(cancelled count: Int) async { await wait { _, cancelled in cancelled >= count } }

    private func wait(until: @escaping @Sendable (Int, Int) -> Bool) async {
        if until(sent, cancelled) { return }
        await withCheckedContinuation { watchers.append((until, $0)) }
    }

    private func changed() {
        let met = watchers.filter { $0.until(sent, cancelled) }
        watchers.removeAll { $0.until(sent, cancelled) }
        for watcher in met { watcher.continuation.resume() }
    }
}

/// Callers asking for the same answer at once share one request; nothing is kept once it is in,
/// a change starts reads afresh, and a request nobody waits for any more stops.
@MainActor
struct SharedReadTests {
    nonisolated struct Answer: Decodable, Sendable { let n: Int }

    private func client() -> (APIClient, HeldTransport) {
        let transport = HeldTransport()
        return (APIClient(auth: .demo(), transport: transport), transport)
    }

    @Test func callersAtOnceShareOneRequest() async throws {
        let (api, transport) = client()
        async let first: Answer = api.get("accounts")
        async let second: Answer = api.get("accounts")
        await transport.waitFor(sent: 1)
        await transport.release(1)
        #expect(try await first.n == 1)
        #expect(try await second.n == 1)
        #expect(await transport.sent == 1)
    }

    @Test func nothingIsKeptOnceIn() async throws {
        let (api, transport) = client()
        await transport.setStatus(500, for: 1)
        await transport.release(1)
        await #expect(throws: APIError.self) { let _: Answer = try await api.get("accounts") }
        await transport.release(2)
        let again: Answer = try await api.get("accounts")
        #expect(again.n == 2)
    }

    @Test func aChangeStartsReadsAfresh() async throws {
        let (api, transport) = client()
        async let before: Answer = api.get("accounts")
        await transport.waitFor(sent: 1)
        api.startReadsAfresh()
        async let after: Answer = api.get("accounts")
        await transport.waitFor(sent: 2)
        await transport.release(1)
        await transport.release(2)
        #expect(try await before.n == 1)
        #expect(try await after.n == 2)
    }

    @Test func theLastCallerLeavingStopsTheRequest() async throws {
        let (api, transport) = client()
        let read = Task { () async throws -> Answer in try await api.get("accounts") }
        await transport.waitFor(sent: 1)
        read.cancel()
        await #expect(throws: CancellationError.self) { _ = try await read.value }
        await transport.waitFor(cancelled: 1)
    }

    /// The cancelled caller returns before the answer comes; the request goes on for the other.
    @Test func aCancelledCallerStopsWaitingAtOnce() async throws {
        let (api, transport) = client()
        let leaving = Task { () async throws -> Answer in try await api.get("accounts") }
        let staying = Task { () async throws -> Answer in try await api.get("accounts") }
        await transport.waitFor(sent: 1)
        leaving.cancel()
        await #expect(throws: CancellationError.self) { _ = try await leaving.value }
        #expect(await transport.cancelled == 0)
        await transport.release(1)
        #expect(try await staying.value.n == 1)
    }

    @Test func signingOutStopsReadsUnderWay() async throws {
        let (api, transport) = client()
        let read = Task { () async throws -> Answer in try await api.get("accounts") }
        await transport.waitFor(sent: 1)
        await api.clearCache()
        await transport.waitFor(cancelled: 1)
        await #expect(throws: CancellationError.self) { _ = try await read.value }
    }
}

/// Siri's tools wait a set time for the Worker (`APIClient.freshOrKept`), then answer from
/// the kept answers: the wait is what is tested, so these wait on a short limit, the request
/// itself held until the test releases it.
@MainActor
struct ToolWaitTests {
    nonisolated struct Answer: Decodable, Sendable { let n: Int }

    private func client() -> (APIClient, HeldTransport) {
        let transport = HeldTransport()
        return (APIClient(auth: .demo(), transport: transport), transport)
    }

    @Test func anAnswerInTimeIsFresh() async throws {
        let (api, transport) = client()
        await transport.setKept(0)
        await transport.release(1)
        let (answer, kept) = try await api.freshOrKept(within: .seconds(30)) { () async throws -> Answer in try await api.get("accounts") }
        #expect(answer.n == 1)
        #expect(!kept)
    }

    @Test func aSlowWorkerGivesTheKeptAnswer() async throws {
        let (api, transport) = client()
        await transport.setKept(0)
        let (answer, kept) = try await api.freshOrKept(within: .milliseconds(50)) { () async throws -> Answer in try await api.get("accounts") }
        #expect(answer.n == 0)
        #expect(kept)
        // The request nobody waits for any more stops.
        await transport.waitFor(cancelled: 1)
    }

    @Test func aFailingNetworkGivesTheKeptAnswer() async throws {
        let (api, transport) = client()
        await transport.setKept(0)
        await transport.setFailure(for: 1)
        await transport.release(1)
        let (answer, kept) = try await api.freshOrKept(within: .seconds(30)) { () async throws -> Answer in try await api.get("accounts") }
        #expect(answer.n == 0)
        #expect(kept)
    }

    @Test func withNothingKeptTheNetworkErrorIsThrown() async throws {
        let (api, _) = client()
        await #expect(throws: APIError.self) {
            _ = try await api.freshOrKept(within: .milliseconds(50)) { () async throws -> Answer in try await api.get("accounts") }
        }
    }

    /// Other errors are the Worker's answer, not a slow network: no kept answer hides them.
    @Test func aWorkerErrorIsThrownEvenWithAKeptAnswer() async throws {
        let (api, transport) = client()
        await transport.setKept(0)
        await transport.setStatus(500, for: 1)
        await transport.release(1)
        await #expect(throws: APIError.self) {
            _ = try await api.freshOrKept(within: .seconds(30)) { () async throws -> Answer in try await api.get("accounts") }
        }
    }
}

/// The dates Siri's model writes for Get Spending, read as days on the phone's calendar.
@MainActor
struct SpendingDatesTests {
    private func date(_ year: Int, _ month: Int, _ day: Int) -> Date {
        Calendar.current.date(from: DateComponents(year: year, month: month, day: day))!
    }

    @Test func aWholeMonthIsNamed() throws {
        let dates = SpendingDates(first: date(2026, 10, 1), last: date(2026, 10, 31))
        #expect(try dates.span == DaySpan(from: Day(iso: "2026-10-01"), to: Day(iso: "2026-10-31")))
        #expect(dates.phrase == "in October 2026")
        #expect(dates.title == "October 2026")
    }

    @Test func aWholeYearIsNamed() throws {
        let dates = SpendingDates(first: date(2025, 1, 1), last: date(2025, 12, 31))
        #expect(try dates.span == DaySpan(from: Day(iso: "2025-01-01"), to: Day(iso: "2025-12-31")))
        #expect(dates.phrase == "in 2025")
    }

    @Test func otherDaysAreGivenFromFirstToLast() {
        let dates = SpendingDates(first: date(2025, 3, 3), last: date(2025, 6, 18))
        #expect(dates.phrase == "from \(Day(iso: "2025-03-03").formatted) to \(Day(iso: "2025-06-18").formatted)")
    }

    @Test func daysAfterTodayCountUpToToday() throws {
        let now = Date()
        let parts = Calendar.current.dateComponents([.year], from: now)
        let dates = SpendingDates(first: date(parts.year!, 1, 1), last: date(parts.year!, 12, 31))
        #expect(try dates.span.to == .today)
    }

    @Test func futureDatesAreRefused() {
        let year = Calendar.current.component(.year, from: Date()) + 1
        #expect(throws: FinanceIntentError.futureDates) { try SpendingDates(first: date(year, 1, 1), last: date(year, 1, 31)).span }
    }

    @Test func reversedDatesAreRefused() {
        #expect(throws: FinanceIntentError.datesReversed) { try SpendingDates(first: date(2025, 6, 1), last: date(2025, 3, 1)).span }
    }

    /// The Worker adds up at most ten years at a time (3,653 days).
    @Test func tenYearsAreTheMost() throws {
        _ = try SpendingDates(first: date(2015, 1, 1), last: date(2024, 12, 31)).span
        #expect(throws: FinanceIntentError.tooManyDates) { try SpendingDates(first: date(2014, 1, 1), last: date(2024, 12, 31)).span }
    }
}

/// Writes to a Spotlight index of its own, so the app's payees are left alone.
@MainActor
struct PayeeSpotlightTests {
    /// New each run, so the first write meets an index that has never stored a state.
    let index = "PayeesTest-\(UUID().uuidString)"

    func payees(_ count: Int, renaming renamed: Int? = nil, recategorising moved: Int? = nil) -> [PayeeEntity] {
        (0..<count).map { i in
            PayeeEntity(
                id: "payee-\(i)",
                name: i == renamed ? "Renamed \(i)" : "A Long Payee Name Number \(i)",
                category: i == moved ? .eating_out : .groceries
            )
        }
    }

    func write(_ payees: [PayeeEntity]) async -> PayeeSpotlight.Outcome {
        await PayeeSpotlight.write(payees, toIndexNamed: index)
    }

    @Test func writesOnlyWhenThePayeesChange() async {
        // Many payees, as a real account has: more than a client state could list.
        #expect(await write(payees(400)) == .written)
        #expect(await write(payees(400)) == .unchanged)
        #expect(await write(payees(400).reversed()) == .unchanged)
        #expect(await write(payees(400, renaming: 7)) == .written)
        #expect(await write(payees(400, renaming: 7, recategorising: 9)) == .written)
        #expect(await write(payees(399, renaming: 7, recategorising: 9)) == .written)
        #expect(await write([]) == .written)
        #expect(await write([]) == .unchanged)
    }

    @Test func writesAgainAfterAFailedWrite() async throws {
        #expect(await write(payees(10)) == .written)
        // As a failed write leaves the index.
        let spotlight = CSSearchableIndex(name: index)
        spotlight.beginBatch()
        try await spotlight.endBatch(withClientState: PayeeSpotlight.failedState)
        #expect(await write(payees(10)) == .written)
        #expect(await write([]) == .written)
    }

    /// As the system asks when Spotlight lost the payees: the index's state says nothing changed.
    @Test func writesWhenAskedEvenIfUnchanged() async {
        #expect(await write(payees(10)) == .written)
        #expect(await PayeeSpotlight.write(payees(10), toIndexNamed: index, always: true) == .written)
        #expect(await write(payees(10)) == .unchanged)
    }
}

/// The owner's notes: removing one sends null, the Worker's list says which are unattached, and a
/// note just saved shows at once, before the kept history has it.
@MainActor @Suite(.serialized)
struct NoteTests {
    @Test func removingSendsNull() throws {
        let json = String(decoding: try JSONEncoder().encode(SetTransactionNoteRequest(note: nil)), as: UTF8.self)
        #expect(json == #"{"note":null}"#)
    }

    /// The Worker counts UTF-16 units, so emoji count double; the cut never splits one.
    @Test func theNoteFitsTheWorkersLimit() {
        let line = NoteEditor.oneLine("Dinner\nwith " + String(repeating: "🍷", count: 200))
        #expect(line.utf16.count <= NoteEditor.maxLength)
        #expect(line.hasPrefix("Dinner with 🍷"))
        #expect(line.last == "🍷")
        #expect(NoteEditor.oneLine("Two\nlines") == "Two lines")
    }

    @Test func theListSaysWhichAreUnattached() throws {
        let json = """
        {"notes":[
          {"id":"a","note":"Team dinner","setAt":"2026-12-16T09:00:00.000Z","transaction":{"accountId":"a1","date":"2026-12-01","amount":"40.00","currency":"EUR","direction":"debit","status":"booked","payee":"Trattoria"}},
          {"id":"b","note":"Tickets","setAt":"2026-12-15T09:00:00.000Z","unattached":true,"transaction":{"accountId":"a1","amount":"96.00","currency":"EUR","direction":"debit","status":"pending","payee":"Ticket Hall"}}],
         "dataAsOf":"2026-12-16T06:00:00.000Z"}
        """
        let notes = try JSONDecoder().decode(NotesResponse.self, from: Data(json.utf8)).notes
        #expect(notes.map(\.isAttached) == [true, false])
        #expect(notes[1].transaction.date == nil)
    }

    @Test func aSavedNoteShowsAtOnce() async throws {
        let json = """
        {"id":"d1","accountId":"a1","amount":"42.18","currency":"EUR","direction":"debit","status":"pending",
         "date":"2026-12-16","payee":"Fresh Market","payeeKey":"fresh market","kind":"spending","category":"groceries","note":"Old"}
        """
        let item = try JSONDecoder().decode(HistoryTransaction.self, from: Data(json.utf8))
        let model = AppModel(auth: .demo(), transport: DemoTransport())
        #expect(model.note(of: item) == "Old")
        try await model.setNote("Dinner party", for: item.id)
        #expect(model.note(of: item) == "Dinner party")
        try await model.setNote(nil, for: item.id)
        #expect(model.note(of: item) == nil)
    }

    /// Once a reload has the saved note, the stand-in goes, so a later change made elsewhere
    /// (an agent, or another phone) shows. Demo mode keeps saved notes for the whole run.
    @Test func aReloadDropsTheStandIn() async throws {
        let json = """
        {"id":"d2","accountId":"a1","amount":"3.20","currency":"EUR","direction":"debit","status":"booked",
         "date":"2026-12-16","payee":"Metro Transit","payeeKey":"metro transit","kind":"spending","category":"transport","note":"Old"}
        """
        let item = try JSONDecoder().decode(HistoryTransaction.self, from: Data(json.utf8))
        let phone = AppModel(auth: .demo(), transport: DemoTransport())
        try await phone.setNote("Bus to work", for: item.id)
        await phone.reloadSharedData()
        #expect(phone.history.notes[item.id] == "Bus to work")
        #expect(try await phone.api.notes().notes.first?.id == item.id)

        let elsewhere = AppModel(auth: .demo(), transport: DemoTransport())
        try await elsewhere.setNote("Bus to the airport", for: item.id)
        phone.dataChanged()
        await phone.reloadSharedData()
        #expect(phone.note(of: item) == "Bus to the airport")

        try await phone.setNote(nil, for: item.id)
    }
}
