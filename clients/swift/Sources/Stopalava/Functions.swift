import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Calls Edge Functions at `/functions/v1/<name>`, with the signed-in user's token.
public struct FunctionsClient: Sendable {
    let http: Http

    private func prepare(_ body: JSONValue?, _ raw: Data?, _ method: String) throws -> (Data?, String?) {
        if method == "GET" { return (nil, nil) }
        if let raw { return (raw, "application/octet-stream") }
        if let body { return (try JSONEncoder().encode(body), "application/json") }
        return (nil, nil)
    }

    /// The response body. Use `invokeJSON` to parse JSON.
    public func invoke(_ name: String, body: JSONValue? = nil, data: Data? = nil, method: String = "POST",
                       headers: [String: String] = [:], path: String = "") async throws -> Data {
        let (b, type) = try prepare(body, data, method)
        return try await http.send(method, "/functions/v1/\(Http.encode(name))\(path)", body: b, contentType: type, headers: headers).0
    }

    public func invokeJSON(_ name: String, body: JSONValue? = nil, method: String = "POST", headers: [String: String] = [:],
                           path: String = "") async throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: try await invoke(name, body: body, method: method, headers: headers, path: path))
    }

    /// The response body as it streams in (e.g. Server-Sent Events or AI output).
    public func stream(_ name: String, body: JSONValue? = nil, method: String = "POST", headers: [String: String] = [:],
                       path: String = "") -> AsyncThrowingStream<Data, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (b, type) = try prepare(body, nil, method)
                    var req = URLRequest(url: http.url("/functions/v1/\(Http.encode(name))\(path)"))
                    req.httpMethod = method
                    req.setValue(http.apiKey, forHTTPHeaderField: "apikey")
                    for (k, v) in http.headers.merging(headers, uniquingKeysWith: { $1 }) { req.setValue(v, forHTTPHeaderField: k) }
                    if let token = try await http.tokenSource?() { req.setValue("Bearer \(token)", forHTTPHeaderField: "authorization") }
                    if let b { req.httpBody = b; req.setValue(type, forHTTPHeaderField: "content-type") }
                    let streamer = Streamer(continuation)
                    let session = URLSession(configuration: .default, delegate: streamer, delegateQueue: nil)
                    session.dataTask(with: req).resume()
                    session.finishTasksAndInvalidate()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// Forwards response bytes as they arrive (works on Linux, where URLSession.bytes isn't available).
private final class Streamer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let continuation: AsyncThrowingStream<Data, Error>.Continuation
    private var errorBody: Data?
    private var status = 0

    init(_ c: AsyncThrowingStream<Data, Error>.Continuation) { continuation = c }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status >= 400 { errorBody = Data() }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if errorBody != nil { errorBody?.append(data) } else { continuation.yield(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error {
            continuation.finish(throwing: StopalavaError(error.localizedDescription, code: "network_error"))
        } else if let body = errorBody, let res = task.response as? HTTPURLResponse {
            continuation.finish(throwing: Http.error(from: body, res))
        } else {
            continuation.finish()
        }
    }
}
