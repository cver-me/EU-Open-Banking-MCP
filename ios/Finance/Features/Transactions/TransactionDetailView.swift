import SwiftUI

/// A list row in full. A move between the owner's own accounts says so, as its row does, with
/// the account on its other side and what arrived or left there when that differs.
struct TransactionDetailView: View {
    @Environment(AppModel.self) private var model
    let row: HistoryRow
    /// Off when opened from this payee's own list: going there would only go back.
    var linksToPayee = true
    @State private var sheet: Sheet?

    private var transaction: Transaction { row.item.transaction }
    private var categoryDirection: MoneyDirection { row.item.categoryDirection }
    private var knownCategory: Transaction.PayeeCategory? { row.item.knownCategory }

    var body: some View {
        List {
            Section {
                TransactionHeader(row: row)
                    .listRowBackground(Color.clear)
            }

            if row.item.isTransfer {
                Section {
                    if let other = transaction.otherSide {
                        LabeledContent(transaction.direction == .debit ? String(localized: "To") : String(localized: "From"), value: model.accountName(other.accountId))
                    }
                    if let other = transaction.otherSideIfDifferent {
                        LabeledContent(transaction.direction == .debit ? String(localized: "Received") : String(localized: "Sent"), value: AmountText.format(other.amount, other.currency))
                    }
                } footer: {
                    Text("Money moved between your own accounts: it counts as neither income nor spending.")
                }
            }

            Section {
                if let category = row.item.kindCategory {
                    // Its kind decides it, as the totals count it: the payee's category changes nothing here.
                    LabeledContent("Category", value: category.name)
                } else {
                    Button {
                        sheet = .payee
                    } label: {
                        LabeledContent("Category") {
                            HStack(spacing: 6) {
                                if let category = model.category(of: transaction.payeeKey, categoryDirection, known: knownCategory) {
                                    Text(category.name)
                                } else if model.payees(categoryDirection) != nil {
                                    Text("Not set")
                                }
                                // It opens a sheet to change it: show it can be tapped.
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                    .tint(.primary)
                }
                if linksToPayee {
                    NavigationLink("All from \(transaction.payee)", value: FeedRoute.payee(transaction.payeeKey, title: transaction.payee))
                }
            } footer: {
                if let note = row.item.analysis?.kind.categoryNote {
                    Text(note)
                } else {
                    Text("The category applies to every payment to or from this payee.")
                }
            }

            if let bank = transaction.bankPayee {
                BankNameSection(bank: bank, payee: transaction.payee)
            }

            Section("Details") {
                LabeledContent("Account", value: model.accountName(transaction.accountId))
                if let date = transaction.transactionDate { LabeledContent("Date", value: date.formatted) }
                if let date = transaction.bookingDate { LabeledContent("Booked", value: date.formatted) }
                if let date = transaction.valueDate { LabeledContent("Value date", value: date.formatted) }
                if let type = transaction.bankTransactionDescription { LabeledContent("Type", value: type) }
                if let counterparty = transaction.counterparty, counterparty != transaction.payee {
                    LabeledContent("Counterparty", value: counterparty)
                }
            }

            if let description = transaction.description, !description.isEmpty {
                Section("Description") {
                    Text(description)
                        .textSelection(.enabled)
                }
            }

            NoteSection(note: model.note(of: row.item)) { sheet = .note }

            if transaction.reference != nil || transaction.paymentReference != nil {
                Section("References") {
                    if let reference = transaction.paymentReference {
                        LabeledContent("Payment reference") { Text(reference).textSelection(.enabled) }
                    }
                    if let reference = transaction.reference {
                        LabeledContent("Bank reference") { Text(reference).textSelection(.enabled) }
                    }
                }
            }
        }
        .navigationTitle(transaction.date?.formatted ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $sheet) { sheet in
            switch sheet {
            case .payee:
                PayeeSheet(payeeKey: transaction.payeeKey, payee: transaction.payee, direction: categoryDirection, known: knownCategory)
            case .note:
                NoteEditor(id: row.item.id, note: model.note(of: row.item))
            }
        }
    }

    /// The one sheet the screen shows at a time.
    private enum Sheet: Identifiable {
        case payee
        case note

        var id: Self { self }
    }
}

/// The owner's note on the transaction, or a way to add one; tapping the note edits it.
private struct NoteSection: View {
    let note: String?
    let edit: () -> Void

    var body: some View {
        Section {
            if let note {
                Button(action: edit) {
                    Text(note)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .tint(.primary)
                .accessibilityHint("Edits the note")
            } else {
                Button("Add Note", systemImage: "note.text.badge.plus", action: edit)
            }
        } header: {
            if note != nil { Text("Note") }
        }
    }
}

/// The payee, what moved and, for money in another currency, what it was there.
private struct TransactionHeader: View {
    let row: HistoryRow
    private var transaction: Transaction { row.item.transaction }

    var body: some View {
        VStack(spacing: 8) {
            TransactionIcon(item: row.item, size: 56)
            Text(transaction.payee)
                .font(.title3.weight(.semibold))
                .multilineTextAlignment(.center)
            AmountText(amount: transaction.amount, currency: transaction.currency, direction: transaction.direction, isOwnMoney: row.item.isTransfer)
                .font(.system(.largeTitle, design: .rounded, weight: .bold))
            if let original = transaction.originalAmount, let currency = transaction.originalCurrency {
                Text(AmountText.format(original, currency))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 6) {
                if transaction.isPending { Badge(text: transaction.status.name, color: .orange) }
                // Money back for what was paid: it lowers the payee's spending, it isn't income.
                if row.item.analysis?.kind == .refund { Badge(text: Kind.refund.name, color: .green) }
            }
        }
        .frame(maxWidth: .infinity)
    }
}

/// A short status under the amount: Pending, Money back.
private struct Badge: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(color.opacity(0.15), in: .capsule)
            .foregroundStyle(color)
    }
}

/// The name the bank gave a payee merged into another, and a way to count it on its own again.
private struct BankNameSection: View {
    @Environment(AppModel.self) private var model
    let bank: Transaction.BankPayee
    /// The payee it counts as now.
    let payee: String
    @State private var keepingApart = false
    @State private var keptApart = false
    @State private var error: String?

    var body: some View {
        Section {
            LabeledContent("Name at the bank", value: bank.payee)
            if keptApart {
                Label("Kept apart", systemImage: "checkmark")
            } else {
                Button("Keep Apart from \(payee)", action: keepApart)
                    .disabled(keepingApart)
            }
        } footer: {
            if let error {
                Text(error).foregroundStyle(.red)
            } else if keptApart {
                Text("Payments under this name now count on their own.")
            } else {
                Text("Payments under this name count as \(payee). Keep it apart to count them on their own.")
            }
        }
    }

    private func keepApart() {
        guard !keepingApart else { return }
        keepingApart = true
        Task {
            defer { keepingApart = false }
            do {
                try await model.setSamePayee(bank.payeeKey, as: nil)
                keptApart = true
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// A payee's category, chosen or handed back to the model, and which other names count as it.
/// Out: its spending category; in: the income category of the money it sends.
struct PayeeSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let payeeKey: String
    let payee: String
    let direction: MoneyDirection
    /// The category a transaction came with, for a payee outside the loaded payee list.
    var known: Transaction.PayeeCategory? = nil
    @State private var saving: Category?? = nil
    @State private var keepingApart: String?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                if let current {
                    Section {
                        LabeledContent("Now", value: current.category.name)
                        if let fromList {
                            LabeledContent("Chosen by", value: String(localized: "You, in \(fromList.categoriesName) Categories"))
                        } else {
                            LabeledContent("Chosen by", value: current.source.chosenBy)
                        }
                        if current.source == .you, let modelChoice = entry?.modelChoice {
                            LabeledContent("Model would choose", value: modelChoice.name)
                        }
                    }
                }
                Section {
                    ForEach(Category.assignable(direction)) { category in
                        Button {
                            choose(category)
                        } label: {
                            HStack(spacing: 12) {
                                CategoryIcon(category: category, size: 28)
                                Text(category.name).foregroundStyle(.primary)
                                Spacer()
                                if saving == .some(category) {
                                    ProgressView()
                                } else if isCurrent(category) {
                                    Image(systemName: "checkmark").foregroundStyle(Color.accentColor).fontWeight(.semibold)
                                }
                            }
                        }
                        .tint(.primary)
                        .accessibilityAddTraits(isCurrent(category) ? .isSelected : [])
                    }
                } footer: {
                    if let fromList {
                        Text("Transfers in \(fromList.categoriesName) Categories covers this payee's money both ways. A category here applies to \(direction == .out ? "money out" : "money in") instead.")
                    } else if direction == .in {
                        Text("Money back is cashback, rewards and shares paid back: it counts as refunds, not income. Transfers are your own money.")
                    }
                }
                // Set in the other list: there is nothing of this list's to hand back.
                if current?.source == .you, fromList == nil {
                    Section {
                        Button("Let the Model Decide") { choose(nil) }
                    } footer: {
                        Text("Removes your choice; the model picks a category at the next sync.")
                    }
                }
                // Names are one payee whichever way money went: either list has them.
                if let names = (model.payeesByKey(.out)[payeeKey] ?? model.payeesByKey(.in)[payeeKey])?.alsoKnownAs, !names.isEmpty {
                    AlsoKnownAsSection(names: names, payee: payee, keepingApart: $keepingApart)
                }
                Section {
                    NavigationLink("Same Payee As…") {
                        SamePayeePicker(payeeKey: payeeKey, payee: payee) { dismiss() }
                    }
                } footer: {
                    Text("For one payee under two names, such as a shop or a person your banks name differently: \(payee)'s money then counts under the other payee, with its categories.")
                }
            }
            .navigationTitle(payee)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }
                }
            }
            .disabled(saving != nil || keepingApart != nil)
        }
        .presentationDetents([.large])
    }

    /// The payee in this direction's loaded list.
    private var entry: PayeeCategory? {
        model.payeesByKey(direction)[payeeKey]
    }

    /// The payee's category now: from the payee list, else as the transaction came with it.
    private var current: (category: Category, source: CategorySource)? {
        if let entry { return (entry.category, entry.source ?? .unknown) }
        return known.map { ($0.category, $0.source) }
    }

    private func isCurrent(_ category: Category) -> Bool {
        current?.category == category
    }

    /// The other list, when the owner's Transfers there decides this list's money.
    private var fromList: MoneyDirection? {
        entry?.fromList
    }

    /// Marks the choice as saving before the next tap can land, so a double tap saves once.
    private func choose(_ category: Category?) {
        guard saving == nil else { return }
        saving = .some(category)
        Task { await save(category) }
    }

    private func save(_ category: Category?) async {
        defer { saving = nil }
        do {
            try await model.setCategory(category, for: payeeKey, direction)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Other names that count as a payee, each of which can be kept apart again.
private struct AlsoKnownAsSection: View {
    @Environment(AppModel.self) private var model
    let names: [PayeeCategory.OtherName]
    let payee: String
    /// The name being kept apart: the sheet waits for it, as both change what counts where.
    @Binding var keepingApart: String?
    @State private var error: String?

    var body: some View {
        Section {
            ForEach(names) { name in
                LabeledContent {
                    if keepingApart == name.payeeKey {
                        ProgressView()
                    } else {
                        Button("Keep Apart") { keepApart(name.payeeKey) }
                            .buttonStyle(.borderless)
                            .disabled(keepingApart != nil)
                    }
                } label: {
                    Text(name.payee)
                    Text(name.source == .you ? "Merged by you" : "Merged by the model")
                }
            }
        } header: {
            Text("Also Known As")
        } footer: {
            if let error {
                Text(error).foregroundStyle(.red)
            } else {
                Text("Payments under these names count as \(payee). Keep one apart to count it on its own again.")
            }
        }
    }

    private func keepApart(_ name: String) {
        guard keepingApart == nil else { return }
        keepingApart = name
        Task {
            defer { keepingApart = nil }
            do {
                try await model.setSamePayee(name, as: nil)
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// Picks the payee another counts as: one merchant under two names.
private struct SamePayeePicker: View {
    @Environment(AppModel.self) private var model
    let payeeKey: String
    let payee: String
    let done: () -> Void
    @State private var query = ""
    @State private var chosen: PayeeCategory?
    /// The payee being merged into, which shows the progress.
    @State private var merging: PayeeCategory?
    @State private var error: String?

    var body: some View {
        let paid = candidates(.out)
        let sent = candidates(.in)
        List {
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }
            section("Paid", paid)
            section("Sent You Money", sent)
        }
        .overlay {
            if paid.isEmpty, sent.isEmpty {
                if model.payees(.out) == nil {
                    if model.referenceDataError == nil {
                        ProgressView()
                    } else {
                        ContentUnavailableView {
                            Label("Couldn't Load Payees", systemImage: "exclamationmark.triangle")
                        } actions: {
                            Button("Try Again") { Task { await model.loadReferenceData() } }
                        }
                    }
                } else {
                    ContentUnavailableView.search(text: query)
                }
            }
        }
        .navigationTitle("Same Payee As")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "Payee")
        .confirmationDialog("Same Payee?", isPresented: isChoosing, titleVisibility: .visible, presenting: chosen) { other in
            Button("Count as \(other.payee)") { merge(into: other) }
        } message: { other in
            Text("Money to and from \(payee) will count as \(other.payee), with its categories. You can keep them apart again.")
        }
        .disabled(merging != nil)
    }

    @ViewBuilder
    private func section(_ title: LocalizedStringKey, _ payees: [PayeeCategory]) -> some View {
        if !payees.isEmpty {
            Section(title) {
                ForEach(payees) { other in
                    Button {
                        chosen = other
                    } label: {
                        HStack(spacing: 12) {
                            CategoryIcon(category: other.category, size: 28)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(other.payee).lineLimit(1)
                                Text(other.category.name)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            if merging?.payeeKey == other.payeeKey {
                                Spacer()
                                ProgressView()
                            }
                        }
                    }
                    .tint(.primary)
                }
            }
        }
    }

    /// Every payee paid (out), or that only sent money (in), but this one.
    private func candidates(_ direction: MoneyDirection) -> [PayeeCategory] {
        let paid = model.payeesByKey(.out)
        let others = (model.payees(direction)?.payees ?? [])
            .filter { $0.payeeKey != payeeKey && (direction == .out || paid[$0.payeeKey] == nil) }
        let text = query.trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? others : others.filter { $0.payee.localizedStandardContains(text) }
    }

    private var isChoosing: Binding<Bool> {
        Binding { chosen != nil } set: { if !$0 { chosen = nil } }
    }

    private func merge(into other: PayeeCategory) {
        guard merging == nil else { return }
        merging = other
        Task {
            defer { merging = nil }
            do {
                try await model.setSamePayee(payeeKey, as: other.payeeKey)
                done()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
