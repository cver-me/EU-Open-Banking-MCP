import Foundation

/// Where the app's data and login live, for the deployment in `Deployment`. The Worker serves the
/// JSON API under /api/v1; Cloudflare Access is the OAuth server in front of it.
nonisolated enum Config {
    static let workerURL = URL(string: "https://\(Deployment.workerHost)")!
    static let apiURL = workerURL.appending(path: "api/v1")
    /// The OAuth resource (RFC 8707) tokens are issued for, as the API's protected-resource
    /// metadata names it; Access refuses an authorization request without one.
    static let resource = apiURL.absoluteString

    static let issuer = URL(string: "https://\(Deployment.accessTeamDomain)")!
    static let authorizationEndpoint = issuer.appending(path: "cdn-cgi/access/oauth/authorization")
    static let tokenEndpoint = issuer.appending(path: "cdn-cgi/access/oauth/token")
    static let registrationEndpoint = issuer.appending(path: "cdn-cgi/access/oauth/registration")
    static let revocationEndpoint = issuer.appending(path: "cdn-cgi/access/oauth/revoke")

    /// Must stay in the Access application's allowed redirect URIs.
    static let callbackScheme = "personalfinance"
    static let redirectURI = "personalfinance://oauth/callback"
    static let clientName = "Finance for iPhone"
}
