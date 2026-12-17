import SwiftUI

struct AccountDetailView: View {
    @Environment(AppModel.self) private var model
    let account: Account
    /// The balances Overview had when it pushed this screen, loaded again when data changes.
    @State private var balances: [Balance]
    /// The data version `balances` belong to; nil until the screen first appears.
    @State private var balancesVersion: Int?
    /// The data version the balances are loading for: pull to refresh loads them itself.
    @State private var balancesLoading: Int?
    /// Why the balances last failed to reload; those shown are then older.
    @State private var balancesError: Error?
    @State private var feed: TransactionFeed
    @State private var naming = false
    @State private var draftName = ""
    @State private var nameError: String?
    @State private var savingName = false

    init(account: Account, balances: [Balance]) {
        self.account = account
        _balances = State(initialValue: balances)
        _feed = State(initialValue: TransactionFeed(source: .recent(accountId: account.accountId)))
    }

    var body: some View {
        List {
            BalancesSection(balances: balances, error: balancesError)

            Section {
                Button(action: startNaming) {
                    LabeledContent("Name") {
                        if savingName {
                            ProgressView()
                        } else {
                            Text(current.nickname ?? String(localized: "Add"))
                                .foregroundStyle(current.nickname == nil ? Color.accentColor : .secondary)
                        }
                    }
                }
                .disabled(savingName)
                .foregroundStyle(.primary)
                if let number = current.maskedNumber { LabeledContent("Number", value: number) }
                LabeledContent("Bank", value: account.institution)
                LabeledContent("Type", value: account.typeName)
                if let name = account.name { LabeledContent("Holder", value: name) }
                LabeledContent("Currency", value: account.currency)
                if let usage = account.usage { LabeledContent("Use", value: (usage == "professional" ? PSUType.business : .personal).name) }
            } header: {
                Text("Account")
            } footer: {
                if let nameError {
                    Text(nameError).foregroundStyle(.red)
                }
            }

            switch feed.phase(model.history) {
            case .loading:
                Section("Transactions") { ProgressView().frame(maxWidth: .infinity) }
            case .failed(let error):
                Section("Transactions") { Text(error.localizedDescription).foregroundStyle(.secondary) }
            case .loaded:
                if feed.isEmpty {
                    Section("Transactions") { Text("No transactions yet.").foregroundStyle(.secondary) }
                } else {
                    TransactionFeedSections(feed: feed)
                }
            }
        }
        .navigationTitle(model.title(of: current))
        .alert("Name This Account", isPresented: $naming) {
            TextField("Name", text: $draftName)
                .textInputAutocapitalization(.words)
            Button("Save") { save(draftName) }
            if current.nickname != nil {
                Button("Use Bank's Label", role: .destructive) { save("") }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The account’s name without the bank’s, such as “Pro”: it shows as “\(account.institution) Pro”.")
        }
        .navigationBarTitleDisplayMode(.inline)
        .task(id: model.dataVersion) {
            let version = model.dataVersion
            // The first time, the balances came with the screen.
            guard let shown = balancesVersion else { balancesVersion = version; return }
            guard shown != version, balancesLoading != version else { return }
            await loadBalances()
        }
        .showsFeed(feed)
        // Everything reloads, and the indicator stays until the balances are in.
        .refreshable {
            model.dataChanged()
            async let shared: Void = model.reloadSharedData()
            await loadBalances()
            await shared
        }
    }

    /// As loaded now: renaming reloads the accounts.
    private var current: Account { model.account(account.accountId) ?? account }

    private func startNaming() {
        draftName = current.nickname ?? ""
        naming = true
    }

    private func save(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = trimmed.isEmpty ? nil : String(trimmed.prefix(40))
        guard name != current.nickname, !savingName else { return }
        savingName = true
        Task {
            defer { savingName = false }
            do {
                try await model.setAccountName(name, for: account.accountId)
                nameError = nil
            } catch {
                nameError = error.localizedDescription
            }
        }
    }

    /// The balances at the current data version. Keeps the ones shown when they don't load, and
    /// says why under them; cancelled, they load again the next time the screen shows.
    private func loadBalances() async {
        let version = model.dataVersion
        balancesLoading = version
        defer { if balancesLoading == version { balancesLoading = nil } }
        do {
            let response = try await model.api.balances()
            balances = response.balances.filter { $0.accountId == account.accountId }
            balancesError = nil
        } catch where Task.isCancelled {
            return
        } catch {
            balancesError = error
        }
        balancesVersion = version
    }
}

/// What the bank says the account holds, each kind of balance with the date it is as of.
private struct BalancesSection: View {
    let balances: [Balance]
    /// Why they didn't reload: the ones shown are older.
    let error: Error?

    var body: some View {
        Section {
            if balances.isEmpty {
                Text("This account has no balance yet.").foregroundStyle(.secondary)
            }
            ForEach(Balance.lines(balances), id: \.kind) { line in
                LabeledContent {
                    AmountText(amount: line.balance.amount, currency: line.balance.currency)
                        .foregroundStyle(.primary)
                } label: {
                    Text(line.kind.name)
                    if let date = line.balance.referenceDate {
                        Text("As of \(date.formatted)")
                    }
                }
            }
        } header: {
            Text("Balances")
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Balance is what the bank has booked; Available is what you can spend now.")
                if let error {
                    Label("Couldn't refresh the balances: \(error.localizedDescription)", systemImage: "exclamationmark.circle")
                }
            }
        }
    }
}
