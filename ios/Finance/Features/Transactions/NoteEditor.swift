import SwiftUI

/// The owner's note on one transaction, in their own words: what it was for, who it was with.
/// Search finds it, and agents reading the transaction see it. Saved on one line, at most
/// `maxLength` characters, as the Worker keeps it.
struct NoteEditor: View {
    /// The Worker's limit (NOTE_MAX_LENGTH in worker/src/finance.ts). It counts UTF-16 units, as
    /// JavaScript strings do, so an emoji takes two or more.
    static let maxLength = 280

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// The transaction's id, or the id it had for a note whose transaction is gone.
    let id: String
    /// The note now; nil to add one.
    let note: String?
    @State private var text: String
    /// What is being saved: the edit, or the removal. It shows a spinner there, as the app's other saves do.
    @State private var saving: Saving?
    @State private var error: String?
    @FocusState private var isFocused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasChanges: Bool { trimmed != (note ?? "") }

    init(id: String, note: String?) {
        self.id = id
        self.note = note
        _text = State(initialValue: note ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("What was it for?", text: $text, axis: .vertical)
                        .lineLimit(3...8)
                        .focused($isFocused)
                        // Return saves, as the note is one line.
                        .submitLabel(.done)
                        .onSubmit(saveEdit)
                        .onChange(of: text) {
                            keepOneLine()
                            error = nil
                        }
                } footer: {
                    if let error {
                        Text(error).foregroundStyle(.red)
                    } else {
                        Text("Search finds notes, and Claude reads them with the transaction. \(text.utf16.count) of \(Self.maxLength) characters.")
                    }
                }
                if note != nil {
                    Section {
                        Button(role: .destructive) { save(nil, as: .removal) } label: {
                            HStack {
                                Text("Remove Note")
                                if saving == .removal { Spacer(); ProgressView() }
                            }
                        }
                    }
                }
            }
            .navigationTitle(note == nil ? "Add Note" : "Edit Note")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving == .edit {
                        ProgressView()
                    } else {
                        Button(role: .confirm, action: saveEdit)
                            .disabled(!hasChanges)
                    }
                }
            }
            .disabled(saving != nil)
            .onAppear { isFocused = true }
        }
        // An edit can't be swiped away: Cancel discards it, Done saves it. (The HIG's confirmation,
        // `dismissalConfirmationDialog`, never presented for a swiped sheet on iOS 27.0 or 27.3,
        // on the simulator or an iPhone, not even Apple's own sample.)
        .interactiveDismissDisabled(hasChanges || saving != nil)
    }

    /// Pasted line breaks become spaces, and the note stops at the Worker's limit.
    private func keepOneLine() {
        let line = Self.oneLine(text)
        if line != text { text = line }
    }

    /// The text on one line, cut by whole characters to fit the Worker's limit.
    static func oneLine(_ text: String) -> String {
        var line = String(text.map { $0.isNewline ? " " : $0 })
        while line.utf16.count > maxLength { line.removeLast() }
        return line
    }

    private func saveEdit() {
        guard hasChanges else { return }
        save(trimmed, as: .edit)
    }

    /// An empty note removes it. Marks saving before the next tap can land, so a double tap saves once.
    private func save(_ text: String?, as kind: Saving) {
        guard saving == nil else { return }
        saving = kind
        Task {
            defer { saving = nil }
            do {
                try await model.setNote(text?.isEmpty == false ? text : nil, for: id)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private enum Saving {
        case edit
        case removal
    }
}
