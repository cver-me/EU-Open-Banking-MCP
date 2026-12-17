import Foundation

// Runs the app's own list code (Snapshot.transactions and freshness, ios/Finance/Models) over
// history-parity.json, which worker/test/history-parity.test.ts writes from the Worker's own
// answers, and fails on any list whose rows or footer differ. Run by history-parity.sh.

struct Fixture: Decodable {
    let snapshot: Snapshot
    let cases: [Case]
}

struct Case: Decodable {
    let name: String
    let query: Query
    let span: Span
    let expected: Expected

    struct Query: Decodable {
        let kind: String
        let accountId: String?
        let status: TransactionStatus?
        let query: String?
        let payeeKey: String?
        let category: Category?
        let categoryList: MoneyDirection?
    }

    struct Span: Decodable {
        let from: Day
        let to: Day
    }

    struct Expected: Decodable {
        let rows: [String]
        let incompleteReasons: [String]
        let dataStartsOn: Day?
    }

    var transactionQuery: TransactionQuery {
        query.kind == "recent"
            ? .recent(accountId: query.accountId, status: query.status)
            : .search(query: query.query, payeeKey: query.payeeKey, category: query.category, categoryList: query.categoryList, accountId: query.accountId)
    }
}

let path = CommandLine.arguments.dropFirst().first ?? "history-parity.json"
let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(filePath: path)))
var failures = 0
for test in fixture.cases {
    let span = DaySpan(from: test.span.from, to: test.span.to)
    let rows = fixture.snapshot.transactions(test.transactionQuery, in: span).map { $0.transaction.description ?? "?" }
    let freshness = fixture.snapshot.freshness(test.transactionQuery, in: span)
    let reasons = freshness.incompleteReasons.map(\.rawValue)
    var problems: [String] = []
    if rows != test.expected.rows { problems.append("rows \(rows), Worker \(test.expected.rows)") }
    if reasons != test.expected.incompleteReasons { problems.append("footer \(reasons), Worker \(test.expected.incompleteReasons)") }
    if let start = test.expected.dataStartsOn, freshness.dataStartsOn != start {
        problems.append("stored from \(freshness.dataStartsOn?.iso ?? "nil"), Worker \(start.iso)")
    }
    if problems.isEmpty {
        print("ok    \(test.name)")
    } else {
        failures += 1
        print("FAIL  \(test.name): \(problems.joined(separator: "; "))")
    }
}
// The card top-up the Worker links to its other side: one row where both sides are listed, and a
// row of its own in a list of one account.
let topUp = "PAGAMENTO POS MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT"
let august = DaySpan(from: Day(iso: "2026-08-01"), to: Day(iso: "2026-08-30"))
/// The transfer rows of August's list of one account, or of every account: each with its arrival.
func transferRows(accountId: String?) -> [[String?]] {
    fixture.snapshot.transactions(.recent(accountId: accountId), in: august).rows()
        .filter { $0.item.isTransfer }
        .map { [$0.item.transaction.description, $0.arrival?.transaction.description] }
}
let together = transferRows(accountId: nil)
let alone = transferRows(accountId: fixture.snapshot.transactions.first { $0.transaction.description == topUp }?.transaction.accountId)
if together == [[topUp, "Top-Up by *1234"]], alone == [[topUp, nil]] {
    print("ok    a move between two accounts is one row")
} else {
    failures += 1
    print("FAIL  a move between two accounts: every account \(together), one account \(alone)")
}
print(failures == 0 ? "\(fixture.cases.count) lists match the Worker's" : "\(failures) of \(fixture.cases.count + 1) checks differ from the Worker's")
exit(failures == 0 ? 0 : 1)
