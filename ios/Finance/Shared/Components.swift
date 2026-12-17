import SwiftUI

// MARK: Filters

/// A filter menu's submenu that picks one account, or all of them.
struct AccountMenu: View {
    @Environment(AppModel.self) private var model
    @Binding var accountId: String?

    var body: some View {
        Menu {
            Picker("Account", selection: $accountId) {
                Text("All Accounts").tag(String?.none)
                ForEach(model.accountsByName) { account in
                    Text(model.accountName(account.accountId)).tag(Optional(account.accountId))
                }
            }
        } label: {
            Label("Account", systemImage: "wallet.bifold")
            Text(accountId.map(model.accountName) ?? String(localized: "All Accounts"))
        }
    }
}

/// A filter menu's icon: filled while a filter narrows what is shown.
struct FilterLabel: View {
    let isFiltered: Bool

    var body: some View {
        Label("Filter", systemImage: isFiltered ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
    }
}

// MARK: Freshness

/// "Updated 2 hours ago", plus why figures may be partial.
struct FreshnessFooter: View {
    let freshness: Freshness

    init(_ freshness: Freshness) {
        self.freshness = freshness
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let date = Timestamp.parse(freshness.dataAsOf) {
                Text("Updated \(date, format: .relative(presentation: .named))")
            }
            if let note = freshness.explanation {
                Text(note)
            }
        }
    }
}
