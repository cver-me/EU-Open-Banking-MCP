import Foundation
import os
import Synchronization

/// The Worker's JSON API (/api/v1), signed in through Access. Responses are decoded off the
/// main actor.
final class APIClient {
    private let auth: AuthSession
    private let transport: Transport

    /// Set inside `fromCache`: requests answer from the kept answers alone.
    @TaskLocal private static var cachePass: CachePass?
    /// Reads under way, by URL: callers asking for the same answer at once (a screen and the
    /// shared data after every change) share one request. Forgotten when a write starts and
    /// whenever data changes, so no caller asking after a change joins a read begun before it.
    private var reads: [URL: SharedRead] = [:]

    init(auth: AuthSession, transport: Transport) {
        self.auth = auth
        self.transport = transport
    }

    /// Runs `load` with every request answered from the answers the transport kept, never the
    /// network; nil unless every request had one. For showing the last data at once while the
    /// same `load` runs again for real.
    func fromCache<T>(_ load: () async throws -> T) async -> T? {
        let pass = CachePass()
        do {
            let value = try await Self.$cachePass.withValue(pass) { try await load() }
            return pass.hasMissed ? nil : value
        } catch is CacheMiss {
            return nil
        } catch {
            // A kept answer that no longer decodes (the app changed since it was kept): the
            // screen loads it from the network instead, but say why nothing showed at once.
            Self.log.error("kept answer unreadable: \(Self.describe(error), privacy: .public)")
            return nil
        }
    }

    /// Forgets every kept answer, as on sign-out; reads under way stop, so none is kept after.
    func clearCache() async {
        for read in reads.values { read.cancel() }
        reads.removeAll()
        await transport.forgetKept()
    }

    /// The next reads go to the Worker afresh: the data changed, so one under way may predate it.
    func startReadsAfresh() {
        reads.removeAll()
    }

    func get<T: Decodable & Sendable>(_ path: String, _ query: [String: String?] = [:]) async throws -> T {
        var components = URLComponents(url: Config.apiURL.appending(path: path), resolvingAgainstBaseURL: false)!
        let items = query.compactMap { key, value in value.map { URLQueryItem(name: key, value: $0) } }
        if !items.isEmpty { components.queryItems = items.sorted { $0.name < $1.name } }
        return try await perform(URLRequest(url: components.url!))
    }

    func send<T: Decodable & Sendable>(_ method: String, _ path: String, body: (some Encodable & Sendable)? = Optional<Empty>.none) async throws -> T {
        var request = URLRequest(url: Config.apiURL.appending(path: path))
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        reads.removeAll()
        defer { reads.removeAll() }
        return try await perform(request)
    }

    private func perform<T: Decodable & Sendable>(_ request: URLRequest) async throws -> T {
        if let pass = Self.cachePass {
            // Only the kept answer: nothing is sent, so nothing changes on the Worker.
            guard (request.httpMethod ?? "GET") == "GET", let kept = await transport.kept(request) else {
                pass.miss()
                throw CacheMiss()
            }
            return try await Self.decode(T.self, from: kept)
        }
        let (data, response) = try await shared(request)
        do {
            return try await Self.decode(T.self, from: data)
        } catch {
            Self.log.error("\(response.url?.path() ?? "", privacy: .public): \(Self.describe(error), privacy: .public)")
            throw error
        }
    }

    /// The whole analysed history (GET /snapshot) unless it is still `etag`: nil when unchanged.
    /// The bytes as they came, for the app's own copy, with their ETag. The app asks with
    /// If-None-Match itself, and the Worker marks the answer no-store, so it is never kept twice.
    func snapshot(ifNoneMatch etag: String?) async throws -> (data: Data, etag: String?)? {
        // The app's own copy is read from disk, never through the HTTP cache's kept answers.
        if let pass = Self.cachePass {
            pass.miss()
            throw CacheMiss()
        }
        var request = URLRequest(url: Config.apiURL.appending(path: "snapshot"))
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
        let (data, response) = try await exchange(request, accepting: [304])
        if response.statusCode == 304 { return nil }
        return (data, response.value(forHTTPHeaderField: "ETag"))
    }

