import AuthenticationServices
import CryptoKit
import Foundation
import Observation
import os
import SwiftUI


/// Signs in through Cloudflare Access's OAuth server (authorization code with PKCE, as a public
/// client registered on first use) and keeps the tokens in the Keychain. Access asks for the
/// owner's passkey; the grant lasts 60 days and access tokens 15 minutes, refreshed as needed.
@Observable
final class AuthSession {
    enum State { case signedOut, signedIn }

    private(set) var state: State
    /// Shown on the sign-in screen: why a session ended, or what sign-out couldn't finish.
    private(set) var notice: String?

    @ObservationIgnored private var tokens: Tokens?
    /// False while the tokens couldn't be read from the Keychain yet: iOS can launch the app
    /// ahead of time while the device is locked. They are read when first needed.
    @ObservationIgnored private var tokensRead: Bool
    @ObservationIgnored private var refreshTask: Task<Tokens, Error>?
    /// Bumped on every sign-in and sign-out, so a refresh that finishes after one is dropped.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private let transport: Transport
    /// Off only in demo mode, whose made-up token must never replace or delete the real one.
    @ObservationIgnored private let keepsTokens: Bool

    private static let tokensAccount = "oauth.tokens"
    private static let clientAccount = "oauth.client"

    convenience init(transport: Transport = URLSessionTransport()) {
        do {
            let tokens = try Keychain.read(Tokens.self, account: Self.tokensAccount)
            self.init(transport: transport, tokens: tokens, tokensRead: true, keepsTokens: true)
        } catch {
            // Locked: assume still signed in, and read the tokens once the device is unlocked.
            self.init(transport: transport, tokens: nil, tokensRead: false, keepsTokens: true)
        }
    }

    private init(transport: Transport, tokens: Tokens?, tokensRead: Bool, keepsTokens: Bool) {
        self.transport = transport
        self.tokens = tokens
        self.tokensRead = tokensRead
        self.keepsTokens = keepsTokens
        state = tokens == nil && tokensRead ? .signedOut : .signedIn
    }

    #if DEBUG
    /// Demo mode: signed in with a token that never expires, kept in memory only.
    static func demo() -> AuthSession {
        AuthSession(transport: DemoTransport(), tokens: Tokens(accessToken: "demo", expiresAt: .distantFuture), tokensRead: true, keepsTokens: false)
    }
    #endif

    // MARK: Sign in and out

