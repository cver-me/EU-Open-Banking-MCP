import SwiftUI

struct ConnectionDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let connection: Connection
    /// Opens the bank's login from Settings, which reloads with the renewed connection after.
    let open: (URL) -> Void

    @State private var isWorking = false
    @State private var error: String?
    @State private var showsRemoveConfirmation = false

    var body: some View {
        List {
            Section {
                LabeledContent("Status", value: connection.state.name)
                if let date = connection.expiresAt {
                    LabeledContent("Access until", value: date.formatted(date: .long, time: .omitted))
                }
                if let connected = Timestamp.parse(connection.connectedAt) {
                    LabeledContent("Connected", value: connected.formatted(date: .long, time: .omitted))
                }
                if let country = connection.country {
                    LabeledContent("Country", value: Locale.current.localizedString(forRegionCode: country) ?? country)
                }
                if let type = connection.psuType {
                    LabeledContent("Type", value: type.name)
                }
            }

            if let accounts = connection.accounts, !accounts.isEmpty {
                Section("Accounts") {
                    ForEach(accounts, id: \.accountId) { account in
                        LabeledContent(model.account(account.accountId).map(model.title) ?? account.title, value: account.currency)
                    }
                }
            }

            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }

            Section {
                Button(action: renew) {
                    HStack {
                        Text(connection.state.needsAttention ? "Reconnect" : "Renew Access")
                        if isWorking { Spacer(); ProgressView() }
                    }
                }
                .disabled(isWorking)
            } footer: {
                Text("Opens your bank's login. Afterwards, press Sync Now: some banks share older history only right after you log in.")
            }

            Section {
                Button("Remove Bank", role: .destructive) { showsRemoveConfirmation = true }
                    .disabled(isWorking)
            } footer: {
                Text("Its accounts and their stored history are removed at the next sync.")
            }
        }
        .navigationTitle(connection.name)
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Remove \(connection.name)?", isPresented: $showsRemoveConfirmation, titleVisibility: .visible) {
            Button("Remove Bank", role: .destructive, action: remove)
        } message: {
            Text("Finance stops reading this bank and deletes its stored history at the next sync. This can't be undone.")
        }
    }

    /// Marked working before the next tap can land, so a double tap sends one request.
    private func renew() {
        guard !isWorking else { return }
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                let link = try await model.api.renewLink(connectionId: connection.connectionId).link
                error = nil
                open(link)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func remove() {
        guard !isWorking else { return }
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                try await model.api.removeConnection(connectionId: connection.connectionId)
                model.dataChanged()
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
