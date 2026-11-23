import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// An error returned by the Stopalava API (or a network failure, with status 0).
public struct StopalavaError: Error, LocalizedError, Sendable {
    public let message: String
    /// HTTP status, or 0 for network failures.
    public let status: Int
    /// Machine-readable code, e.g. `invalid_credentials`.
    public let code: String
    /// Server request id: include it when reporting problems.
    public let requestId: String?

    public init(_ message: String, status: Int = 0, code: String = "http_error", requestId: String? = nil) {
        self.message = message
        self.status = status
        self.code = code
        self.requestId = requestId
    }

    public var errorDescription: String? { message }
}

/// Shared HTTP plumbing: API key, user token, errors.
final class Http: @unchecked Sendable {
    let baseURL: String
    let apiKey: String
    let headers: [String: String]
    let session: URLSession
    /// Supplies the signed-in user's access token (set by the auth client).
    var tokenSource: (@Sendable () async throws -> String?)?

    init(baseURL: String, apiKey: String, headers: [String: String], session: URLSession) {
        var url = baseURL
        while url.hasSuffix("/") { url.removeLast() }
        self.baseURL = url
        self.apiKey = apiKey
        self.headers = headers
        self.session = session
    }

    func url(_ path: String, query: [(String, String)] = []) -> URL {
        var c = URLComponents(string: baseURL + path)!
        if !query.isEmpty {
            // Encode strictly ourselves: URLComponents leaves "+" and other reserved characters alone.
            c.percentEncodedQuery = query.map { "\(Self.encode($0.0))=\(Self.encode($0.1))" }.joined(separator: "&")
        }
        return c.url!
    }

    static func encode(_ s: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    /// Send a request. Throws `StopalavaError` for network failures and error responses.
    func send(
        _ method: String,
        _ path: String,
        body: Data? = nil,
        contentType: String? = nil,
        query: [(String, String)] = [],
        headers extra: [String: String] = [:],
        anonymous: Bool = false,
        token: String? = nil
    ) async throws -> (Data, HTTPURLResponse) {
        var req = URLRequest(url: url(path, query: query))
        req.httpMethod = method
        req.setValue(apiKey, forHTTPHeaderField: "apikey")
        for (k, v) in headers.merging(extra, uniquingKeysWith: { $1 }) { req.setValue(v, forHTTPHeaderField: k) }
        var bearer = token
        if bearer == nil && !anonymous { bearer = try await tokenSource?() }
        if let bearer { req.setValue("Bearer \(bearer)", forHTTPHeaderField: "authorization") }
        if let body {
            req.httpBody = body
            req.setValue(contentType ?? "application/json", forHTTPHeaderField: "content-type")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw StopalavaError(error.localizedDescription, code: "network_error")
        }
        guard let http = response as? HTTPURLResponse else { throw StopalavaError("Invalid response", code: "network_error") }
        if http.statusCode >= 400 { throw Self.error(from: data, http) }
        return (data, http)
    }

    func json(
        _ method: String,
        _ path: String,
        body: JSONValue? = nil,
        query: [(String, String)] = [],
        headers: [String: String] = [:],
        anonymous: Bool = false,
        token: String? = nil
    ) async throws -> JSONValue {
        let data = try body.map { try JSONEncoder().encode($0) }
        let (bytes, _) = try await send(method, path, body: data, query: query, headers: headers, anonymous: anonymous, token: token)
        return bytes.isEmpty ? .null : try JSONDecoder().decode(JSONValue.self, from: bytes)
    }

    static func error(from data: Data, _ res: HTTPURLResponse) -> StopalavaError {
        var code = "http_error"
        var message = HTTPURLResponse.localizedString(forStatusCode: res.statusCode)
        var requestId = res.value(forHTTPHeaderField: "x-request-id")
        if let body = try? JSONDecoder().decode(JSONValue.self, from: data) {
            code = body["error"]?.stringValue ?? code
            message = body["message"]?.stringValue ?? message
            requestId = body["request_id"]?.stringValue ?? requestId
        }
        return StopalavaError(message, status: res.statusCode, code: code, requestId: requestId)
    }
}

/// Build a JSON object, leaving out nil values.
func object(_ pairs: [(String, JSONValue?)]) -> JSONValue {
    var o: [String: JSONValue] = [:]
    for (k, v) in pairs { if let v { o[k] = v } }
    return .object(o)
}

func str(_ s: String?) -> JSONValue? { s.map { .string($0) } }
