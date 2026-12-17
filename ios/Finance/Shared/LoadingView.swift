import SwiftUI

/// Data while it loads, once loaded, or after it failed.
enum Loadable<Value> {
    case loading
    case loaded(Value)
    case failed(Error)

    var value: Value? {
        if case .loaded(let value) = self { return value }
        return nil
    }

    var isFailed: Bool {
        if case .failed = self { return true }
        return false
    }
}

/// Loads a screen's data and shows it, a spinner, or the error with a way to try again.
///
/// - Loads when `id` changes and when data on the Worker changed (`dataVersion`). Pull to refresh
///   reloads everything, and its indicator stays until this screen's data is in. Coming back to
///   the screen (another tab, a pushed screen, a sheet) loads again only after a failure.
/// - Data loaded for another `id` is never shown as current: while a new `id` loads, the previous
///   data stays dimmed and disabled under a spinner, so filters inside the content stay put.
/// - A refresh of the same `id` that fails keeps what is shown and says it is stale.
/// - Only the latest load's result is kept, however the loads finish.
/// - With `initial`, data another screen already loaded for `id`, the first load is skipped.
/// - With nothing shown for `id` yet, the last answers stored on the phone show at once while
///   the load runs (`APIClient.fromCache`).
struct LoadingView<ID: Equatable, Value, Content: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(Connectivity.self) private var connectivity
    let id: ID
    let load: () async throws -> Value
    @ViewBuilder let content: (Value) -> Content
    @State private var state: Loadable<Value> = .loading
    /// The `id` that `state` belongs to.
    @State private var stateID: ID?
    @State private var refreshError: Error?
    /// The `id` and data version last loaded; reappearing with the same key doesn't load again.
    @State private var loadedKey: Key?
    /// Counts loads, so a load that finishes after a newer one started is dropped.
    @State private var loads = 0
    /// The key a load is under way for: pull to refresh loads it itself, so its indicator stays
    /// until this screen's data is in, and the task below doesn't load it again.
    @State private var loadingKey: Key?
    /// Bumped when the phone is back online and the last load failed, to load again.
    @State private var reconnects = 0

    init(
        id: ID, initial: Value? = nil,
        load: @escaping () async throws -> Value, @ViewBuilder content: @escaping (Value) -> Content
    ) {
        self.id = id
        self.load = load
        self.content = content
        _state = State(initialValue: initial.map { .loaded($0) } ?? .loading)
        _stateID = State(initialValue: initial == nil ? nil : id)
    }

    var body: some View {
        let isSwitching = stateID != id
        LoadableContent(state: isSwitching && state.value == nil ? .loading : state, retry: reload, content: content)
            .disabled(isSwitching)
            .opacity(isSwitching && state.value != nil ? 0.4 : 1)
            .overlay {
                if isSwitching, state.value != nil { ProgressView().controlSize(.large) }
            }
            .animation(.default, value: isSwitching)
            .refreshFailure(isSwitching ? nil : refreshError)
            // Back online after a load gave up waiting for one: it loads again by itself.
            .onChange(of: connectivity.isOffline) { _, offline in
                if !offline, stateID == id, refreshError != nil || state.isFailed { reconnects += 1 }
            }
            .task(id: Trigger(key: key, reconnects: reconnects)) {
                // `initial` already shows this id's data.
                if loadedKey == nil, stateID == id, state.value != nil {
                    loadedKey = key
                    return
                }
                guard key != loadedKey, key != loadingKey else { return }
                await reload()
            }
            // Everything reloads (other screens through their own data version), and the
            // indicator stays until this screen's data is in.
            .refreshable {
                model.dataChanged()
                async let shared: Void = model.reloadSharedData()
                await reload()
                await shared
            }
    }

    private struct Key: Equatable {
        let id: ID
        let version: Int
    }

    private struct Trigger: Equatable {
        let key: Key
        let reconnects: Int
    }

    private var key: Key { Key(id: id, version: model.dataVersion) }

    private func reload() async {
        let key = key
        loadingKey = key
        defer { if loadingKey == key { loadingKey = nil } }
        if await run() { loadedKey = key }
    }

    /// True when the data for the current `id` loaded.
    private func run() async -> Bool {
        loads += 1
        let load = loads
        let id = id
        // Trying again after an error: the spinner, so the tap shows it was taken.
        if stateID == id, case .failed = state { state = .loading }
        // Nothing shown for this id yet: the stored answers at once, while it loads.
        if stateID != id || state.value == nil, let cached = await model.api.fromCache(self.load), load == loads {
            state = .loaded(cached)
            stateID = id
            refreshError = nil
        }
        do {
            let value = try await self.load()
            guard load == loads else { return false }
            state = .loaded(value)
            stateID = id
            refreshError = nil
            return true
        } catch where Task.isCancelled {
            // The screen moved on: no failure to show.
            return false
        } catch {
            guard load == loads else { return false }
            if stateID == id, state.value != nil {
                refreshError = error
            } else {
                state = .failed(error)
                stateID = id
                refreshError = nil
            }
            return false
        }
    }
}

