import Observation
import SwiftUI

/// One list of transactions, picked from the history kept on the device and grouped by day.
@Observable
final class TransactionFeed {
    typealias Source = TransactionQuery

    nonisolated struct Section: Identifiable, Sendable {
        let day: Day?
        var rows: [HistoryRow]
        var id: String { day?.iso ?? "undated" }
    }

    let source: Source
    /// Nil: the whole history kept.
    let span: DaySpan?
    /// Leaves out moves between the owner's own accounts.
    let hidesTransfers: Bool

    private(set) var sections: [Section] = []
    private(set) var freshness = Freshness()
    /// For one payee's feed: what went to and came from them over the whole history kept.
    private(set) var payeeTotals: PayeeTotals?
    /// The history revision `sections` were made from; nil until the kept history is first shown.
    private(set) var shownRevision: Int?

    init(source: Source, span: DaySpan? = nil, hidesTransfers: Bool = false) {
        self.source = source
        self.span = span
        self.hidesTransfers = hidesTransfers
    }

    var isEmpty: Bool { sections.isEmpty }
    var isLoaded: Bool { shownRevision != nil }

    /// The payee this feed lists, when it is one payee's transactions.
    var payeeKey: String? { source.payeeKey }

    /// The kept history's transactions this feed picks, unless they are shown already. Off the
    /// main actor: years of rows take a moment to pick and group.
    func show(_ history: LocalHistory) async {
        let revision = history.revision
        guard let snapshot = history.snapshot, revision != shownRevision else { return }
        let picked = await Self.pick(snapshot, source, span, hidesTransfers)
        // A newer copy arrived meanwhile: the call made for it shows that one.
        guard revision == history.revision else { return }
        sections = picked.sections
        freshness = picked.freshness
        payeeTotals = picked.payeeTotals
        shownRevision = revision
    }

    /// Loading until the kept history is shown here, or the error when there is none to show.
    func phase(_ history: LocalHistory) -> Loadable<Void> {
        if isLoaded { return .loaded(()) }
        if history.snapshot == nil, let error = history.refreshError { return .failed(error) }
        return .loading
    }

    @concurrent
    private nonisolated static func pick(_ snapshot: Snapshot, _ source: Source, _ span: DaySpan?, _ hidesTransfers: Bool) async -> (sections: [Section], freshness: Freshness, payeeTotals: PayeeTotals?) {
        var sections: [Section] = []
        var index: [Day?: Int] = [:]
        for row in snapshot.transactions(source, in: span).rows(hidingTransfers: hidesTransfers) {
            let day = row.item.transaction.date
            // Into the day's section wherever it is: two sections for one day would share an id.
            if let existing = index[day] {
                sections[existing].rows.append(row)
            } else {
                index[day] = sections.count
                sections.append(Section(day: day, rows: [row]))
            }
        }
        return (sections, snapshot.freshness(source, in: span), source.payeeKey.map { snapshot.totals(payeeKey: $0) })
    }
}

/// The feed's sections as List content.
struct TransactionFeedSections: View {
    let feed: TransactionFeed

    var body: some View {
        ForEach(feed.sections) { section in
            Section {
                ForEach(section.rows) { row in
                    NavigationLink(value: TransactionRoute(row: row, fromItsPayee: row.item.transaction.payeeKey == feed.payeeKey)) {
                        TransactionRow(row: row)
                    }
                }
            } header: {
                Text(section.day?.relative ?? String(localized: "No date"))
            }
        }
        if !feed.isEmpty {
            Section {
            } footer: {
                FreshnessFooter(feed.freshness)
            }
        }
    }
}

/// A feed as a whole screen's content: a spinner, the error, an empty state, or the list, with
/// `header` above the feed's sections.
struct TransactionFeedView<Header: View>: View {
    @Environment(AppModel.self) private var model
    let feed: TransactionFeed
    @ViewBuilder var header: Header

    var body: some View {
        LoadableContent(state: feed.phase(model.history), retry: { await model.refreshHistory() }) { _ in
            List {
                header
                TransactionFeedSections(feed: feed)
            }
            .overlay {
                if feed.isEmpty { emptyState }
            }
        }
        .showsFeed(feed)
        .refreshable { await model.refreshEverything() }
    }

    @ViewBuilder
    private var emptyState: some View {
        if case .search(let text?, _, _, _, _) = feed.source {
            ContentUnavailableView.search(text: text)
        } else if let span = feed.span {
            ContentUnavailableView("No Transactions", systemImage: "list.bullet", description: Text("Nothing between \(span.from.formatted) and \(span.to.formatted)."))
        } else {
            ContentUnavailableView("No Transactions", systemImage: "list.bullet")
        }
    }
}