    /// A GET joins the same one under way; anything else is sent on its own. A cancelled caller
    /// stops waiting at once with CancellationError, and the request stops once no caller waits.
    private func shared(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard (request.httpMethod ?? "GET") == "GET", let url = request.url else { return try await exchange(request) }
        let read: SharedRead
        let ticket: Int
        if let existing = reads[url], let joined = existing.join() {
            (read, ticket) = (existing, joined)
        } else {
            read = SharedRead(Task { try await exchange(request) })
            reads[url] = read
            ticket = read.join()!
        }
        defer { if read.isClosed, reads[url] === read { reads[url] = nil } }
        return try await read.answer(for: ticket)
    }

    /// Sends `request` signed in, once more after a refresh on 401; a status outside 2xx and
    /// `accepting` is thrown as the server's error.
    private func exchange(_ request: URLRequest, accepting: Set<Int> = []) async throws -> (Data, HTTPURLResponse) {
        // Debug level: kept only while someone streams the log, and never the query or body.
        Self.log.debug("\(request.httpMethod ?? "GET", privacy: .public) \(request.url?.path() ?? "", privacy: .public)")
        let token = try await auth.accessToken()
        var (data, response) = try await transport.send(authorized(request, token))
        if response.statusCode == 401 {
            // Expired early or revoked: one refresh, then give up and ask for a new sign-in.
            (data, response) = try await transport.send(authorized(request, try await auth.accessToken(replacing: token)))
            if response.statusCode == 401 {
                auth.sessionEnded()
                throw APIError.signedOut
            }
        }
        guard (200..<300).contains(response.statusCode) || accepting.contains(response.statusCode) else {
            let path = request.url?.path() ?? ""
            Self.log.error("\(request.httpMethod ?? "GET", privacy: .public) \(path, privacy: .public) answered \(response.statusCode)")
            if let body = try? JSONDecoder().decode(APIErrorBody.self, from: data) {
                throw APIError.server(status: response.statusCode, code: body.error, message: body.message)
            }
            throw APIError.unexpected(status: response.statusCode)
        }
        return (data, response)
    }

    private static let log = Logger(subsystem: "com.example.finance", category: "api")

    /// Where in the answer decoding failed: the field path and what was wrong, never the values.
    private static func describe(_ error: Error) -> String {
        guard case APIError.decoding(let inner) = error, let decoding = inner as? DecodingError else { return "\(error)" }
        func at(_ context: DecodingError.Context) -> String {
            context.codingPath.map { $0.intValue.map(String.init) ?? $0.stringValue }.joined(separator: ".")
        }
        switch decoding {
        case .keyNotFound(let key, let context): return "missing \(key.stringValue) at \(at(context))"
        case .valueNotFound(_, let context): return "null at \(at(context))"
        case .typeMismatch(let type, let context): return "not \(type) at \(at(context))"
        case .dataCorrupted(let context): return "unreadable at \(at(context)): \(context.debugDescription)"
        @unknown default: return "\(decoding)"
        }
    }

    private func authorized(_ request: URLRequest, _ token: String) -> URLRequest {
        var request = request
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    @concurrent
    private nonisolated static func decode<T: Decodable & Sendable>(_ type: T.Type, from data: Data) async throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError.decoding(error)
        }
    }
}

nonisolated struct Empty: Codable, Sendable {}

nonisolated enum APIError: LocalizedError {
    case signedOut
    case network(URLError)
    case server(status: Int, code: String, message: String)
    case unexpected(status: Int)
    case decoding(Error)

    var errorDescription: String? {
        switch self {
        case .signedOut: String(localized: "You're signed out.")
        case .network(let error): error.localizedDescription
        // The Worker's message here names the agents' tools, which mean nothing in the app.
        case .server(_, ServerErrorCode.unknownTransaction.rawValue, _):
            String(localized: "The bank changed this transaction since it was loaded. Go back and open it again.")
        case .server(_, _, let message): message
        case .unexpected(let status): String(localized: "The server answered with status \(status).")
        case .decoding: String(localized: "The server's answer couldn't be read. The app may need an update.")
        }
    }

    /// The server's error code, such as `not_supported`.
    var code: ServerErrorCode? {
        if case .server(_, let code, _) = self { return ServerErrorCode(rawValue: code) }
        return nil
    }
}

