import SwiftUI

/// Every note of the owner's, newest first, each with its transaction. A note whose transaction
/// the bank replaced, with no single one clearly the same payment, is listed apart: the Worker
/// keeps looking for it at every sync, and the owner can delete it or note the right payment.
struct NotesView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        LoadingView(load: model.api.notes) { response in
            NoteList(notes: response.notes)
        }
        .navigationTitle("Notes")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct NoteList: View {
    @Environment(AppModel.self) private var model
    let notes: [OwnerNote]
    @State private var removing: String?
    @State private var error: String?

    var body: some View {
        let kept = keptTransactions
        let attached = notes.filter(\.isAttached)
        let unattached = notes.filter { !$0.isAttached }
        List {
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }
            if !attached.isEmpty {
                Section {
                    ForEach(attached) { note in
                        Group {
                            if let item = kept[note.id] {
                                NavigationLink(value: TransactionRoute(row: HistoryRow(item: item, arrival: nil))) {
                                    NoteRow(note: note, removing: removing == note.id)
                                }
                            } else {
                                // Not in the kept history yet: shown, not opened.
                                NoteRow(note: note, removing: removing == note.id)
                            }
                        }
                        .deletable { remove(note) }
                    }
                }
            }
            if !unattached.isEmpty {
                Section {
                    ForEach(unattached) { note in
                        NoteRow(note: note, removing: removing == note.id)
                            .deletable { remove(note) }
                    }
                } header: {
                    Text("No Longer at the Bank")
                } footer: {
                    Text("The bank replaced these payments, and no single new one is clearly the same. Finance keeps looking at every sync. To move a note yourself, add it on the right payment and delete it here.")
                }
            }
        }
        .overlay {
            if notes.isEmpty {
                ContentUnavailableView(
                    "No Notes",
                    systemImage: "note.text",
                    description: Text("Add a note on a payment to say what it was for. Search finds it, and Claude reads it.")
                )
            }
        }
        .disabled(removing != nil)
        // A reloaded list is the one to trust: an old failure no longer applies.
        .onChange(of: notes) { error = nil }
    }

    /// The kept history's transactions that have a note here, by id.
    private var keptTransactions: [String: HistoryTransaction] {
        let ids = Set(notes.map(\.id))
        let items = (model.history.snapshot?.transactions ?? []).filter { ids.contains($0.id) }
        return Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    private func remove(_ note: OwnerNote) {
        guard removing == nil else { return }
        removing = note.id
        Task {
            defer { removing = nil }
            do {
                // The list reloads with the new data version.
                try await model.setNote(nil, for: note.id)
                error = nil
            } catch {
                self.error = String(localized: "Couldn't delete the note: \(error.localizedDescription)")
            }
        }
    }
}

/// The note in full, and its payment: payee, amount, day and account.
private struct NoteRow: View {
    @Environment(AppModel.self) private var model
    let note: OwnerNote
    let removing: Bool

    private var transaction: OwnerNote.NotedTransaction { note.transaction }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(note.note)
            HStack(spacing: 4) {
                Text(transaction.payee).lineLimit(1)
                Spacer(minLength: 8)
                if removing {
                    ProgressView()
                } else {
                    AmountText(amount: transaction.amount, currency: transaction.currency, direction: transaction.direction)
                }
            }
            .font(.subheadline)
            HStack(spacing: 4) {
                if transaction.status == .pending || transaction.status == .held {
                    Text(transaction.status.name).foregroundStyle(.orange)
                    Text("·")
                }
                if let date = transaction.date {
                    Text(date.formatted)
                    Text("·")
                }
                Text(model.accountName(transaction.accountId))
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}

private extension View {
    /// Delete by a swipe or from the row's context menu: a gesture is never the only way.
    func deletable(_ delete: @escaping () -> Void) -> some View {
        swipeActions { Button("Delete", systemImage: "trash", role: .destructive, action: delete) }
            .contextMenu { Button("Delete", systemImage: "trash", role: .destructive, action: delete) }
    }
}
