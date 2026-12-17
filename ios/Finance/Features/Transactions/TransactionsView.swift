import SwiftUI

/// The Activity tab: every transaction kept on the device, and a search over them as you type.
struct TransactionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNavigation.self) private var navigation
    @State private var query = ""
    @State private var accountId: String?
    @State private var status: TransactionStatus?
    @State private var hidesTransfers = false
    @State private var feed = TransactionFeed(source: .recent(accountId: nil))

    var body: some View {
        @Bindable var navigation = navigation
        NavigationStack(path: $navigation.activityPath) {
            TransactionFeedView(feed: feed)
                .navigationTitle("Activity")
                .searchable(text: $query, prompt: "Payee, description, reference or note")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) { filters }
                }
                .task(id: Shown(source: source, hidesTransfers: hidesTransfers)) {
                    // A short pause while typing; going back to every transaction is at once.
                    guard Shown(source: source, hidesTransfers: hidesTransfers) != Shown(source: feed.source, hidesTransfers: feed.hidesTransfers) else { return }
                    if case .search = source, source != feed.source { try? await Task.sleep(for: .milliseconds(150)) }
                    guard !Task.isCancelled else { return }
                    // Picked before it replaces the shown one, so the list changes in place: no
                    // spinner between keystrokes, and the scroll position stays.
                    let next = TransactionFeed(source: source, hidesTransfers: hidesTransfers)
                    await next.show(model.history)
                    guard !Task.isCancelled else { return }
                    feed = next
                }
                .financeDestinations()
        }
        .onChange(of: navigation.activityOpened) { query = "" }
    }

    /// The text searched for once two characters are typed, as the Worker's search takes it.
    private var searchText: String? {
        let text = query.trimmingCharacters(in: .whitespaces)
        return text.count < 2 ? nil : text
    }

    /// What to show: recent transactions with any status, or a search. The search looks only at
    /// money that moved (booked, pending and held), so the status filter applies to the list.
    private var source: TransactionFeed.Source {
        if let searchText { return .search(query: searchText, payeeKey: nil, category: nil, accountId: accountId) }
        return .recent(accountId: accountId, status: status)
    }

    /// What the list shows: which transactions, and whether moves between accounts among them.
    private struct Shown: Equatable {
        let source: TransactionFeed.Source
        let hidesTransfers: Bool
    }

    private var filters: some View {
        Menu {
            AccountMenu(accountId: $accountId)
            Toggle("Hide Moves Between Accounts", systemImage: Category.transfers.symbol, isOn: $hidesTransfers)
            Menu {
                Picker("Status", selection: $status) {
                    Text("Any Status").tag(TransactionStatus?.none)
                    ForEach(TransactionStatus.allCases, id: \.self) { Text($0.name).tag(Optional($0)) }
                }
            } label: {
                Label("Status", systemImage: "circle.dashed")
                Text(searchText != nil ? String(localized: "Not while searching") : status?.name ?? String(localized: "Any Status"))
            }
            .disabled(searchText != nil)
        } label: {
            FilterLabel(isFiltered: accountId != nil || hidesTransfers || (status != nil && searchText == nil))
        }
    }
}
