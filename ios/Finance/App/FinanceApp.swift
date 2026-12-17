import AppIntents
import SwiftUI

@main
struct FinanceApp: App {
    @UIApplicationDelegateAdaptor private var appDelegate: AppDelegate
    @State private var model: AppModel
    @State private var navigation: AppNavigation

    init() {
        let model: AppModel
        #if DEBUG
        if Demo.isEnabled {
            model = AppModel(auth: .demo(), transport: DemoTransport())
        } else {
            model = AppModel(auth: AuthSession())
        }
        #else
        model = AppModel(auth: AuthSession())
        #endif
        _model = State(initialValue: model)
        // Siri, Shortcuts and Spotlight read and open what the app's screens do.
        let navigation = AppNavigation()
        _navigation = State(initialValue: navigation)
        AppDependencyManager.shared.add(dependency: model)
        AppDependencyManager.shared.add(dependency: navigation)
        // The payee tiles in Shortcuts and Spotlight, asked afresh each launch as Apple's sample
        // does: the system then asks for the payees, which load on demand.
        FinanceShortcuts.updateAppShortcutParameters()
        // Before the scene connects, so a stored session opens locked.
        let isSignedIn = model.auth.state == .signedIn
        AppLock.shared.sessionChanged(from: isSignedIn, to: isSignedIn)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(model.connectivity)
                .environment(navigation)
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNavigation.self) private var navigation

    var body: some View {
        Group {
            switch model.auth.state {
            case .signedOut:
                SignInView()
            case .signedIn:
                MainTabView()
            }
        }
        .onChange(of: model.auth.state) { old, new in
            AppLock.shared.sessionChanged(from: old == .signedIn, to: new == .signedIn)
        }
        // Signed out, also at launch: nothing of the old session stays on the phone.
        .task(id: model.auth.state) {
            if model.auth.state == .signedOut {
                navigation.reset()
                await model.forgetSession()
            }
        }
        .task { await model.connectivity.watch() }
    }
}

/// On coming back, on reconnecting and every few minutes while open and online, so a scheduled
/// sync or an agent's change shows without a pull to refresh. Its own view, so the tab view
/// doesn't redraw on every scene phase.
private struct ChecksForChanges: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(Connectivity.self) private var connectivity
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        let checking = scenePhase == .active && !connectivity.isOffline
        content.task(id: checking) {
            guard checking else { return }
            repeat {
                await model.checkForChanges()
            } while (try? await Task.sleep(for: .seconds(300))) != nil
        }
    }
}

enum AppTab: Hashable {
    case home, activity, spending, recurring
}

struct MainTabView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNavigation.self) private var navigation

    var body: some View {
        @Bindable var navigation = navigation
        TabView(selection: $navigation.tab) {
            Tab("Home", systemImage: "house.fill", value: .home) {
                OverviewView { navigation.tab = .spending }
            }
            Tab("Activity", systemImage: "list.bullet.rectangle.portrait.fill", value: .activity) {
                TransactionsView()
            }
            Tab("Spending", systemImage: "chart.pie.fill", value: .spending) {
                SpendingView()
            }
            Tab("Recurring", systemImage: "arrow.trianglehead.2.clockwise", value: .recurring) {
                RecurringView()
            }
        }
        .tabViewBottomAccessory(isEnabled: model.isSyncing) {
            SyncProgress()
        }
        .task(id: model.dataVersion) {
            await model.reloadSharedData()
        }
        .modifier(ChecksForChanges())
        // The Worker confirmed a change the owner made: a category, a name, two payees as one.
        .sensoryFeedback(.success, trigger: model.confirmedChanges)
        .syncResultAlert()
        .sensoryFeedback(trigger: model.sync) { _, phase in
            switch phase {
            case .finished: .success
            case .failed: .error
            case .idle, .running: nil
            }
        }
    }
}

extension View {
    /// How the last Sync now ended. On the tab view and on Settings too: Sync now starts in the
    /// Settings sheet, and an alert can't show from the tab view while the sheet covers it.
    func syncResultAlert() -> some View { modifier(SyncResultAlert()) }
}

private struct SyncResultAlert: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.alert(model.sync.resultTitle ?? "", isPresented: Binding(get: { model.sync.resultTitle != nil }, set: { if !$0 { model.dismissSyncResult() } })) {
            Button("OK") {}
        } message: {
            Text(model.sync.resultMessage)
        }
    }
}

/// A running Sync now, above the tab bar on every tab.
private struct SyncProgress: View {
    @Environment(AppModel.self) private var model
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            VStack(alignment: .leading, spacing: 0) {
                Text(model.sync == .running(full: true) ? "Reading all shared history…" : "Syncing with your banks…")
                    .font(.subheadline.weight(.medium))
                if placement != .inline {
                    Text("It carries on if you leave the app.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .lineLimit(1)
        .padding(.horizontal)
    }
}

extension AppModel.SyncPhase {
    /// How a Sync now ended, shown on whichever tab is open; nil while none has just ended.
    var resultTitle: String? {
        switch self {
        case .finished(let full): full ? String(localized: "Full Re-read Finished") : String(localized: "Sync Finished")
        case .failed: String(localized: "Sync Didn't Finish")
        case .idle, .running: nil
        }
    }

    var resultMessage: String {
        switch self {
        case .finished: String(localized: "Your banks were read and every screen shows the new data.")
        case .failed(let message): message
        case .idle, .running: ""
        }
    }
}
