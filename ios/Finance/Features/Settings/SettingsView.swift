import SwiftUI

/// Banks, sync, payee categories and the app lock; opened from Home's toolbar as a sheet.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage(AppLock.settingKey) private var requireAuthentication = true
    @State private var path = NavigationPath()
    @State private var link: URL?
    @State private var showsSignOutConfirmation = false

    var body: some View {
        NavigationStack(path: $path) {
            LoadingView(load: model.api.status) { status in
                List {
                    StoreProblemSection(store: status.store)
                    BanksSection(status: status)
                    SyncSection(store: status.store)
                    Section {
                        NavigationLink(value: SettingsRoute.payees) {
                            LabeledContent("Payee Categories") {
                                if undecidedPayees > 0 { Text("\(undecidedPayees) undecided") }
                            }
                        }
                        NavigationLink("Notes", value: SettingsRoute.notes)
                    }
                    Section {
                        Toggle("Require \(AppLock.biometryName)", isOn: $requireAuthentication)
                    } footer: {
                        Text("Asked when you open Finance and when you come back to it.")
                    }
                    Section {
                        Button("Sign Out", role: .destructive) { showsSignOutConfirmation = true }
                    } footer: {
                        Text(Config.workerURL.host() ?? "")
                    }
                }
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }
                }
            }
            .navigationDestination(for: Connection.self) { ConnectionDetailView(connection: $0, open: openBankLink) }
            // Notes open their transactions, and those their payee's list.
            .financeDestinations()
            .navigationDestination(for: SettingsRoute.self) { route in
                switch route {
                case .payees: PayeesView()
                case .notes: NotesView()
                case .addBank: AddBankView()
                case .banks(let country): BankSearchView(country: country, open: openBankLink)
                }
            }
            .safariSheet($link, onDismiss: model.dataChanged)
            .syncResultAlert()
            .confirmationDialog("Sign out of Finance?", isPresented: $showsSignOutConfirmation, titleVisibility: .visible) {
                Button("Sign Out", role: .destructive) { Task { await model.signOut() } }
            } message: {
                Text("You'll need your passkey to sign in again.")
            }
        }
    }

    /// Back to Settings, then the bank's login in Safari; its accounts, and a renewed
    /// connection's new state, show here after.
    private func openBankLink(_ url: URL) {
        path = NavigationPath()
        link = url
    }

    /// Payees whose category the model hasn't decided yet, in both lists.
    private var undecidedPayees: Int {
        MoneyDirection.allCases.reduce(0) { $0 + (model.payees($1)?.totals.undecided ?? 0) }
    }
}

/// Why stored history can't be read, when it can't.
private struct StoreProblemSection: View {
    let store: StatusResponse.Store

    var body: some View {
        if !store.available {
            Section {
                Label {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Stored history is unavailable").fontWeight(.semibold)
                        if let help = store.help { Text(help).font(.caption).foregroundStyle(.secondary) }
                    }
                } icon: {
                    Image(systemName: "externaldrive.badge.exclamationmark").foregroundStyle(.red)
                }
            }
        }
    }

}

/// Each connection with its state, what couldn't be listed, and the way to connect another.
private struct BanksSection: View {
    let status: StatusResponse

    var body: some View {
        Section {
            ForEach(status.connections) { connection in
                NavigationLink(value: connection) {
                    ConnectionRow(connection: connection)
                }
            }
            ForEach(status.connectionErrors, id: \.self) { problem in
                Label("\(problem.banks): \(problem.problem.text)", systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            NavigationLink(value: SettingsRoute.addBank) {
                Label("Connect a Bank", systemImage: "plus")
            }
        } header: {
            Text("Banks")
        } footer: {
            if status.connections.contains(where: { $0.state == .expiring_soon }) {
                Text("Expiring connections keep working until their date; renew them when convenient.")
            }
        }
    }

}

/// When the banks were last read and what went wrong, accounts left behind, and Sync now.
private struct SyncSection: View {
    let store: StatusResponse.Store

    var body: some View {
        Section {
            if let last = store.lastSync, let date = Timestamp.parse(last.finishedAt) {
                LabeledContent("Last sync") {
                    Text("\(date, format: .relative(presentation: .named)) · \(last.trigger == "manual" ? String(localized: "by you") : String(localized: "scheduled"))")
                }
                ForEach(last.problems, id: \.self) { problem in
                    Label(problem.text, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(.orange)
                }
            }
            if let covered = store.coveredFrom {
                LabeledContent("History from", value: Day(iso: String(covered.prefix(10))).formatted)
            }
            ForEach(store.staleAccounts ?? [], id: \.accountId) { stale in
                LabeledContent(stale.institution) {
                    if let date = Timestamp.parse(stale.lastSyncedAt) {
                        Text("Not updated since \(date, format: .relative(presentation: .named))")
                    } else {
                        Text("Not synced yet")
                    }
                }
                .foregroundStyle(.orange)
            }
            SyncButton()
            SyncButton(full: true)
        } header: {
            Text("Sync")
        } footer: {
            Text("The Worker reads your banks every six hours. Sync now reads them with you present, so it doesn't use up a bank's daily allowance.")
        }
    }
}

/// The screens Settings pushes, by value so that connecting a bank can go back to the start.
enum SettingsRoute: Hashable {
    case payees
    case notes
    case addBank
    case banks(Country)
}

struct ConnectionRow: View {
    @Environment(AppModel.self) private var model
    let connection: Connection

    var body: some View {
        HStack(spacing: 12) {
            InitialsIcon(name: connection.name)
            VStack(alignment: .leading, spacing: 2) {
                Text(connection.name)
                HStack(spacing: 4) {
                    Circle().fill(color).frame(width: 7, height: 7)
                    Text(subtitle)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                if let accounts {
                    Text(accounts)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
    }

    /// Its accounts, which tell two connections to the same bank apart.
    private var accounts: String? {
        guard let accounts = connection.accounts, !accounts.isEmpty else { return nil }
        return accounts.map { model.account($0.accountId).map(model.title) ?? $0.title }.formatted(.list(type: .and))
    }

    private var subtitle: String {
        if connection.state == .active || connection.state == .expiring_soon, let date = connection.expiresAt {
            return "\(connection.state.name) · \(String(localized: "until")) \(date.formatted(date: .abbreviated, time: .omitted))"
        }
        return connection.state.name
    }

    private var color: Color {
        switch connection.state {
        case .active: .green
        case .expiring_soon: .yellow
        case .expired, .needs_reconnect: .red
        case .unavailable: .gray
        case .unknown: .orange
        }
    }
}

/// Starts Sync now, or asks before a full re-read; the app otherwise follows the Worker's scheduled
/// syncs. Spins while its own kind of sync runs.
struct SyncButton: View {
    @Environment(AppModel.self) private var model
    var full = false
    @State private var confirmsFullReRead = false

    var body: some View {
        Button {
            if full { confirmsFullReRead = true } else { model.syncNow() }
        } label: {
            HStack {
                if full {
                    Label("Full Re-read…", systemImage: "clock.arrow.trianglehead.counterclockwise.rotate.90")
                } else {
                    Label("Sync Now", systemImage: "arrow.clockwise")
                }
                if model.sync == .running(full: full) {
                    Spacer()
                    ProgressView()
                }
            }
        }
        .disabled(model.isSyncing)
        .confirmationDialog("Read all the history every bank shares?", isPresented: $confirmsFullReRead, titleVisibility: .visible) {
            Button("Full Re-read") { model.syncNow(full: true) }
        } message: {
            Text("Use this right after connecting a bank: some banks share older history only shortly after you log in.")
        }
    }
}