/// The API's error codes the app acts on.
nonisolated enum ServerErrorCode: String, Sendable {
    /// The provider doesn't offer this, such as a bank list where banks are picked on the link's page.
    case notSupported = "not_supported"
    case storeUnavailable = "store_unavailable"
    /// The bank replaced the transaction (a pending payment booked, a corrected entry), so its id changed.
    case unknownTransaction = "unknown_transaction"
}

// MARK: Endpoints

extension APIClient {
    func accounts() async throws -> AccountsResponse { try await get("accounts") }
    func balances() async throws -> BalancesResponse { try await get("balances") }

    /// Totals for the range, compared with the period just before it unless asked otherwise.
    func cashFlow(_ span: DaySpan, comparedWith comparison: Comparison = .previous_period) async throws -> CashFlowResponse {
        try await get("cash-flow", span.query.merging(["compareTo": comparison.rawValue]) { $1 })
    }

    /// The largest groups first; across all accounts unless one is given.
    func spending(
        _ span: DaySpan, by grouping: BreakdownGrouping, direction: MoneyDirection,
        accountId: String? = nil, comparedWith comparison: Comparison = .previous_period
    ) async throws -> BreakdownResponse {
        try await get("spending", span.query.merging([
            "groupBy": grouping.rawValue, "direction": direction.rawValue, "accountId": accountId,
            "compareTo": comparison.rawValue, "limit": grouping == .category ? "25" : "30",
        ]) { $1 })
    }

    func recurring(upcomingUntil: Day?, includeStopped: Bool = false, accountId: String? = nil) async throws -> RecurringResponse {
        try await get("recurring", ["upcomingUntil": upcomingUntil?.iso, "includeStopped": String(includeStopped), "accountId": accountId])
    }

    func review(_ span: DaySpan, accountId: String? = nil) async throws -> ReviewResponse {
        try await get("review", span.query.merging(["accountId": accountId]) { $1 })
    }

    /// Both payee lists, whole, from one analysis of the history.
    func payeeLists() async throws -> PayeeListsResponse {
        try await get("payees/lists")
    }

    /// At most 1000 payees in one direction, the most used first, from the last `lookbackMonths`, or the whole history without it.
    func payees(
        _ direction: MoneyDirection, filter: PayeeFilter = .all, category: Category? = nil, lookbackMonths: Int? = nil
    ) async throws -> PayeesResponse {
        try await get("payees", [
            "direction": direction.rawValue, "filter": filter.rawValue, "category": category?.rawValue,
            "lookbackMonths": lookbackMonths.map(String.init), "limit": "1000",
        ])
    }


    /// The payee's spending category (out) or income category (in); nil hands it back to the model.
    func setCategory(payeeKey: String, direction: MoneyDirection, category: Category?) async throws -> SetCategoryResponse {
        try await send("PUT", "payees/category", body: SetCategoryRequest(payeeKey: payeeKey, direction: direction, category: category))
    }

    /// Counts `payeeKey` as `sameAsKey`, or keeps it apart (nil), also from the model's later answers.
    func setSamePayee(payeeKey: String, sameAsKey: String?) async throws -> SetSamePayeeResponse {
        try await send("PUT", "payees/same", body: SetSamePayeeRequest(payeeKey: payeeKey, sameAsKey: sameAsKey))
    }

    /// The owner's note on a transaction, by its id; nil clears it, also one whose transaction is gone.
    func setTransactionNote(id: String, note: String?) async throws -> SetTransactionNoteResponse {
        try await send("PUT", "transactions/\(id)/note", body: SetTransactionNoteRequest(note: note))
    }

    func notes() async throws -> NotesResponse { try await get("notes") }

    /// Nil clears the name.
    func setAccountName(accountId: String, name: String?) async throws -> SetAccountNameResponse {
        try await send("PUT", "accounts/\(accountId)/name", body: SetAccountNameRequest(name: name))
    }

    func status() async throws -> StatusResponse { try await get("status") }

    func banks(country: String, query: String?, psuType: PSUType) async throws -> BanksResponse {
        try await get("banks", ["country": country, "query": query, "psuType": psuType.rawValue, "limit": "50"])
    }