extension View {
    /// Shows the kept history in `feed`, again whenever it changes, and a failed refresh once
    /// the feed shows something (before that, the feed's phase shows the error).
    func showsFeed(_ feed: TransactionFeed) -> some View {
        modifier(ShowsFeed(feed: feed))
    }
}

private struct ShowsFeed: ViewModifier {
    @Environment(AppModel.self) private var model
    let feed: TransactionFeed

    func body(content: Content) -> some View {
        content
            .refreshFailure(feed.isLoaded ? model.history.refreshError : nil)
            .task(id: Key(feed: ObjectIdentifier(feed), revision: model.history.revision)) {
                await feed.show(model.history)
            }
    }

    private struct Key: Equatable {
        let feed: ObjectIdentifier
        let revision: Int
    }
}

extension TransactionFeedView where Header == EmptyView {
    init(feed: TransactionFeed) {
        self.init(feed: feed) { EmptyView() }
    }
}

/// A full screen of one feed: a payee's or category's transactions.
struct TransactionFeedScreen: View {
    let title: String
    @State private var feed: TransactionFeed

    init(route: FeedRoute) {
        title = route.title
        _feed = State(initialValue: TransactionFeed(source: route.source, span: route.span))
    }

    var body: some View {
        TransactionFeedView(feed: feed) {
            if let payeeTotals = feed.payeeTotals {
                PayeeSummary(payee: payeeTotals)
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// What went to and came from a payee over the whole history kept on the device, as the
/// screen's headline: what it cost large (refunds taken off, as the totals count them), and
/// since when (no icon: every row below has it). The largest currency leads; others follow
/// smaller, then what was paid and refunded, and income, when there was any.
private struct PayeeSummary: View {
    let payee: PayeeTotals
    private var totals: [CurrencyTotal] { payee.totals }

    var body: some View {
        if let lead = totals.first {
            Section {
                VStack(spacing: 6) {
                    headline(lead)
                        .font(.system(.largeTitle, design: .rounded, weight: .bold))
                    ForEach(totals.dropFirst(), id: \.currency) { total in
                        headline(total)
                            .font(.system(.title3, design: .rounded, weight: .semibold))
                    }
                    ForEach(totals.filter { $0.refunded != 0 || ($0.received != 0 && $0.paid != 0) }, id: \.currency) { total in
                        breakdown(total)
                            .foregroundStyle(.secondary)
                            .font(.subheadline)
                            .monospacedDigit()
                    }
                    caption
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
        }
    }

    /// What the payments cost, refunds taken off; more refunded than paid (for a payment older
    /// than the history), what came back. For a payee that only pays you, what was received.
    private func headline(_ total: CurrencyTotal) -> some View {
        Group {
            if total.paid == 0, total.refunded == 0 {
                AmountText(amount: "\(total.received)", currency: total.currency, direction: .credit)
            } else if total.spent < 0 {
                AmountText(amount: "\(-total.spent)", currency: total.currency, direction: .credit)
            } else {
                Text(AmountText.format("\(total.spent)", total.currency)).monospacedDigit()
            }
        }
    }

    /// "€22.76 paid · €22.76 back", then any income: "+€10.00 received".
    private func breakdown(_ total: CurrencyTotal) -> Text {
        var parts: [Text] = []
        if total.refunded != 0 {
            parts.append(Text("\(AmountText.format("\(total.paid)", total.currency)) paid"))
            parts.append(Text("\(AmountText.format("\(total.refunded)", total.currency)) back"))
        }
        if total.received != 0 {
            let received = Text(AmountText.format("\(total.received)", total.currency, .credit)).foregroundStyle(.green)
            parts.append(Text("\(received) received"))
        }
        return parts.dropFirst().reduce(parts[0]) { Text("\($0) · \($1)") }
    }

    private var caption: Text {
        let count = totals.reduce(0) { $0 + $1.count }
        // With refunds, "Paid" would say less than the figure above it does.
        let what = payee.onlyReceived ? String(localized: "Received") : payee.hasRefunds ? nil : String(localized: "Paid")
        guard let what else {
            guard let since = payee.since else { return Text("^[\(count) transaction](inflect: true)") }
            return Text("Since \(since.formatted) · ^[\(count) transaction](inflect: true)")
        }
        guard let since = payee.since else { return Text("\(what) · ^[\(count) transaction](inflect: true)") }
        return Text("\(what) since \(since.formatted) · ^[\(count) transaction](inflect: true)")
    }
}
