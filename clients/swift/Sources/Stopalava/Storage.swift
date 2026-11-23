import Foundation

private func enc(_ s: String) -> String { Http.encode(s) }
private func encPath(_ p: String) -> String { p.split(separator: "/", omittingEmptySubsequences: false).map { enc(String($0)) }.joined(separator: "/") }

/// On-the-fly image transformation (JPEG, PNG, GIF, WebP, AVIF sources).
public struct TransformOptions: Sendable {
    /// 1–2500
    public var width: Int?
    /// 1–2500
    public var height: Int?
    /// cover (default), contain or fill
    public var resize: String?
    /// 20–100
    public var quality: Int?
    /// origin (default), webp, avif, jpeg or png
    public var format: String?

    public init(width: Int? = nil, height: Int? = nil, resize: String? = nil, quality: Int? = nil, format: String? = nil) {
        self.width = width
        self.height = height
        self.resize = resize
        self.quality = quality
        self.format = format
    }

    var query: [(String, String)] {
        var q: [(String, String)] = []
        if let width { q.append(("width", String(width))) }
        if let height { q.append(("height", String(height))) }
        if let resize { q.append(("resize", resize)) }
        if let quality { q.append(("quality", String(quality))) }
        if let format { q.append(("format", format)) }
        return q
    }

    var json: JSONValue { .object(Dictionary(uniqueKeysWithValues: query.map { ($0.0, JSONValue.string($0.1)) })) }
}

/// Buckets and files. Access is checked by RLS policies on storage.objects.
public struct StorageClient: Sendable {
    let http: Http

    public func from(_ bucket: String) -> BucketClient { BucketClient(http: http, bucket: bucket) }

    public func listBuckets() async throws -> [JSONValue] { try await http.json("GET", "/storage/v1/bucket").arrayValue ?? [] }

    public func createBucket(_ id: String, isPublic: Bool = false, fileSizeLimit: Int? = nil, allowedMimeTypes: [String]? = nil) async throws {
        _ = try await http.json("POST", "/storage/v1/bucket", body: object([
            ("id", .string(id)), ("public", .bool(isPublic)), ("file_size_limit", fileSizeLimit.map { .int($0) }),
            ("allowed_mime_types", allowedMimeTypes.map { .array($0.map { .string($0) }) }),
        ]))
    }

    public func updateBucket(_ id: String, isPublic: Bool = false, fileSizeLimit: Int? = nil, allowedMimeTypes: [String]? = nil) async throws {
        _ = try await http.json("PUT", "/storage/v1/bucket/\(enc(id))", body: object([
            ("public", .bool(isPublic)), ("file_size_limit", fileSizeLimit.map { .int($0) }),
            ("allowed_mime_types", allowedMimeTypes.map { .array($0.map { .string($0) }) }),
        ]))
    }

    /// Delete an empty bucket.
    public func deleteBucket(_ id: String) async throws { _ = try await http.json("DELETE", "/storage/v1/bucket/\(enc(id))") }
}

public struct BucketClient: Sendable {
    let http: Http
    public let bucket: String

    private func url(_ path: String, _ kind: String = "") -> String { "/storage/v1/object/\(kind)\(enc(bucket))/\(encPath(path))" }
    private func render(_ path: String, _ access: String) -> String { "/storage/v1/render/image/\(access)/\(enc(bucket))/\(encPath(path))" }

    private func headers(upsert: Bool, cacheControl: String?) -> [String: String] {
        var h: [String: String] = [:]
        if upsert { h["x-upsert"] = "true" }
        if let cacheControl { h["cache-control"] = cacheControl }
        return h
    }

    /// Upload data with a content type (default application/octet-stream).
    @discardableResult
    public func upload(_ path: String, data: Data, contentType: String = "application/octet-stream", upsert: Bool = false,
                       cacheControl: String? = nil) async throws -> JSONValue {
        let (bytes, _) = try await http.send("POST", url(path), body: data, contentType: contentType, headers: headers(upsert: upsert, cacheControl: cacheControl))
        return try JSONDecoder().decode(JSONValue.self, from: bytes)
    }

    /// The file's bytes. With `transform`, a resized or converted image.
    public func download(_ path: String, transform: TransformOptions? = nil) async throws -> Data {
        if let transform { return try await http.send("GET", render(path, "authenticated"), query: transform.query).0 }
        return try await http.send("GET", url(path)).0
    }

    public func info(_ path: String) async throws -> JSONValue { try await http.json("GET", url(path, "info/")) }

    public func remove(_ paths: [String]) async throws {
        for p in paths { _ = try await http.json("DELETE", url(p)) }
    }

    public func list(prefix: String = "", limit: Int? = nil, offset: Int? = nil) async throws -> [JSONValue] {
        try await http.json("POST", "/storage/v1/object/list/\(enc(bucket))", body: object([
            ("prefix", .string(prefix)), ("limit", limit.map { .int($0) }), ("offset", offset.map { .int($0) }),
        ])).arrayValue ?? []
    }

    @discardableResult
    public func move(_ fromPath: String, to toPath: String, destinationBucket: String? = nil) async throws -> JSONValue {
        try await http.json("POST", "/storage/v1/object/move", body: object([
            ("bucketId", .string(bucket)), ("sourceKey", .string(fromPath)), ("destinationKey", .string(toPath)), ("destinationBucket", str(destinationBucket)),
        ]))
    }

    @discardableResult
    public func copy(_ fromPath: String, to toPath: String, destinationBucket: String? = nil) async throws -> JSONValue {
        try await http.json("POST", "/storage/v1/object/copy", body: object([
            ("bucketId", .string(bucket)), ("sourceKey", .string(fromPath)), ("destinationKey", .string(toPath)), ("destinationBucket", str(destinationBucket)),
        ]))
    }

    /// A time-limited link. With `transform`, the image size is locked by the signature.
    public func createSignedURL(_ path: String, expiresIn: Int, transform: TransformOptions? = nil) async throws -> URL {
        let r = try await http.json("POST", url(path, "sign/"), body: object([("expiresIn", .int(expiresIn)), ("transform", transform?.json)]))
        return URL(string: http.baseURL + (r["signedURL"]?.stringValue ?? ""))!
    }

    /// A URL (valid 2 hours) that lets whoever holds it upload this one object.
    public func createSignedUploadURL(_ path: String, upsert: Bool = false) async throws -> (signedURL: URL, token: String, path: String) {
        let r = try await http.json("POST", url(path, "upload/sign/"), headers: upsert ? ["x-upsert": "true"] : [:])
        return (URL(string: http.baseURL + (r["url"]?.stringValue ?? ""))!, r["token"]?.stringValue ?? "", r["path"]?.stringValue ?? "")
    }

    @discardableResult
    public func uploadToSignedURL(_ path: String, token: String, data: Data, contentType: String = "application/octet-stream",
                                  cacheControl: String? = nil) async throws -> JSONValue {
        let (bytes, _) = try await http.send("PUT", url(path, "upload/sign/"), body: data, contentType: contentType, query: [("token", token)],
                                             headers: headers(upsert: false, cacheControl: cacheControl), anonymous: true)
        return try JSONDecoder().decode(JSONValue.self, from: bytes)
    }

    /// URL of a file in a public bucket (no request is made).
    public func getPublicURL(_ path: String, transform: TransformOptions? = nil) -> URL {
        if let transform { return http.url(render(path, "public"), query: transform.query) }
        return URL(string: http.baseURL + url(path, "public/"))!
    }
}
