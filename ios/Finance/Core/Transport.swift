import Foundation

/// Sends one HTTP request. The app talks to the network through URLSession; debug builds can
/// answer from made-up data instead (DemoTransport).
nonisolated protocol Transport: Sendable {
    /// Cancellation surfaces as CancellationError, other failures as APIError.
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The answer kept for `request`, without the network; nil when none is kept.
    func kept(_ request: URLRequest) async -> Data?
    /// Forgets every kept answer, as on sign-out. No default: a transport that keeps answers
    /// must say how they go, so financial answers never outlive a sign-out by omission.
    func forgetKept() async
}

extension Transport {
    func kept(_ request: URLRequest) async -> Data? { nil }
}

/// The network. Ephemeral unless configured otherwise: nothing kept on disk.
nonisolated struct URLSessionTransport: Transport {
    private let session: URLSession

    init(configuration: URLSessionConfiguration = .ephemeral) {
        session = URLSession(configuration: configuration)
    }

    /// For the Worker's API: waits for a connection rather than failing at once, and asks for JSON.
    ///
    /// Keeps the Worker's answers on disk (URLCache). The Worker marks its stored-data answers
    /// `private, no-cache` with an ETag, so URLSession asks again each time with If-None-Match
    /// and, on 304 Not Modified, hands back the kept answer: an unchanged one is never
    /// downloaded twice. Bearer tokens only: no cookies or stored credentials.
    static var api: URLSessionTransport {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = URLCache(
            memoryCapacity: 10_000_000, diskCapacity: 100_000_000,
            directory: URL.cachesDirectory.appending(path: "API", directoryHint: .isDirectory))
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 90
        configuration.httpAdditionalHeaders = ["Accept": "application/json"]
        return URLSessionTransport(configuration: configuration)
    }

    @concurrent
    func kept(_ request: URLRequest) async -> Data? {
        session.configuration.urlCache?.cachedResponse(for: request)?.data
    }

    /// Off the main actor: the cache on disk can be up to 100 MB.
    @concurrent
    func forgetKept() async {
        guard let cache = session.configuration.urlCache else { return }
        cache.removeAllCachedResponses()
        // removeAllCachedResponses has not always cleared the disk store at once; this does.
        cache.removeCachedResponses(since: .distantPast)
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw APIError.unexpected(status: 0) }
            return (data, http)
        } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw APIError.network(error)
        }
    }
}
