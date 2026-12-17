import Foundation
import Synchronization

#if DEBUG
/// Debug builds launched with `-demo` skip sign-in and answer from made-up data, so the
/// screens can be checked in the simulator without a passkey. Not in release builds.
nonisolated enum Demo {
    static let isEnabled = ProcessInfo.processInfo.arguments.contains("-demo")

    /// The answer to one API call, by method, path under /api/v1 and query; nil when there is none.
    static func response(_ method: String, _ path: String, _ query: [String: String] = [:]) -> (status: Int, body: String)? {
        // The UK has no bank list: its banks are picked on the connect link's page.
        if method == "GET", path == "banks", query["country"] == "GB" {
            return (404, #"{"error":"not_supported","message":"Banks in GB are picked on the page the connect link opens."}"#)
        }
        if method == "GET", path == "spending", let grouping = query["groupBy"], grouping != "category" {
            return (200, spending(groupedBy: grouping))
        }
        return answer(method, path).map { (200, $0) }
    }

    private static func answer(_ method: String, _ path: String) -> String? {
        switch (method, path) {
        case ("GET", "accounts"): accounts
        case ("GET", "balances"): balances
        case ("GET", "cash-flow"): cashFlow
        case ("GET", "recurring"): recurring
        case ("GET", "review"): review
        case ("GET", "spending"): spending
        case ("GET", "snapshot"): snapshot
        case ("GET", "notes"): notes
        case ("GET", "payees"): payees
        case ("GET", "payees/lists"): #"{"out":\#(payees),"in":\#(incomePayees)}"#
        case ("GET", "status"): status
        case ("GET", "banks"): #"{"banks":["Demo Bank","Example Savings"],"total":2}"#
        case ("PUT", "payees/category"): #"{"payeeKey":"demo","category":null,"source":"model"}"#
        case ("PUT", "payees/same"): #"{"payeeKey":"demo","sameAsKey":null}"#
        case ("PUT", _) where path.hasPrefix("accounts/"): #"{"accountId":"a1","name":null}"#
        case ("POST", "connections/link"): #"{"result":"link","link":"https://example.com"}"#
        case ("POST", _) where path.hasPrefix("connections/"): #"{"link":"https://example.com","expiresAt":"2030-01-01T00:00:00Z"}"#
        case ("DELETE", _) where path.hasPrefix("connections/"): #"{"removed":true}"#
        case ("POST", "sync"): #"{"id":"demo","state":"running"}"#
        case ("GET", _) where path.hasPrefix("sync/"): #"{"id":"demo","state":"complete"}"#
        default: nil
        }
    }

    private static var today: Day { .today }
    private static func day(_ offset: Int) -> String { today.adding(days: offset).iso }
    private static var now: String { Date().addingTimeInterval(-5400).formatted(.iso8601) }

    private static var accounts: String { """
    {"accounts":[
      {"accountId":"a1","institution":"Northwind Bank","country":"IT","currency":"EUR","name":"Alex Example","product":"Everyday Account","cashAccountType":"current","connectionId":"c1","numberEnding":"4821"},
      {"accountId":"a2","institution":"Northwind Bank","country":"IT","currency":"EUR","product":"Savings","cashAccountType":"savings","connectionId":"c1"},
      {"accountId":"a3","institution":"Contoso UK","country":"GB","currency":"GBP","product":"Credit Card","cashAccountType":"card","connectionId":"c2","numberEnding":"0057"}],
     "connections":[{"institution":"Northwind Bank","country":"IT","state":"active"},{"institution":"Contoso UK","country":"GB","state":"expiring_soon"}],
     "dataAsOf":"\(now)"}
    """ }

    private static var balances: String { """
    {"balances":[
      {"accountId":"a1","institution":"Northwind Bank","country":"IT","currency":"EUR","amount":"2481.37","balanceType":"interim_booked","referenceDate":"\(day(0))"},
      {"accountId":"a1","institution":"Northwind Bank","country":"IT","currency":"EUR","amount":"2391.12","balanceType":"interim_available"},
      {"accountId":"a2","institution":"Northwind Bank","country":"IT","currency":"EUR","amount":"15200.00","balanceType":"closing_booked","referenceDate":"\(day(-1))"},
      {"accountId":"a3","institution":"Contoso UK","country":"GB","currency":"GBP","amount":"-412.80","balanceType":"interim_booked"}],
     "errors":[],"dataAsOf":"\(now)"}
    """ }

    private static var cashFlow: String { """
    {"totalsByCurrency":{"EUR":{"income":"3150.00","spending":"1842.55","refunds":"24.99","net":"1332.44","transfersBetweenOwnAccounts":{"in":"0.00","out":"500.00"},"transactions":48}},
     "comparison":{"dateFrom":"\(day(-37))","dateTo":"\(day(-30))","totalsByCurrency":{},"changeByCurrency":{"EUR":{"income":{"amount":"0.00","percent":"0.0"},"spending":{"amount":"-120.40","percent":"-6.1"},"net":{"amount":"120.40","percent":"9.9"}}}},
     "complete":true,"incompleteReasons":[],"dataAsOf":"\(now)"}
    """ }

    private static var recurring: String { """
    {"recurring":[
      {"payee":"Streamflix","payeeKey":"streamflix","direction":"out","kind":"spending","currency":"EUR","cadence":"monthly","typicalAmount":"13.99","lastAmount":"13.99","amountPattern":"fixed","trend":"rising","monthlyEquivalent":"13.99","occurrences":11,"firstDate":"\(day(-330))","lastDate":"\(day(-20))","nextExpectedDate":"\(day(10))","status":"active","accountIds":["a1"]},
      {"payee":"City Power","payeeKey":"city power","direction":"out","kind":"spending","currency":"EUR","cadence":"monthly","typicalAmount":"64.20","lastAmount":"71.05","amountPattern":"variable","trend":"stable","monthlyEquivalent":"64.20","occurrences":12,"firstDate":"\(day(-360))","lastDate":"\(day(-25))","nextExpectedDate":"\(day(5))","status":"active","accountIds":["a1"]},
      {"payee":"Acme Corp","payeeKey":"acme corp","direction":"in","kind":"income","currency":"EUR","cadence":"monthly","typicalAmount":"3150.00","lastAmount":"3150.00","amountPattern":"fixed","trend":"stable","monthlyEquivalent":"3150.00","occurrences":12,"firstDate":"\(day(-360))","lastDate":"\(day(-3))","nextExpectedDate":"\(day(27))","status":"active","accountIds":["a1"]},
      {"payee":"Savings","payeeKey":"savings","direction":"out","kind":"internal_transfer","currency":"EUR","cadence":"monthly","typicalAmount":"500.00","lastAmount":"500.00","amountPattern":"fixed","trend":"stable","monthlyEquivalent":"500.00","occurrences":10,"firstDate":"\(day(-300))","lastDate":"\(day(-2))","nextExpectedDate":"\(day(28))","status":"active","accountIds":["a1","a2"]}],
     "monthlyByCurrency":{"EUR":{"out":"78.19","in":"3150.00"}},
     "upcoming":[
      {"date":"\(day(5))","payee":"City Power","payeeKey":"city power","direction":"out","kind":"spending","amount":"64.20","currency":"EUR","accountIds":["a1"]},
      {"date":"\(day(10))","payee":"Streamflix","payeeKey":"streamflix","direction":"out","kind":"spending","amount":"13.99","currency":"EUR","accountIds":["a1"]}],
     "complete":true,"incompleteReasons":[],"dataAsOf":"\(now)"}
    """ }

    private static var review: String { """
    {"findings":[
      {"type":"price_increase","detail":"Streamflix went from 11.99 to 13.99 EUR a month.","payee":"Streamflix","payeeKey":"streamflix","currency":"EUR","amount":"13.99","date":"\(day(-20))","needsYou":true,"transactions":[
        {"accountId":"a1","date":"\(day(-20))","amount":"13.99","currency":"EUR","direction":"debit","status":"booked","payee":"Streamflix","payeeKey":"streamflix","kind":"spending","kindReason":"payment to others","category":"subscriptions","categorySource":"model"}]},
      {"type":"fee","detail":"A foreign transaction fee of 2.50 EUR.","currency":"EUR","amount":"2.50","date":"\(day(-8))","needsYou":true,"transactions":[]}],
     "baseline":{"dateFrom":"\(day(-120))","dateTo":"\(day(-31))"},"complete":true,"incompleteReasons":[],"dataAsOf":"\(now)"}
    """ }

    private static var spending: String { """
    {"byCurrency":{"EUR":{"total":"1842.55","count":44,"groups":[
      {"key":"groceries","label":"groceries","total":"612.40","count":14,"sharePercent":"33.2","firstDate":"\(day(-6))","lastDate":"\(day(0))","change":{"amount":"40.10","percent":"7.0"}},
      {"key":"home","label":"home","total":"450.00","count":2,"sharePercent":"24.4","firstDate":"\(day(-6))","lastDate":"\(day(-2))"},
      {"key":"eating_out","label":"eating_out","total":"288.75","count":11,"sharePercent":"15.7","firstDate":"\(day(-6))","lastDate":"\(day(-1))","change":{"amount":"-35.00","percent":"-10.8"}},
      {"key":"transport","label":"transport","total":"190.20","count":8,"sharePercent":"10.3","firstDate":"\(day(-6))","lastDate":"\(day(0))"},
      {"key":"subscriptions","label":"subscriptions","total":"78.19","count":3,"sharePercent":"4.2","firstDate":"\(day(-6))","lastDate":"\(day(-3))"},
      {"key":"uncategorised","label":"uncategorised","total":"223.01","count":6,"sharePercent":"12.1","firstDate":"\(day(-6))","lastDate":"\(day(-4))"}],
      "change":{"amount":"-120.40","percent":"-6.1"}}},
     "complete":true,"incompleteReasons":[],"dataAsOf":"\(now)"}
    """ }

    /// The same spending as `spending`, grouped another way.
    private static func spending(groupedBy grouping: String) -> String {
        let groups: [(key: String, label: String, total: String, count: Int, share: String)] = switch grouping {
        case "account": [("a1", "Northwind Bank · Everyday Account", "1842.55", 44, "100.0")]
        case "kind": [("spending", "spending", "1802.55", 40, "97.8"), ("fee", "fee", "20.00", 3, "1.1"), ("cash_withdrawal", "cash withdrawal", "20.00", 1, "1.1")]
        case "bank_category": [("card payment", "card payment", "1210.36", 36, "65.7"), ("direct debit", "direct debit", "592.19", 5, "32.1"), ("not given", "not given", "40.00", 3, "2.2")]
        default: [("fresh market", "Fresh Market", "412.40", 10, "22.4"), ("city power", "City Power", "64.20", 1, "3.5"), ("streamflix", "Streamflix", "13.99", 1, "0.8")]
        }
        let list = groups.map {
            #"{"key":"\#($0.key)","label":"\#($0.label)","total":"\#($0.total)","count":\#($0.count),"sharePercent":"\#($0.share)","firstDate":"\#(day(-6))","lastDate":"\#(day(0))"}"#
        }.joined(separator: ",")
        return #"{"byCurrency":{"EUR":{"total":"1842.55","count":44,"groups":[\#(list)],"change":{"amount":"-120.40","percent":"-6.1"}}},"complete":true,"incompleteReasons":[],"dataAsOf":"\#(now)"}"#
    }

    /// The pending payment's note, and one whose payment the bank replaced with no clear match.
    private static var notes: String { """
    {"notes":[
      {"id":"d1","note":"Food for Saturday's dinner party","setAt":"\(now)","transaction":{"accountId":"a1","date":"\(day(0))","amount":"42.18","currency":"EUR","direction":"debit","status":"pending","payee":"Fresh Market","description":"Card payment"}},
      {"id":"gone1","note":"Concert tickets, half is Sam's","setAt":"\(now)","unattached":true,"transaction":{"accountId":"a1","date":"\(day(-12))","amount":"96.00","currency":"EUR","direction":"debit","status":"pending","payee":"Ticket Hall"}}],
     "dataAsOf":"\(now)"}
    """ }

    private static var snapshot: String { """
    {"transactions":[
      {"id":"d1","accountId":"a1","amount":"42.18","currency":"EUR","direction":"debit","status":"pending","transactionDate":"\(day(0))","payee":"Fresh Market","payeeKey":"fresh market","description":"Card payment","date":"\(day(0))","kind":"spending","category":"groceries","categorySource":"model","note":"Food for Saturday's dinner party"},
      {"id":"d2","accountId":"a1","amount":"3.20","currency":"EUR","direction":"debit","status":"booked","transactionDate":"\(day(0))","bookingDate":"\(day(0))","payee":"Metro Transit","payeeKey":"metro transit","counterparty":"METRO TRANSIT CENTRAL","bankPayee":{"payeeKey":"metro transit central","payee":"METRO TRANSIT CENTRAL"},"date":"\(day(0))","kind":"spending","category":"transport","categorySource":"you"},
      {"id":"d3","accountId":"a1","amount":"500.00","currency":"EUR","direction":"debit","status":"booked","bookingDate":"\(day(-2))","payee":"Savings","payeeKey":"savings","description":"Transfer to savings","date":"\(day(-2))","kind":"internal_transfer","category":"transfers","categorySource":"kind"},
      {"id":"d4","accountId":"a2","amount":"500.00","currency":"EUR","direction":"credit","status":"booked","bookingDate":"\(day(-2))","payee":"Alex Example","payeeKey":"alex example","date":"\(day(-2))","kind":"internal_transfer","category":"transfers","categorySource":"kind"},
      {"id":"d5","accountId":"a1","amount":"3150.00","currency":"EUR","direction":"credit","status":"booked","bookingDate":"\(day(-3))","payee":"Acme Corp","payeeKey":"acme corp","description":"Salary","paymentReference":"PAY-2026-12","date":"\(day(-3))","kind":"income","category":"income","categorySource":"kind"},
      {"id":"d6","accountId":"a3","amount":"18.40","currency":"GBP","direction":"debit","status":"booked","bookingDate":"\(day(-4))","payee":"Corner Café","payeeKey":"corner cafe","date":"\(day(-4))","kind":"spending","category":"uncategorised"},
      {"id":"d7","accountId":"a1","amount":"39.60","currency":"EUR","direction":"debit","status":"booked","bookingDate":"\(day(-31))","payee":"Fresh Market","payeeKey":"fresh market","date":"\(day(-31))","kind":"spending","category":"groceries","categorySource":"model"},
      {"id":"d8","accountId":"a1","amount":"6.10","currency":"EUR","direction":"credit","status":"booked","bookingDate":"\(day(-29))","payee":"Fresh Market","payeeKey":"fresh market","description":"Refund","date":"\(day(-29))","kind":"refund","category":"groceries","categoryList":"out","categorySource":"model"},
      {"id":"d9","accountId":"a1","amount":"51.25","currency":"EUR","direction":"debit","status":"booked","bookingDate":"\(day(-400))","payee":"Fresh Market","payeeKey":"fresh market","date":"\(day(-400))","kind":"spending","category":"groceries","categorySource":"model"}],
     "knownFrom":"\(day(-420))","storedFrom":{"a1":"\(day(-420))","a2":"\(day(-420))","a3":"\(day(-420))"},
     "samePayees":{"metro transit central":"metro transit"},"dataAsOf":"\(now)"}
    """ }

    private static var payees: String { """
    {"payees":[
      {"payeeKey":"fresh market","payee":"Fresh Market","category":"groceries","source":"model","confidence":0.94,"transactions":31,"lastDate":"\(day(0))"},
      {"payeeKey":"metro transit","payee":"Metro Transit","category":"transport","source":"you","modelChoice":"travel","transactions":22,"lastDate":"\(day(0))",
       "alsoKnownAs":[{"payeeKey":"metro transit central","payee":"METRO TRANSIT CENTRAL","source":"model"}]},
      {"payeeKey":"streamflix","payee":"Streamflix","category":"subscriptions","source":"model","confidence":0.88,"transactions":11,"lastDate":"\(day(-20))"},
      {"payeeKey":"corner cafe","payee":"Corner Café","category":"uncategorised","transactions":4,"lastDate":"\(day(-4))"}],
     "totals":{"payees":4,"byYou":1,"byModel":2,"byWording":0,"undecided":1},"dataAsOf":"\(now)"}
    """ }

    private static var incomePayees: String { """
    {"payees":[
      {"payeeKey":"acme payroll","payee":"Acme Payroll","category":"work","source":"model","confidence":0.97,"transactions":12,"lastDate":"\(day(-9))"}],
     "totals":{"payees":1,"byYou":0,"byModel":1,"byWording":0,"undecided":0}}
    """ }

    private static var connectionList: String { """
    [{"institution":"Northwind Bank","country":"IT","state":"active","consentExpiresAt":"\(today.adding(days: 120).iso)T00:00:00Z","connectionId":"c1","psuType":"personal","connectedAt":"\(today.adding(days: -60).iso)T09:00:00Z",
      "accounts":[{"accountId":"a1","currency":"EUR","cashAccountType":"current","product":"Everyday Account"},{"accountId":"a2","currency":"EUR","cashAccountType":"savings","product":"Savings"}]},
     {"institution":"Contoso UK","country":"GB","state":"expiring_soon","consentExpiresAt":"\(today.adding(days: 6).iso)T00:00:00Z","connectionId":"c2","psuType":"personal",
      "accounts":[{"accountId":"a3","currency":"GBP","cashAccountType":"card","product":"Credit Card"}]}]
    """ }

    private static var status: String { """
    {"store":{"available":true,"accountsStored":3,"coveredFrom":"\(today.adding(days: -400).iso)","lastSync":{"finishedAt":"\(now)","trigger":"scheduled","problems":[]},"staleAccounts":[]},
     "providers":[{"label":"Enable Banking","configured":true}],"providerConfiguration":"valid","alerts":{"configured":true},"setupPage":"https://example.invalid/setup",
     "connections":\(connectionList),"connectionErrors":[]}
    """ }
}

/// Answers API calls from `Demo` instead of the network; an unknown call gets a 404.
nonisolated struct DemoTransport: Transport {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        let path = String(url.path().dropFirst(Config.apiURL.path().count + 1))
        let method = request.httpMethod ?? "GET"
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let query = Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
        let ok = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
        // A note is kept as sent, until the app quits, and shows in the history and notes after.
        if method == "PUT", path.hasPrefix("transactions/"), path.hasSuffix("/note") {
            let id = String(path.dropFirst("transactions/".count).dropLast("/note".count))
            let sent = try request.httpBody.map { try JSONDecoder().decode(SetTransactionNoteRequest.self, from: $0) }
            let note = sent?.note
            Self.savedNotes.withLock { $0[id] = .some(note) }
            return (try JSONEncoder().encode(SetTransactionNoteResponse(id: id, note: note)), ok)
        }
        guard let (status, body) = Demo.response(method, path, query) else {
            let body = #"{"error":"not_found","message":"Demo mode has no answer for \#(method) \#(path)."}"#
            return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        let saved = Self.savedNotes.withLock { $0 }
        guard method == "GET", !saved.isEmpty, path == "snapshot" || path == "notes" else { return (Data(body.utf8), response) }
        return (try Self.applying(saved, to: Data(body.utf8), notesList: path == "notes"), response)
    }

    /// The notes saved this run, by transaction id; nil for one removed.
    private static let savedNotes = Mutex<[String: String?]>([:])

    /// The demo answer with the notes saved this run: on the snapshot's rows, or in the notes list.
    private static func applying(_ saved: [String: String?], to body: Data, notesList: Bool) throws -> Data {
        guard var answer = try JSONSerialization.jsonObject(with: body) as? [String: Any] else { return body }
        let key = notesList ? "notes" : "transactions"
        let rows = (answer[key] as? [[String: Any]] ?? []).compactMap { row -> [String: Any]? in
            guard let id = row["id"] as? String, let note = saved[id] else { return row }
            var row = row
            if let note { row["note"] = note } else if notesList { return nil } else { row["note"] = nil }
            return row
        }
        answer[key] = (notesList ? try added(saved, besides: rows) : []) + rows
        return try JSONSerialization.data(withJSONObject: answer)
    }

    /// Notes saved this run on transactions the canned list doesn't have, newest first, as the
    /// Worker lists them, with each transaction as the demo snapshot has it.
    private static func added(_ saved: [String: String?], besides rows: [[String: Any]]) throws -> [[String: Any]] {
        let listed = Set(rows.compactMap { $0["id"] as? String })
        guard let snapshot = Demo.response("GET", "snapshot")?.body,
              let transactions = (try JSONSerialization.jsonObject(with: Data(snapshot.utf8)) as? [String: Any])?["transactions"] as? [[String: Any]]
        else { return [] }
        let fields = ["accountId", "date", "amount", "currency", "direction", "status", "payee", "description"]
        return transactions.compactMap { row -> [String: Any]? in
            guard let id = row["id"] as? String, !listed.contains(id), case let note?? = saved[id] else { return nil }
            return ["id": id, "note": note, "setAt": ISO8601DateFormatter().string(from: .now),
                    "transaction": row.filter { fields.contains($0.key) }]
        }
    }

    /// Keeps nothing, so there is nothing to forget.
    func forgetKept() async {}
}
#endif
