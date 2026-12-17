import SwiftUI

/// The tab shown and what the Activity tab has pushed, so Spotlight, Siri and Shortcuts can
/// open a screen as well as the owner can.
@Observable
final class AppNavigation {
    var tab: AppTab = .home
    var activityPath = NavigationPath()
    /// Settings, over Home: here so a screen opened from outside the app can close it.
    var showsSettings = false
    /// Bumped when a screen is opened on Activity from outside the app, so Back from it lands
    /// on all of Activity rather than an old search.
    private(set) var activityOpened = 0

    /// One payee's transactions, on the Activity tab in place of what it showed.
    func showPayee(_ payeeKey: String, title: String) {
        showsSettings = false
        activityPath = NavigationPath([FeedRoute.payee(payeeKey, title: title)])
        activityOpened += 1
        tab = .activity
    }

    /// Back to Home with nothing pushed, as after signing out.
    func reset() {
        showsSettings = false
        tab = .home
        activityPath = NavigationPath()
    }
}