    func signIn(with webAuthentication: WebAuthenticationSession) async throws {
        let client = try await registeredClient()
        let verifier = Self.randomToken(bytes: 32)
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URLEncoded()
        let expectedState = Self.randomToken(bytes: 16)

        var components = URLComponents(url: Config.authorizationEndpoint, resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: client.clientId),
            URLQueryItem(name: "redirect_uri", value: Config.redirectURI),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: expectedState),
            URLQueryItem(name: "resource", value: Config.resource),
        ]

        let callback: URL
        do {
            callback = try await webAuthentication.authenticate(
                using: components.url!,
                callbackURLScheme: Config.callbackScheme,
                preferredBrowserSession: .shared
            )
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            throw AuthError.cancelled
        }

        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func item(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard item("state") == expectedState else { throw AuthError.stateMismatch }
        if let error = item("error") {
            if error == "invalid_client" || error == "unauthorized_client" { Keychain.delete(account: Self.clientAccount) }
            throw AuthError.server(error, item("error_description"))
        }
        guard let code = item("code") else { throw AuthError.server("missing_code", nil) }

        do {
            let received = try await tokenRequest([
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": Config.redirectURI,
                "client_id": client.clientId,
                "code_verifier": verifier,
                "resource": Config.resource,
            ], keepingRefreshToken: nil)
            generation += 1
            try store(received)
            notice = nil
            state = .signedIn
        } catch AuthError.server(let code, let description) where code == "invalid_client" {
            Keychain.delete(account: Self.clientAccount)
            throw AuthError.server(code, description)
        }
    }

    /// Tries to revoke the refresh token, then forgets the tokens either way. When the revoke
    /// fails, the sign-in screen says so: the grant then lasts until it expires.
    func signOut() async {
        // A refresh in flight may rotate the refresh token: revoke the one it ends with. Taken
        // from the refresh itself, as it may not be stored yet when this resumes.
        let refreshed: Tokens? = if let refreshTask { try? await refreshTask.value } else { nil }
        let revoked = await revokeRefreshToken(refreshed?.refreshToken)
        clear()
        if !revoked {
            notice = notice ?? String(localized: "Signed out on this iPhone, but Access couldn't be told, so the sign-in stays valid there until it expires.")
        }
    }

    /// True when there was nothing to revoke or Access accepted the revoke.
    private func revokeRefreshToken(_ latest: String?) async -> Bool {
        guard keepsTokens, let refreshToken = latest ?? (try? storedTokens())?.refreshToken else { return true }
        guard let client = try? Keychain.read(OAuthClient.self, account: Self.clientAccount) else { return false }
        var request = URLRequest(url: Config.revocationEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Self.formBody(["token": refreshToken, "token_type_hint": "refresh_token", "client_id": client.clientId])
        guard let (_, response) = try? await transport.send(request) else { return false }
        return (200..<300).contains(response.statusCode)
    }

    /// The API refused a fresh token too: the grant is gone (revoked, or the policy changed).
    func sessionEnded() {
        clear()
        notice = "Your sign-in has ended. Sign in again with your passkey."
    }

    // MARK: Tokens

    /// A token valid for at least another minute, refreshed when needed. Concurrent callers
    /// share one refresh, so a rotated refresh token is never used twice. `rejected` is a token
    /// the API refused: refreshed only while it is still the current one, so requests refused
    /// together refresh once, not once each.
    func accessToken(replacing rejected: String? = nil) async throws -> String {
        guard let current = try storedTokens() else { throw AuthError.signedOut }
        if current.accessToken != rejected, current.expiresAt.timeIntervalSinceNow > 60 { return current.accessToken }
        return try await refreshedTokens().accessToken
    }

    /// The tokens, read from the Keychain first if launch couldn't. Throws while it still
    /// can't be read; signs out when it can and there are none.
    private func storedTokens() throws -> Tokens? {
        if !tokensRead {
            tokens = try Keychain.read(Tokens.self, account: Self.tokensAccount)
            tokensRead = true
            if tokens == nil { clear() }
        }
        return tokens
    }

    private func refreshedTokens() async throws -> Tokens {
        if let refreshTask { return try await refreshTask.value }
        let started = generation
        let task = Task { () throws -> Tokens in
            // A locked Keychain throws here and fails this refresh only; a missing client or
            // refresh token means the grant is gone.
            guard let refreshToken = tokens?.refreshToken,
                  let client = try Keychain.read(OAuthClient.self, account: Self.clientAccount) else {
                throw AuthError.signedOut
            }
            do {
                return try await tokenRequest([
                    "grant_type": "refresh_token",
                    "refresh_token": refreshToken,
                    "client_id": client.clientId,
                    "resource": Config.resource,
                ], keepingRefreshToken: refreshToken)
            } catch AuthError.server(let code, _) where code == "invalid_grant" || code == "invalid_client" {
                throw AuthError.signedOut
            }
        }
        refreshTask = task
        // Signing out and in again during the refresh may have started a newer one: keep it.
        defer { if refreshTask == task { refreshTask = nil } }
        do {
            let refreshed = try await task.value
            // Signed out (or in again) while refreshing: these tokens belong to the old session.
            guard generation == started else { throw CancellationError() }
            do {
                try store(refreshed)
            } catch {
                // Kept in memory for this run; the next launch signs in again if the old
                // refresh token was rotated away.
                Self.logger.error("Couldn't save refreshed tokens: \(error.localizedDescription, privacy: .public)")
            }
            return refreshed
        } catch AuthError.signedOut where generation == started {
            sessionEnded()
            throw AuthError.signedOut
        }
    }

    private func tokenRequest(_ form: [String: String], keepingRefreshToken previous: String?) async throws -> Tokens {
        var request = URLRequest(url: Config.tokenEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Self.formBody(form)
        let (data, response) = try await transport.send(request)
        guard (200..<300).contains(response.statusCode) else {
            let error = try? JSONDecoder().decode(OAuthErrorBody.self, from: data)
            throw AuthError.server(error?.error ?? "http_\(response.statusCode)", error?.errorDescription)
        }
        let body = try JSONDecoder().decode(TokenBody.self, from: data)
        return Tokens(
            accessToken: body.accessToken,
            refreshToken: body.refreshToken ?? previous,
            expiresAt: Date().addingTimeInterval(body.expiresIn ?? 900)
        )
    }

    private func registeredClient() async throws -> OAuthClient {
        if let client = try Keychain.read(OAuthClient.self, account: Self.clientAccount) { return client }
        var request = URLRequest(url: Config.registrationEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "client_name": Config.clientName,
            "redirect_uris": [Config.redirectURI],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        ])
        let (data, response) = try await transport.send(request)
        guard (200..<300).contains(response.statusCode) else {
            let error = try? JSONDecoder().decode(OAuthErrorBody.self, from: data)
            throw AuthError.server(error?.error ?? "registration_failed", error?.errorDescription)
        }
        let registered = try JSONDecoder().decode(RegistrationBody.self, from: data)
        let client = OAuthClient(clientId: registered.clientId)
        try Keychain.write(client, account: Self.clientAccount)
        return client
    }

    private func store(_ new: Tokens) throws {
        tokens = new
        if keepsTokens { try Keychain.write(new, account: Self.tokensAccount) }
    }

    private func clear() {
        generation += 1
        refreshTask?.cancel()
        refreshTask = nil
        tokens = nil
        tokensRead = true
        if keepsTokens, !Keychain.delete(account: Self.tokensAccount) {
            notice = String(localized: "The sign-in couldn't be removed from the Keychain; the app may be signed in again at next launch.")
        }
        state = .signedOut
    }

    private static let logger = Logger(subsystem: "com.example.finance", category: "auth")

    // MARK: Helpers

    private static func randomToken(bytes count: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        _ = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        return Data(bytes).base64URLEncoded()
    }

    private static func formBody(_ fields: [String: String]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return fields
            .map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&")
            .data(using: .utf8)!
    }
}

