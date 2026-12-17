import Foundation
import Network
import Observation

/// What several screens share: the accounts and payee categories rows are drawn with, and
/// Sync now. Screens load their own data and reload when `dataVersion` changes.
@Observable
final class AppModel {
    let auth: AuthSession
    let api: APIClient
    /// The whole analysed history, kept on the device; refreshed with the reference data.
    let history = LocalHistory()
    /// Whether the phone has a network path, so a screen with nothing kept to show says it's
    /// waiting for one rather than spinning.
    let connectivity = Connectivity()

    private(set) var accounts: [String: Account] = [:]
    /// The most used payees with their spending (out) or income (in) category, as the Payee
    /// Categories screen lists them, and by payee key for rows.
    private(set) var payeeLists: [MoneyDirection: PayeeList] = [:]

    struct PayeeList {
        let response: PayeesResponse
        let byKey: [String: PayeeCategory]

        init(_ response: PayeesResponse) {
            self.response = response
            byKey = Dictionary(response.payees.map { ($0.payeeKey, $0) }, uniquingKeysWith: { first, _ in first })
        }
    }
    /// Why the accounts or payee categories didn't load; rows then lack bank names or icons.
    private(set) var referenceDataError: Error?
    @ObservationIgnored private var referenceDataLoadedAt: Date?
    @ObservationIgnored private var referenceDataLoad: Task<Void, Never>?
    /// The shared data's reload for a data version: the tab view and pull to refresh share it.
    @ObservationIgnored private var sharedReload: (version: Int, task: Task<Void, Never>)?

    /// Bumped whenever data on the Worker changed (a sync, a category, a bank): screens reload.
    private(set) var dataVersion = 0
    /// Counts the owner's changes the Worker confirmed, for the haptic that says so.
    private(set) var confirmedChanges = 0

    /// Categories the Worker confirmed that the kept lists and history don't show yet, so every
    /// screen shows the owner's choice at once rather than after the reload it starts.
    private var confirmedCategories: [MoneyDirection: [String: ConfirmedCategory]] = [:]

    private struct ConfirmedCategory {
        let category: Category
        /// The data version it was confirmed at: reloads from then on include it.
        let version: Int
    }

    /// Notes the Worker confirmed that the kept history doesn't show yet, by transaction id.
    private var confirmedNotes: [String: ConfirmedNote] = [:]

    private struct ConfirmedNote {
        /// As the Worker saved it; nil once removed.
        let note: String?
        let version: Int
    }

    enum SyncPhase: Equatable {
        case idle
        case running(full: Bool)
        case finished(full: Bool)
        case failed(String)
    }

    private(set) var sync: SyncPhase = .idle

    init(auth: AuthSession, transport: Transport = URLSessionTransport.api) {
        self.auth = auth
        self.api = APIClient(auth: auth, transport: transport)
        // Signed out: removes any payees a failed sign-out left in Spotlight.
        if auth.state != .signedIn { PayeeSpotlight.update([]) }
    }

    // MARK: Accounts and payees

    func account(_ id: String) -> Account? { accounts[id] }

    /// Every account, ordered by its name for menus.
    var accountsByName: [Account] {
        accounts.values.sorted { name(of: $0).localizedStandardCompare(name(of: $1)) == .orderedAscending }
    }

    func accountName(_ id: String) -> String {
        accounts[id].map(name(of:)) ?? String(localized: "Account")
    }

    /// Bank and account, as every screen names it: "Starling Bills", "Revolut Pro". The owner's
    /// name stands for the account, never the bank.
    func name(of account: Account) -> String {
        "\(account.institution) \(title(of: account))"
    }

    /// The account's title, made unique within its bank: banks such as Revolut give several
    /// accounts no name of their own, so the owner's name for it, else the currency, then a
    /// number, tells them apart.
    func title(of account: Account) -> String {
        accountTitles[account.accountId] ?? account.title
    }

    /// A Spending group's name; account groups use the app's unique account names.
    func name(of group: BreakdownGroup, groupedBy grouping: BreakdownGrouping) -> String {
        if grouping == .account, accounts[group.key] != nil { return accountName(group.key) }
        return group.name(groupedBy: grouping)
    }

    private var accountTitles: [String: String] = [:]