extension LoadingView where ID == Int {
    init(load: @escaping () async throws -> Value, @ViewBuilder content: @escaping (Value) -> Content) {
        self.init(id: 0, load: load, content: content)
    }
}

extension View {
    /// A note above the content that the last refresh failed and what is shown may be old.
    func refreshFailure(_ error: Error?) -> some View {
        safeAreaBar(edge: .top, spacing: 0) {
            if let error {
                Label("Couldn't refresh: \(error.localizedDescription)", systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    // A rectangle, not the default capsule: the note can take two lines.
                    .glassEffect(in: .rect(cornerRadius: 16))
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .padding(.horizontal)
                    .padding(.bottom, 4)
            }
        }
        .animation(.default, value: error != nil)
    }
}

/// The spinner, the content or the error, for a state kept elsewhere.
///
/// The spinner and the error sit over an empty list, as every screen's content is a list: the
/// screen keeps a scroll view throughout, so the large title, a search field and pull to refresh
/// stay where the loaded list has them. Without one, a search field first shows in the bottom
/// bar, over the tabs, and moves under the title when the list arrives.
struct LoadableContent<Value, Content: View>: View {
    @Environment(Connectivity.self) private var connectivity
    let state: Loadable<Value>
    let retry: () async -> Void
    @ViewBuilder let content: (Value) -> Content

    var body: some View {
        switch state {
        case .loading:
            List {}
                .overlay {
                    // The request waits up to 90 s for a connection (Transport.api); if it gives
                    // up, LoadingView loads again once one is back.
                    if connectivity.isOffline {
                        ContentUnavailableView("Waiting for a Connection", systemImage: "wifi.slash", description: Text("It loads when you're back online."))
                    } else {
                        ProgressView().controlSize(.large)
                    }
                }
        case .loaded(let value):
            content(value)
        case .failed(let error):
            List {}
                .overlay { ErrorView(error: error, retry: retry) }
        }
    }
}

struct ErrorView: View {
    let error: Error
    let retry: () async -> Void

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(error.localizedDescription)
        } actions: {
            Button("Try Again") { Task { await retry() } }
                .buttonStyle(.glass)
        }
    }

    private var title: String {
        if case APIError.network = error { return String(localized: "You're Offline") }
        if let api = error as? APIError, api.code == .storeUnavailable { return String(localized: "History Unavailable") }
        return String(localized: "Couldn't Load")
    }

    private var symbol: String {
        if case APIError.network = error { return "wifi.slash" }
        return "exclamationmark.triangle"
    }
}

extension Result where Failure == Error {
    /// A result for loads that may fail on their own while the rest of a screen loads. Cancellation
    /// is thrown, not kept: a load cancelled because the screen moved on is no failure to show.
    /// (Not `init(catching:)`: the standard library's keeps cancellation as a failure.)
    static func section(_ body: () async throws -> Success) async throws -> Self {
        do { return .success(try await body()) } catch where Task.isCancelled { throw CancellationError() } catch { return .failure(error) }
    }
}