    /// Without a bank where the owner picks it on the link's page (the UK).
    func connectBank(country: String, bank: String?, psuType: PSUType) async throws -> ConnectResponse {
        try await send("POST", "connections/link", body: ConnectRequest(country: country, bank: bank, psuType: psuType))
    }

    func renewLink(connectionId: String) async throws -> OneTimeLink {
        try await send("POST", "connections/\(connectionId)/link", body: Empty())
    }

    func removeConnection(connectionId: String) async throws {
        let _: [String: Bool] = try await send("DELETE", "connections/\(connectionId)")
    }

    func startSync(full: Bool) async throws -> SyncRun {
        try await send("POST", "sync", body: ["full": full])
    }

    func syncState(id: String) async throws -> SyncRun {
        do {
            return try await get("sync/\(id)")
        } catch APIError.unexpected(status: 404) {
            // The Worker answers not_found with a 404 whose body is the run's state, not an
            // error body, so it arrives as an unexpected status.
            return SyncRun(id: id, state: .not_found, error: nil)
        }
    }
}

/// A load answered from the cache alone (`APIClient.fromCache`): notes whether any request had no stored answer.
private nonisolated final class CachePass: Sendable {
    private let missed = Mutex(false)

    var hasMissed: Bool { missed.withLock { $0 } }
    func miss() { missed.withLock { $0 = true } }
}

/// Thrown inside a cache pass for a request with no stored answer.
private nonisolated struct CacheMiss: Error {}

/// One GET under way and the callers waiting for it, each with its own continuation: a caller
/// that leaves is resumed at once, the others when the answer comes, and the request is
/// cancelled once nobody waits for it.
nonisolated private final class SharedRead: Sendable {
    typealias Answer = (Data, HTTPURLResponse)

    private struct State {
        var nextTicket = 0
        /// Callers that joined and have not left or been answered.
        var waiting: Set<Int> = []
        var continuations: [Int: CheckedContinuation<Answer, Error>] = [:]
        var result: Result<Answer, Error>?
        /// Answered or given up: nobody new joins.
        var closed = false
    }

    private let request: Task<Answer, Error>
    private let state = Mutex(State())

    init(_ request: Task<Answer, Error>) {
        self.request = request
        Task { [self] in finish(with: await request.result) }
    }

    /// Answers everyone still waiting, outside the lock, as withTaskCancellationHandler asks.
    private func finish(with result: Result<Answer, Error>) {
        let waiting = state.withLock { state in
            state.result = result
            state.closed = true
            state.waiting = []
            defer { state.continuations = [:] }
            return Array(state.continuations.values)
        }
        for continuation in waiting { continuation.resume(with: result) }
    }

    var isClosed: Bool { state.withLock { $0.closed } }

    /// A ticket to wait for the answer; nil once it was answered or given up.
    func join() -> Int? {
        state.withLock { state in
            guard !state.closed else { return nil }
            state.nextTicket += 1
            state.waiting.insert(state.nextTicket)
            return state.nextTicket
        }
    }

    func answer(for ticket: Int) async throws -> Answer {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let now: Result<Answer, Error>? = state.withLock { state in
                    if let result = state.result { return result }
                    // Cancelled before it got here: the handler already let it go.
                    guard state.waiting.contains(ticket) else { return .failure(CancellationError()) }
                    state.continuations[ticket] = continuation
                    return nil
                }
                if let now { continuation.resume(with: now) }
            }
        } onCancel: {
            leave(ticket)
        }
    }

    /// The caller stops waiting; the last one to leave stops the request.
    private func leave(_ ticket: Int) {
        let (continuation, last) = state.withLock { state -> (CheckedContinuation<Answer, Error>?, Bool) in
            guard state.waiting.remove(ticket) != nil else { return (nil, false) }
            let last = state.waiting.isEmpty
            if last { state.closed = true }
            return (state.continuations.removeValue(forKey: ticket), last)
        }
        continuation?.resume(throwing: CancellationError())
        if last { request.cancel() }
    }

    /// As on sign-out: the request stops, and every caller gets its cancellation.
    func cancel() {
        state.withLock { $0.closed = true }
        request.cancel()
    }
}