    private static func uniqueTitles(_ accounts: [Account]) -> [String: String] {
        var titles: [String: String] = [:]
        let byTitle = Dictionary(grouping: accounts) { "\($0.institution)\u{0}\($0.title)" }
        for group in byTitle.values {
            guard group.count > 1 else { continue }
            for sameCurrency in Dictionary(grouping: group, by: \.currency).values {
                let ordered = sameCurrency.sorted { $0.accountId < $1.accountId }
                for (index, account) in ordered.enumerated() {
                    let number = ordered.count > 1 ? " \(index + 1)" : ""
                    titles[account.accountId] = "\(account.title) · \(account.currency)\(number)"
                }
            }
        }
        return titles
    }

    /// The payee's category: from the payee list (reloaded after every change), else `known`, the
    /// one a transaction came with (the list holds at most the 1000 busiest payees each way).
    func category(of payeeKey: String, _ direction: MoneyDirection, known: Transaction.PayeeCategory? = nil) -> Category? {
        confirmedCategory(of: payeeKey, direction) ?? payeesByKey(direction)[payeeKey]?.category ?? known?.category
    }

    /// A category the owner just set, until the reloads it started show it.
    func confirmedCategory(of payeeKey: String, _ direction: MoneyDirection) -> Category? {
        confirmedCategories[direction]?[payeeKey]?.category
    }

    /// The loaded payees with their spending (out) or income (in) category, by payee key.
    func payeesByKey(_ direction: MoneyDirection) -> [String: PayeeCategory] {
        payeeLists[direction]?.byKey ?? [:]
    }

    /// The loaded payee list for one direction; nil until it loads.
    func payees(_ direction: MoneyDirection) -> PayeesResponse? {
        payeeLists[direction]?.response
    }

    @discardableResult
    func loadAccounts() async throws -> AccountsResponse {
        let response = try await api.accounts()
        // Signed out while it loaded: these accounts belong to the old session.
        guard auth.state == .signedIn else { throw CancellationError() }
        // Set only when changed: rows on every screen read these, and an unchanged answer (each
        // sync reloads them) must not redraw them all.
        let accounts = Dictionary(response.accounts.map { ($0.accountId, $0) }, uniquingKeysWith: { first, _ in first })
        if accounts != self.accounts { self.accounts = accounts }
        let titles = Self.uniqueTitles(response.accounts)
        if titles != accountTitles { accountTitles = titles }
        return response
    }

    /// Loads payee categories and accounts; the tab view calls it at sign-in and whenever
    /// `dataVersion` changes, so a sync or a rename (in the app or by an agent) reaches every
    /// screen. An unchanged answer is a 304.
    func loadReferenceData() async {
        do {
            async let lists = api.payeeLists()
            // Accounts already shown stay shown if they don't reload.
            if accounts.isEmpty { try await loadAccounts() } else { _ = try? await loadAccounts() }
            let loaded = try await lists
            // Replaced by a newer reload, or signed out: these lists may predate what is shown.
            guard !Task.isCancelled, auth.state == .signedIn else { return }
            let changed = payees(.out) != loaded.out || payees(.in) != loaded.in
            if changed { payeeLists = [.out: PayeeList(loaded.out), .in: PayeeList(loaded.in)] }
            // When they changed, or the last write failed and is to be done again.
            if changed || PayeeSpotlight.needsWrite { PayeeSpotlight.update(PayeeEntity.all(in: self)) }
            referenceDataLoadedAt = .now
            if referenceDataError != nil { referenceDataError = nil }
        } catch where Task.isCancelled {
            // Replaced by a newer reload, which says how it went.
        } catch {
            referenceDataError = error
        }
    }

    /// For Siri and Shortcuts: payee lists loaded in the last few minutes, by one load that
    /// every caller asking at once shares.
    func recentReferenceData() async {
        if payees(.out) != nil, let at = referenceDataLoadedAt, at.timeIntervalSinceNow > -300 { return }
        let load = referenceDataLoad ?? Task { await loadReferenceData() }
        referenceDataLoad = load
        await load.value
        if referenceDataLoad == load { referenceDataLoad = nil }
    }

    /// Reads the kept history at once, then asks the Worker whether it changed. The tab view
    /// calls it at sign-in and whenever `dataVersion` changes, as for the reference data.
    func refreshHistory() async {
        guard auth.state == .signedIn else { return }
        await history.refresh(using: api)
    }

    /// Refreshes the history, but stops waiting after `limit`: the refresh carries on, and
    /// the kept copy answers meanwhile. For Siri, which gives a request about a minute.
    func refreshHistory(waitingAtMost limit: Duration) async {
        let (ended, end) = AsyncStream<Void>.makeStream()
        Task {
            await refreshHistory()
            end.finish()
        }
        let timer = Task {
            try? await Task.sleep(for: limit)
            end.finish()
        }
        for await _ in ended {}
        timer.cancel()
    }

