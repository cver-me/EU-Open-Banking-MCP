import LocalAuthentication
import Observation
import SwiftUI

/// Face ID (or the passcode) in front of the app: asked at launch and after the app has been
/// in the background, when the owner keeps it on in Settings, and only with a session to
/// protect. One for the app: the scene delegate shows its lock screen and drives it.
@Observable
final class AppLock {
    static let settingKey = "requireDeviceAuthentication"

    /// Never locks in demo mode.
    static let shared: AppLock = {
        #if DEBUG
        if Demo.isEnabled { return AppLock(isAvailable: false) }
        #endif
        return AppLock()
    }()

    enum State: Equatable {
        /// Asks for Face ID as soon as the lock screen shows in the active app.
        case locked
        /// The system's Face ID sheet is up.
        case asking
        /// Waits for the button: the owner cancelled, or Face ID failed, and why.
        case refused(String?)
        case unlocked
    }

    private(set) var state: State
    private var isActive = false
    private var isSignedIn = false

    private let isAvailable: Bool
    /// Access to the app while it is unlocked: Face ID, or the passcode as its fallback. A lock
    /// replaces it, so an answer to an older request can't unlock.
    @ObservationIgnored private var right = LARight()
    /// Counts asks, so one that ends after a newer one started leaves that one's state alone.
    @ObservationIgnored private var asks = 0

    init(isAvailable: Bool = true) {
        self.isAvailable = isAvailable
        state = .unlocked
        if isEnabled { state = .locked }
    }

    private var isEnabled: Bool {
        isAvailable && UserDefaults.standard.object(forKey: Self.settingKey) as? Bool ?? true
    }

    var showsLockScreen: Bool {
        switch state {
        case .locked, .asking, .refused: true
        case .unlocked: false
        }
    }

    /// Whether to ask without a tap: once per lock, while the app is active.
    var asksNow: Bool { state == .locked && isActive }

    func activeChanged(_ isActive: Bool) {
        self.isActive = isActive
    }

    /// The app went to the background.
    func lock() {
        replaceRight()
        if isEnabled && isSignedIn { state = .locked }
    }

    /// Signed out there is nothing to lock; signing in took the owner's passkey, which is as
    /// good as unlocking. At launch (no change) a stored session stays locked.
    func sessionChanged(from wasSignedIn: Bool, to isSignedIn: Bool) {
        self.isSignedIn = isSignedIn
        if !isSignedIn || !wasSignedIn {
            replaceRight()
            state = .unlocked
        }
    }

    func unlock() async {
        switch state {
        case .locked, .refused: break
        case .asking, .unlocked: return
        }
        // Asking before the first wait, so a second tap or the automatic ask can't start another.
        let previous = state
        state = .asking
        asks += 1
        let ask = asks
        let right = right
        do {
            try await right.checkCanAuthorize()
        } catch {
            guard self.right === right else {
                // Only while no newer ask has started: that one's state stands.
                if asks == ask, state == .asking { state = previous }
                return
            }
            // No passcode on the device: unlock rather than lock the owner out.
            state = (error as? LAError)?.code == .passcodeNotSet ? .unlocked : .refused(error.localizedDescription)
            return
        }
        guard self.right === right else {
            if asks == ask, state == .asking { state = previous }
            return
        }
        do {
            try await right.authorize(localizedReason: String(localized: "Unlock your finances"))
            guard self.right === right else { return }
            state = .unlocked
        } catch let error as LAError where error.code == .userCancel || error.code == .appCancel || error.code == .systemCancel {
            if self.right === right { state = .refused(nil) }
        } catch {
            if self.right === right { state = .refused(error.localizedDescription) }
        }
    }

    /// Ends the current access and starts a new right, which the next unlock asks for.
    private func replaceRight() {
        let old = right
        right = LARight()
        Task { await old.deauthorize() }
    }

    /// The device's Face ID, Touch ID or Optic ID, if it has one.
    private static var biometryType: LABiometryType {
        LAEnvironment.currentUser.state.biometry?.biometryType ?? .none
    }

    static var biometryName: String {
        switch biometryType {
        case .faceID: "Face ID"
        case .touchID: "Touch ID"
        case .opticID: "Optic ID"
        default: String(localized: "Passcode")
        }
    }

    static var biometrySymbol: String {
        switch biometryType {
        case .faceID: "faceid"
        case .touchID: "touchid"
        case .opticID: "opticid"
        default: "lock.fill"
        }
    }
}

struct LockScreen: View {
    let lock: AppLock

    var body: some View {
        VStack(spacing: 20) {
            Image(systemName: "lock.fill")
                .font(.system(size: 44))
                .foregroundStyle(.secondary)
            Text("Finance is locked")
                .font(.title2.bold())
            if case .refused(let failure?) = lock.state {
                Text(failure)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button {
                Task { await lock.unlock() }
            } label: {
                Label("Unlock with \(AppLock.biometryName)", systemImage: AppLock.biometrySymbol)
                    .padding(.horizontal, 8)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(lock.state == .asking)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
        .onChange(of: lock.asksNow, initial: true) { _, asks in
            if asks { Task { await lock.unlock() } }
        }
    }
}
