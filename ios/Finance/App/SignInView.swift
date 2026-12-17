import AuthenticationServices
import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var isSigningIn = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image(systemName: "eurosign.bank.building.fill")
                .font(.system(size: 64))
                .foregroundStyle(.tint)
                .padding(.bottom, 24)
            Text("Finance")
                .font(.largeTitle.bold())
            Text("Your bank accounts, synced by your own Worker.")
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.top, 8)
            Spacer()

            if let message = error ?? model.auth.notice {
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, 16)
            }

            Button(action: signIn) {
                Group {
                    if isSigningIn {
                        ProgressView()
                    } else {
                        Label("Sign In with Passkey", systemImage: "person.badge.key.fill")
                    }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(isSigningIn)

            Text("Signs in through Cloudflare Access.")
                .font(.caption)
                .foregroundStyle(.tertiary)
                .padding(.top, 12)
        }
        .padding(.horizontal, 32)
        .padding(.bottom, 24)
    }

    /// Marks the sign-in as started before the next tap can land, so a double tap signs in once.
    private func signIn() {
        guard !isSigningIn else { return }
        isSigningIn = true
        Task { await completeSignIn() }
    }

    private func completeSignIn() async {
        defer { isSigningIn = false }
        do {
            try await model.auth.signIn(with: webAuthenticationSession)
            error = nil
        } catch AuthError.cancelled {
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

#if DEBUG
#Preview {
    SignInView()
        .demoEnvironment()
}
#endif
