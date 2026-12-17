import SwiftUI
import UIKit

/// Gives each scene the delegate that locks and covers it.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication, configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

/// The lock screen and the privacy cover, each in a window of its own above the app's, so
/// they cover sheets and full-screen covers too. UIKit's scene callbacks drive both: they
/// come before iOS captures the app switcher's card, which a SwiftUI redraw would miss.
final class SceneDelegate: NSObject, UIWindowSceneDelegate {
    private let lock = AppLock.shared
    private var lockWindow: UIWindow?
    /// The app's window, made key again when the lock screen goes.
    private weak var appWindow: UIWindow?
    private var cover: UIWindow?
    private var observing: Task<Void, Never>?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert
        window.rootViewController = UIHostingController(rootView: LockScreen(lock: lock))
        lockWindow = window
        showLockScreen(lock.showsLockScreen)
        observing = Task { [weak self] in
            for await shows in Observations({ AppLock.shared.showsLockScreen }) {
                guard let self else { return }
                self.showLockScreen(shows)
            }
        }
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        observing?.cancel()
        observing = nil
    }

    func sceneWillResignActive(_ scene: UIScene) {
        lock.activeChanged(false)
        // Locked, the lock screen already covers the app, the Face ID sheet's included.
        if lock.state == .unlocked { showCover(over: scene) }
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        lock.lock()
        showLockScreen(lock.showsLockScreen)
        showCover(over: scene)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        lock.activeChanged(true)
        cover?.isHidden = true
        cover = nil
    }

    private func showLockScreen(_ shows: Bool) {
        guard let window = lockWindow, let scene = window.windowScene else { return }
        if shows {
            if window.isHidden {
                appWindow = scene.keyWindow
                scene.windows.forEach { $0.endEditing(true) }
            }
            window.layer.removeAllAnimations()
            window.alpha = 1
            window.makeKeyAndVisible()
        } else if !window.isHidden {
            appWindow?.makeKey()
            UIView.animate(withDuration: 0.25) {
                window.alpha = 0
            } completion: { finished in
                if finished { window.isHidden = true }
            }
        }
    }

    private func showCover(over scene: UIScene) {
        guard cover == nil, let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        window.rootViewController = CoverViewController()
        window.isHidden = false
        window.layoutIfNeeded()
        cover = window
    }
}

/// Plain UIKit, so it is drawn before the card is captured.
private final class CoverViewController: UIViewController {
    override func loadView() {
        view = UIView()
        view.backgroundColor = .systemBackground
        let lock = UIImageView(image: UIImage(systemName: "lock.fill"))
        lock.preferredSymbolConfiguration = UIImage.SymbolConfiguration(textStyle: .largeTitle)
        lock.tintColor = .tertiaryLabel
        lock.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(lock)
        NSLayoutConstraint.activate([
            lock.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            lock.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
    }
}
