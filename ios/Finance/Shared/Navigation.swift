import SwiftUI

/// A screen to push: one feed of transactions, by payee or category.
struct FeedRoute: Hashable {
    let title: String
    let source: TransactionFeed.Source
    var span: DaySpan?

    /// Everything to or from one payee in the whole history.
    static func payee(_ payeeKey: String, title: String) -> FeedRoute {
        FeedRoute(title: title, source: .search(query: nil, payeeKey: payeeKey, category: nil, accountId: nil))
    }
}

/// A list row to show in full: a transaction, or both sides of a move. `fromItsPayee`: opened
/// from its own payee's list, so the detail doesn't offer to go there again.
struct TransactionRoute: Hashable {
    let row: HistoryRow
    var fromItsPayee = false
}

/// A screen to push: the findings worth checking, starting from the default period's findings
/// when the screen pushing it already has them.
struct ReviewRoute: Hashable {
    var preloaded: ReviewResponse?
}

extension View {
    /// The destinations every stack shares. Every push is by value: SwiftUI holds back a value
    /// push made from a screen that a closure-based `NavigationLink` pushed until you go back.
    func financeDestinations() -> some View {
        navigationDestination(for: TransactionRoute.self) { TransactionDetailView(row: $0.row, linksToPayee: !$0.fromItsPayee) }
            .navigationDestination(for: FeedRoute.self) { TransactionFeedScreen(route: $0) }
            .navigationDestination(for: ReviewRoute.self) { ReviewView(preloaded: $0.preloaded) }
            .navigationDestination(for: Finding.self) { FindingDetailView(finding: $0) }
            .navigationDestination(for: RecurringPayment.self) { RecurringDetailView(item: $0) }
    }
}
