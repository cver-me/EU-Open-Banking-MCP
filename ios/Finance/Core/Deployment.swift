/// Where the app finds its Worker and sign-in: replace both with your own (README.md, "iOS app"). The Worker's own
/// values are in worker/deployment.ts. The bundle identifier (`com.example.finance`, with the team in
/// Xcode's Signing settings) is also written in the Siri evaluations (`SiriEvaluationTests.swift`),
/// which must name the app's own, and in the Keychain service (`Keychain.swift`) and the loggers'
/// subsystem, which only label what the app keeps and logs.
nonisolated enum Deployment {
    /// Where the Worker is served.
    static let workerHost = "finance.your-subdomain.workers.dev"
    /// The Cloudflare Access team domain whose application (`personalfinance-access`) is the
    /// OAuth server in front of the Worker.
    static let accessTeamDomain = "your-team.cloudflareaccess.com"
}
