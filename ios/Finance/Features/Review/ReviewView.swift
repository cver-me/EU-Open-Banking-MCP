import SwiftUI

/// Findings worth a look: possible duplicates, fees, price rises, missed and unusual payments.
struct ReviewView: View {
    static let defaultDays = 30

    @Environment(AppModel.self) private var model
    @State private var days = defaultDays
    @State private var accountId: String?
    /// Findings for the default period and every account, already loaded by Overview.
    var preloaded: ReviewResponse?

    private struct Filters: Equatable {
        let days: Int
        let accountId: String?
    }

    var body: some View {
        LoadingView(id: Filters(days: days, accountId: accountId), initial: preloaded) { [days, accountId] in
            try await model.api.review(.last(days: days), accountId: accountId)
        } content: { review in
            // New payees are left out: a first payment somewhere is rarely worth a look.
            let findings = review.findings.filter { $0.type != .new_payee }
            // A list even when empty, so pull to refresh still works.
            List {
                if !findings.isEmpty {
                    ForEach(grouped(findings.filter(\.needsYou)), id: \.type) { group in
                        Section(group.type.title) {
                            rows(group.findings)
                        }
                    }
                    // For information, after what needs the owner; Home's badge doesn't count them.
                    let stopped = findings.filter { !$0.needsYou }
                    if !stopped.isEmpty {
                        Section {
                            rows(stopped)
                        } header: {
                            Text("Looks Stopped")
                        } footer: {
                            Text("Regular payments not seen since they were due: cancelled, or worth a look if it was a bill.")
                        }
                    }
                    Section {
                    } footer: {
                        FreshnessFooter(review.freshness)
                    }
                }
            }
            .overlay {
                if findings.isEmpty {
                    ContentUnavailableView("Nothing to Check", systemImage: "checkmark.seal", description: Text("No duplicates, fees or unusual payments in the last \(days) days."))
                }
            }
        }
        .navigationTitle("Worth Checking")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("Period", selection: $days) {
                        Text("Last 30 Days").tag(30)
                        Text("Last 90 Days").tag(90)
                        Text("Last Year").tag(365)
                    }
                    AccountMenu(accountId: $accountId)
                } label: {
                    FilterLabel(isFiltered: accountId != nil)
                }
            }
        }
    }

    private func rows(_ findings: [Finding]) -> some View {
        ForEach(findings, id: \.self) { finding in
            NavigationLink(value: finding) {
                FindingRow(finding: finding)
            }
        }
    }

    /// Findings by type, in the order the Worker ranked them.
    private func grouped(_ findings: [Finding]) -> [(type: FindingType, findings: [Finding])] {
        var order: [FindingType] = []
        var byType: [FindingType: [Finding]] = [:]
        for finding in findings {
            if byType[finding.type] == nil { order.append(finding.type) }
            byType[finding.type, default: []].append(finding)
        }
        return order.map { ($0, byType[$0]!) }
    }
}

private struct FindingRow: View {
    let finding: Finding

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: finding.type.symbol)
                .foregroundStyle(.tint)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(finding.payee ?? finding.type.title).fontWeight(.medium).lineLimit(1)
                    Spacer()
                    if let amount = finding.amount {
                        AmountText(amount: amount, currency: finding.currency)
                    }
                }
                Text(finding.text)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
            }
        }
    }
}

struct FindingDetailView: View {
    @Environment(AppModel.self) private var model
    let finding: Finding

    var body: some View {
        List {
            Section {
                Text(finding.text)
            } header: {
                Label(finding.type.title, systemImage: finding.type.symbol)
            }
            // A missed payment has none: no header over an empty section.
            if !finding.transactions.isEmpty {
                Section("Transactions") {
                    ForEach(Array(finding.transactions.enumerated()), id: \.offset) { _, transaction in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(transaction.payee).lineLimit(1)
                                Spacer()
                                AmountText(amount: transaction.amount, currency: transaction.currency, direction: transaction.direction)
                            }
                            HStack {
                                Text(transaction.date.formatted)
                                if let account = model.account(transaction.accountId) {
                                    Text("·")
                                    Text(model.name(of: account))
                                }
                                Spacer()
                                Text(transaction.kind.name)
                            }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            if let description = transaction.description, !description.isEmpty {
                                Text(description)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                    }
                }
            }
            if let payeeKey = finding.payeeKey {
                Section {
                    NavigationLink("All from \(finding.payee ?? String(localized: "This Payee"))", value: FeedRoute.payee(payeeKey, title: finding.payee ?? ""))
                }
            }
        }
        .navigationTitle(finding.payee ?? finding.type.title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

extension Finding {
    /// Why it was flagged, in the app's words where the finding carries the facts, else the
    /// Worker's sentence with its dates and plain amounts written the way the app shows them.
    var text: String {
        switch type {
        case .possible_duplicate:
            return String(localized: "\(transactions.count) payments of the same amount on the same or the next day")
        case .missed_recurring where !needsYou:
            guard let date else { return String(localized: "Not seen when it was due. Stopped?") }
            return String(localized: "Due around \(date.formatted), not seen since. Stopped?")
        default:
            return Self.readable(detail, currency: currency)
        }
    }

    /// Turns "2026-11-29" into a date and "5.99" into an amount in `currency`.
    static func readable(_ detail: String, currency: String) -> String {
        var text = detail.replacing(/\d{4}-\d{2}-\d{2}/) { Day(iso: String($0.output)).formatted }
        text = text.replacing(/\b\d+\.\d{2}\b/) { AmountText.format(String($0.output), currency) }
        return text
    }
}
