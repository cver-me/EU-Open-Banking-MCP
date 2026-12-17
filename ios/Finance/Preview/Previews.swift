import SwiftUI

#if DEBUG
extension View {
    /// The app's environment over made-up data (demo mode), for previews.
    func demoEnvironment() -> some View {
        let model = AppModel(auth: .demo(), transport: DemoTransport())
        return environment(model)
            .environment(model.connectivity)
            .environment(AppNavigation())
    }
}

#Preview("App") {
    MainTabView().demoEnvironment()
}

#Preview("Overview") {
    OverviewView().demoEnvironment()
}

#Preview("Spending") {
    SpendingView().demoEnvironment()
}

#Preview("Recurring") {
    RecurringView().demoEnvironment()
}

#Preview("Settings") {
    SettingsView().demoEnvironment()
}

#Preview("Notes") {
    NavigationStack { NotesView() }.demoEnvironment()
}

#Preview("Note Editor") {
    Text("Transaction")
        .sheet(isPresented: .constant(true)) {
            NoteEditor(id: "d1", note: "Food for Saturday's dinner party")
        }
        .demoEnvironment()
}

#Preview("Locked") {
    LockScreen(lock: AppLock(isAvailable: false))
}
#endif