    /// Sets the owner's spending (out) or income (in) category for a payee, or hands it back to the model with nil.
    func setCategory(_ category: Category?, for payeeKey: String, _ direction: MoneyDirection) async throws {
        _ = try await api.setCategory(payeeKey: payeeKey, direction: direction, category: category)
        // Reloads the payees too: the model's choice for a returned payee is only known then.
        dataChanged()
        // Shown at once, as the Worker accepted it; handed back, as the model last chose, if known.
        if let shown = category ?? payeesByKey(direction)[payeeKey]?.modelChoice {
            confirmedCategories[direction, default: [:]][payeeKey] = ConfirmedCategory(category: shown, version: dataVersion)
        } else {
            confirmedCategories[direction]?[payeeKey] = nil
        }
        confirmedChanges += 1
    }

    /// The owner's note on a transaction: the one just saved until the kept history shows it,
    /// then the kept history's, whichever copy the row came from.
    func note(of item: HistoryTransaction) -> String? {
        if let confirmed = confirmedNotes[item.id] { return confirmed.note }
        if history.snapshot != nil { return history.notes[item.id] }
        return item.transaction.note
    }

    /// Sets the owner's note on a transaction by its id, or removes it with nil (also a note
    /// whose transaction the bank no longer returns); shown at once, as the Worker saved it.
    func setNote(_ note: String?, for id: String) async throws {
        let saved: SetTransactionNoteResponse
        do {
            saved = try await api.setTransactionNote(id: id, note: note)
        } catch let error as APIError where error.code == .unknownTransaction {
            // Its id changed at the bank: reload, so the screens show it with its new one.
            dataChanged()
            throw error
        }
        dataChanged()
        confirmedNotes[id] = ConfirmedNote(note: saved.note, version: dataVersion)
        confirmedChanges += 1
    }

    /// Counts a payee as another, or keeps it apart (nil). Totals move between payees, so it
    /// shows once the reload it starts is in.
    func setSamePayee(_ payeeKey: String, as sameAsKey: String?) async throws {
        _ = try await api.setSamePayee(payeeKey: payeeKey, sameAsKey: sameAsKey)
        dataChanged()
        confirmedChanges += 1
    }

    /// Names an account, or gives it back its bank's label with nil; shown at once as confirmed.
    func setAccountName(_ name: String?, for accountId: String) async throws {
        _ = try await api.setAccountName(accountId: accountId, name: name)
        if let account = accounts[accountId] {
            accounts[accountId] = account.named(name)
            accountTitles = Self.uniqueTitles(Array(accounts.values))
        }
        dataChanged()
        confirmedChanges += 1
    }

    /// Reloads the accounts, payee categories and kept history, as the tab view does at
    /// sign-in and whenever `dataVersion` changes, and pull to refresh does: one reload per data
    /// version, which every caller shares. A newer version's reload replaces an older one.
    func reloadSharedData() async {
        let version = dataVersion
        if let reload = sharedReload, reload.version == version {
            await reload.task.value
            return
        }
        sharedReload?.task.cancel()
        let task = Task { await loadSharedData(at: version) }
        sharedReload = (version, task)
        await task.value
    }

    /// Once all three are in, they show the categories confirmed before, which then need no stand-in.
    private func loadSharedData(at version: Int) async {
        async let historyRefresh: Void = refreshHistory()
        await loadReferenceData()
        await historyRefresh
        // Replaced by a newer reload, the lists may not have loaded: the newer one drops the
        // stand-ins they cover.
        guard !Task.isCancelled, referenceDataError == nil, history.refreshError == nil else { return }
        // Written only when one goes: every payee icon reads these.
        for (direction, confirmed) in confirmedCategories {
            let kept = confirmed.filter { $0.value.version > version }
            guard kept.count != confirmed.count else { continue }
            confirmedCategories[direction] = kept.isEmpty ? nil : kept
        }
        let keptNotes = confirmedNotes.filter { $0.value.version > version }
        if keptNotes.count != confirmedNotes.count { confirmedNotes = keptNotes }
    }

    /// Tells every screen that data on the Worker changed, so they reload.
    func dataChanged() {
        api.startReadsAfresh()
        dataVersion += 1
    }

    /// Pull to refresh, on any screen: everything reloads, not only what the screen shows, so
    /// rows' categories and the kept history catch up with it. Unchanged answers are 304s.
    /// Returns once the shared data is in; the screens reload on their own.
    func refreshEverything() async {
        dataChanged()
        await reloadSharedData()
    }