enum AuthError: LocalizedError {
    case cancelled
    case stateMismatch
    case signedOut
    case server(String, String?)

    var errorDescription: String? {
        switch self {
        case .cancelled: "Sign-in was cancelled."
        case .stateMismatch: "The sign-in response didn't match this request. Try again."
        case .signedOut: "You're signed out."
        case .server(let code, let description): description ?? "Sign-in failed (\(code))."
        }
    }
}

nonisolated private struct OAuthClient: Codable, Sendable {
    let clientId: String
}

nonisolated private struct Tokens: Codable, Sendable {
    var accessToken: String
    var refreshToken: String? = nil
    var expiresAt: Date
}

nonisolated private struct TokenBody: Decodable {
    let accessToken: String
    let refreshToken: String?
    let expiresIn: Double?

    enum CodingKeys: String, CodingKey {
        case accessToken = "access_token"
        case refreshToken = "refresh_token"
        case expiresIn = "expires_in"
    }
}

nonisolated private struct RegistrationBody: Decodable {
    let clientId: String
    enum CodingKeys: String, CodingKey { case clientId = "client_id" }
}

nonisolated private struct OAuthErrorBody: Decodable {
    let error: String
    let errorDescription: String?
    enum CodingKeys: String, CodingKey {
        case error
        case errorDescription = "error_description"
    }
}

nonisolated extension Data {
    func base64URLEncoded() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
