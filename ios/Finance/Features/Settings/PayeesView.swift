import SwiftUI

/// The categories of the most used payees (up to 1000), who chose them, the other names that
/// count as each, and a way to change them: spending categories of payees paid, or income
/// categories of payees that sent money.
struct PayeesView: View {
    @Environment(AppModel.self) private var model
    @State private var filters = Filters()
    @State private var query = ""
    @State private var editing: PayeeCategory?

    private struct Filters: Equatable {
        var direction: MoneyDirection = .out
        var filter: PayeeFilter = .all
        var category: Category?
        /// nil: the whole history.
        var lookbackMonths: Int?

        /// The whole history's payees, either way, as the app keeps them loaded (at most 1000 each).
        var isDefault: Bool { filter == .all && category == nil && lookbackMonths == nil }
    }

    private var direction: MoneyDirection { filters.direction }

    var body: some View {
        // One loading view throughout, so changing a filter dims the list rather than replacing it.
        // Opens on the list the app keeps loaded. Loads read both lists in one answer, which the
        // phone keeps, so switching direction shows the kept answer at once while it loads.
        LoadingView(id: filters, initial: filters.isDefault ? model.payees(direction) : nil) { [filters] in
            if filters.isDefault {
                let lists = try await model.api.payeeLists()
                return filters.direction == .out ? lists.out : lists.in
            }
            return try await model.api.payees(filters.direction, filter: filters.filter, category: filters.category, lookbackMonths: filters.lookbackMonths)
        } content: { response in
            PayeeCategoryList(response: response, query: query, direction: $filters.direction) { editing = $0 }
        }
        .navigationTitle("Payee Categories")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "Payee")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("Show", selection: $filters.filter) {
                        ForEach(PayeeFilter.allCases) { Text($0.name).tag($0) }
                    }
                    .pickerStyle(.menu)
                    Picker("Category", selection: $filters.category) {
                        Text("Every Category").tag(Category?.none)
                        ForEach(Category.assignable(direction)) { Label($0.name, systemImage: $0.symbol).tag(Optional($0)) }
                    }
                    .pickerStyle(.menu)
                    Picker(direction == .out ? "Paid In" : "Received In", selection: $filters.lookbackMonths) {
                        Text("All Time").tag(Int?.none)
                        Text("Last 3 Months").tag(Int?.some(3))
                        Text("Last 6 Months").tag(Int?.some(6))
                        Text("Last 12 Months").tag(Int?.some(12))
                    }
                    .pickerStyle(.menu)
                } label: {
                    FilterLabel(isFiltered: !filters.isDefault)
                }
            }
        }
        .sheet(item: $editing) { payee in
            PayeeSheet(payeeKey: payee.payeeKey, payee: payee.payee, direction: direction)
        }
        // A category of the other list filters nothing here.
        .onChange(of: direction) {
            if let category = filters.category, !Category.assignable(direction).contains(category) { filters.category = nil }
        }
    }
}

/// The payees shown, searched by name, with the direction to switch between their lists.
private struct PayeeCategoryList: View {
    let response: PayeesResponse
    let query: String
    @Binding var direction: MoneyDirection
    let select: (PayeeCategory) -> Void

    var body: some View {
        let payees = filtered
        List {
            // The kept lists didn't reload: what shows may be from before the last change.
            ReferenceDataProblem()
            Section {
                Picker("Direction", selection: $direction) {
                    ForEach(MoneyDirection.allCases) { Text($0.categoriesName).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            } footer: {
                let totals = response.totals
                if totals.byWording > 0 {
                    Text("\(totals.byYou) chosen by you, \(totals.byModel) by the model, \(totals.byWording) money back by the bank's wording, \(totals.undecided) undecided.")
                } else {
                    Text("\(totals.byYou) chosen by you, \(totals.byModel) by the model, \(totals.undecided) undecided.")
                }
            }
            Section {
                ForEach(payees) { payee in
                    Button {
                        select(payee)
                    } label: {
                        PayeeRow(payee: payee, direction: direction)
                    }
                    .tint(.primary)
                }
            }
        }
        .overlay {
            if payees.isEmpty {
                if query.isEmpty {
                    ContentUnavailableView("No Payees", systemImage: "person.crop.circle.badge.checkmark")
                } else {
                    ContentUnavailableView.search(text: query)
                }
            }
        }
    }

    private var filtered: [PayeeCategory] {
        let text = query.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return response.payees }
        return response.payees.filter { $0.payee.localizedStandardContains(text) }
    }
}

private struct PayeeRow: View {
    @Environment(AppModel.self) private var model
    let payee: PayeeCategory
    let direction: MoneyDirection

    /// As the owner just set it, until this list reloads.
    private var category: Category { model.confirmedCategory(of: payee.payeeKey, direction) ?? payee.category }

    var body: some View {
        HStack(spacing: 12) {
            CategoryIcon(category: category)
            VStack(alignment: .leading, spacing: 2) {
                Text(payee.payee).lineLimit(1)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if payee.isYours {
                Image(systemName: "person.fill.checkmark")
                    .foregroundStyle(.tint)
                    .accessibilityLabel("Chosen by you")
            }
        }
    }

    private var subtitle: String {
        var parts = [category.name]
        if payee.source == .model, let confidence = payee.confidence {
            parts.append(String(localized: "model, \(Int((confidence * 100).rounded()))% sure"))
        }
        parts.append(direction == .out
            ? String(localized: "\(payee.transactions) payments")
            : String(localized: "\(payee.transactions) received"))
        if let names = payee.alsoKnownAs, !names.isEmpty {
            parts.append(names.count == 1 ? String(localized: "1 other name") : String(localized: "\(names.count) other names"))
        }
        return parts.joined(separator: " · ")
    }
}