    /// Asks whether the Worker's data changed (a scheduled sync, an agent's change, a new day)
    /// and reloads everything if so. The kept history's ETag names the stored data, today's
    /// date and the Worker's code, so an unchanged one costs a 304.
    func checkForChanges() async {
        guard auth.state == .signedIn else { return }
        // A reload under way (launch, a pull) already asks; check against what it brought.
        if let reload = sharedReload { await reload.task.value }
        guard let before = history.etag else {
            // The first download failed: try everything again. (At launch it is still under way.)
            if history.refreshError != nil { await refreshEverything() }
            return
        }
        let version = dataVersion
        await refreshHistory()
        // A reload since then already covers it.
        if history.etag != before, dataVersion == version { dataChanged() }
    }

    // MARK: Sync now

    var isSyncing: Bool {
        if case .running = sync { return true }
        return false
    }

    @ObservationIgnored private var syncTask: Task<Void, Never>?

    /// Starts Sync now with the owner present (not counted against the banks' daily reads)
    /// and follows it until it ends, even when the screen that started it goes away. Whatever
    /// the outcome, screens reload once it stops. Signing out cancels it.
    func syncNow(full: Bool = false) {
        guard !isSyncing else { return }
        sync = .running(full: full)
        syncTask = Task { await runSync(full: full) }
    }

    private func runSync(full: Bool) async {
        let run: SyncRun
        do {
            run = try await api.startSync(full: full)
        } catch {
            if !Task.isCancelled { sync = error is CancellationError ? .idle : .failed(error.localizedDescription) }
            return
        }
        let outcome = await follow(run, full: full, until: Date().addingTimeInterval(full ? 600 : 240))
        guard !Task.isCancelled else { return }
        sync = outcome
        // The banks may have been read even when following the run failed.
        dataChanged()
    }

    /// Asks every few seconds until the run ends; a dropped connection is retried until the
    /// deadline. There is always one more ask after the deadline passes, so a run that ended
    /// while the app was in the background is reported as it ended.
    private func follow(_ run: SyncRun, full: Bool, until deadline: Date) async -> SyncPhase {
        var current = run
        var lastError: Error?
        while current.state.isInProgress {
            do {
                try await Task.sleep(for: .seconds(3))
                current = try await api.syncState(id: run.id)
                lastError = nil
            } catch is CancellationError {
                return .idle
            } catch let error as APIError {
                guard case .network = error else { return .failed(error.localizedDescription) }
                lastError = error
            } catch {
                return .failed(error.localizedDescription)
            }
            if current.state.isInProgress, Date() >= deadline {
                if let lastError { return .failed(lastError.localizedDescription) }
                return .failed(String(localized: "The sync is taking a while. It carries on; pull to refresh later."))
            }
        }
        switch current.state {
        case .complete:
            return .finished(full: full)
        case .skipped:
            return .failed(String(localized: "Another sync was already running. Its results will show when it ends."))
        case .failed:
            let reason = current.error.map { " (\($0))" } ?? ""
            return .failed(String(localized: "The sync failed\(reason). The Worker's logs say why."))
        case .not_found:
            return .failed(String(localized: "The Worker no longer knows this sync. Pull to refresh to see what it read."))
        case .running, .other:
            return .failed(String(localized: "The sync is taking a while. It carries on; pull to refresh later."))
        }
    }

    func dismissSyncResult() {
        if !isSyncing { sync = .idle }
    }

    func signOut() async {
        syncTask?.cancel()
        syncTask = nil
        await auth.signOut()
    }

    /// Forgets what the app holds of a session that ended, signed out or refused by Access:
    /// RootView calls it once signed out, when the screens that loaded are gone.
    func forgetSession() async {
        syncTask?.cancel()
        syncTask = nil
        sharedReload?.task.cancel()
        sharedReload = nil
        await api.clearCache()
        await history.forget()
        accounts = [:]
        accountTitles = [:]
        payeeLists = [:]
        referenceDataLoadedAt = nil
        PayeeSpotlight.update([])
        confirmedCategories = [:]
        confirmedNotes = [:]
        referenceDataError = nil
        sync = .idle
    }
}

/// Whether the phone has a network path (NWPathMonitor).
@Observable
final class Connectivity {
    private(set) var isOffline = false

    /// Follows the network path until cancelled; the root view runs it.
    func watch() async {
        for await path in NWPathMonitor() {
            let offline = path.status != .satisfied
            if offline != isOffline { isOffline = offline }
        }
    }
}
