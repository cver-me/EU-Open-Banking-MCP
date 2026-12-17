import SwiftUI

/// A country the providers cover, with its name in the owner's language.
struct Country: Hashable {
    let code: String
    var name: String { Locale.current.localizedString(forRegionCode: code) ?? code }

    /// The EEA through Enable Banking, the UK through TrueLayer, by name.
    static let covered: [Country] = [
        "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IS", "IE", "IT",
        "LV", "LI", "LT", "LU", "MT", "NL", "NO", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "GB",
    ]
    .map(Country.init(code:))
    .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
}

/// Connect a bank: choose a country, find the bank, then log in to it in Safari.
struct AddBankView: View {
    var body: some View {
        List(Country.covered, id: \.code) { country in
            NavigationLink(country.name, value: SettingsRoute.banks(country))
        }
        .navigationTitle("Country")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Finds a bank in a country and opens its login with `open`.
struct BankSearchView: View {
    @Environment(AppModel.self) private var model
    let country: Country
    let open: (URL) -> Void

    @State private var query = ""
    /// `query` once typing pauses: what the list was searched for.
    @State private var searched = ""
    @State private var psuType: PSUType = .personal
    @State private var isConnecting = false
    @State private var connectingBank: String?
    /// The banks a name fitted when it fitted more than one.
    @State private var choices: [String] = []
    @State private var error: String?

    /// The country's banks, or none where the owner picks the bank on the link's page.
    private enum Banks {
        case list(BanksResponse)
        case pickedOnLinkPage(String)
    }

    var body: some View {
        LoadingView(id: search) { [search] () -> Banks in
            do {
                return .list(try await model.api.banks(country: country.code, query: search.query.isEmpty ? nil : search.query, psuType: search.psuType))
            } catch let error as APIError where error.code == .notSupported {
                return .pickedOnLinkPage(error.localizedDescription)
            }
        } content: { banks in
            switch banks {
            case .list(let response): bankList(response)
            case .pickedOnLinkPage(let message): pickOnLinkPage(message)
            }
        }
        .navigationTitle(country.name)
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Bank name")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("Account type", selection: $psuType) {
                        Text(PSUType.personal.name).tag(PSUType.personal)
                        Text(PSUType.business.name).tag(PSUType.business)
                    }
                } label: {
                    Label("Account Type", systemImage: psuType == .business ? "briefcase.fill" : "person.fill")
                }
            }
        }
        .task(id: query) {
            let text = query.trimmingCharacters(in: .whitespaces)
            // Clearing the field shows every bank at once; typing waits for a pause.
            if !text.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            searched = text
        }
        .onChange(of: search) {
            // What the last search's banks or error said no longer applies.
            choices = []
            error = nil
        }
    }

    private var search: Search { Search(query: searched, psuType: psuType) }

    private func bankList(_ response: BanksResponse) -> some View {
        List {
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }
            if !choices.isEmpty {
                Section("Which one?") {
                    ForEach(choices, id: \.self) { bank in bankButton(bank) }
                }
            }
            Section {
                ForEach(response.banks, id: \.self) { bank in bankButton(bank) }
            } footer: {
                if response.total > response.banks.count {
                    Text("\(response.total - response.banks.count) more; search to narrow the list.")
                }
            }
        }
        .overlay {
            if response.banks.isEmpty { ContentUnavailableView.search(text: searched) }
        }
    }

    private func bankButton(_ bank: String) -> some View {
        Button {
            connect(bank)
        } label: {
            HStack {
                Text(bank).foregroundStyle(.primary)
                Spacer()
                if connectingBank == bank { ProgressView() }
            }
        }
        .disabled(isConnecting)
    }

    /// Over an empty list, as every screen's content is one (see LoadableContent).
    private func pickOnLinkPage(_ message: String) -> some View {
        List {}.overlay {
            pickOnLinkPrompt(message)
        }
    }

    private func pickOnLinkPrompt(_ message: String) -> some View {
        ContentUnavailableView {
            Label("Pick Your Bank Next", systemImage: "building.columns")
        } description: {
            Text(message)
            if let error { Text(error).foregroundStyle(.red) }
        } actions: {
            Button {
                connect(nil)
            } label: {
                if isConnecting { ProgressView() } else { Text("Continue") }
            }
            .buttonStyle(.glassProminent)
            .disabled(isConnecting)
        }
    }

    private struct Search: Equatable {
        let query: String
        let psuType: PSUType
    }

    /// Marks the connection as started before the next tap can land, so a double tap asks once.
    private func connect(_ bank: String?) {
        guard !isConnecting else { return }
        isConnecting = true
        connectingBank = bank
        Task { await completeConnect(bank) }
    }

    /// Opens the bank's login, or lists the banks the name fits when it fits more than one.
    private func completeConnect(_ bank: String?) async {
        defer {
            isConnecting = false
            connectingBank = nil
        }
        do {
            let response = try await model.api.connectBank(country: country.code, bank: bank, psuType: psuType)
            if response.result == .link, let link = response.link {
                error = nil
                open(link)
            } else if response.result == .choose_bank {
                choices = response.banks ?? []
                error = choices.isEmpty
                    ? String(localized: "No bank fits that name.")
                    : String(localized: "More than one bank fits that name. Pick the exact one.")
            } else {
                error = String(localized: "The Worker's answer had no link. The app may need an update.")
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
