import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The Stopalava client.
/// ```
/// let db = Stopalava(url: "https://api.example.com", key: anonKey)
/// try await db.auth.signInWithPassword(email: "ada@example.com", password: "...")
/// let todos: [Todo] = try await db.from("todos").select().eq("done", false).execute().decode()
/// ```
public final class Stopalava: Sendable {
    let http: Http
    public let auth: AuthClient
    public let storage: StorageClient
    public let functions: FunctionsClient
    public let realtime: RealtimeClient

    public init(
        url: String,
        key: String,
        sessionStorage: SessionStorage = MemorySessionStorage(),
        storageKey: String = "stopalava.session",
        autoRefreshToken: Bool = true,
        headers: [String: String] = [:],
        session: URLSession = .shared
    ) {
        precondition(!url.isEmpty, "Stopalava URL is required")
        precondition(!key.isEmpty, "Stopalava API key is required")
        http = Http(baseURL: url, apiKey: key, headers: headers, session: session)
        auth = AuthClient(http: http, storage: sessionStorage, storageKey: storageKey, autoRefreshToken: autoRefreshToken)
        storage = StorageClient(http: http)
        functions = FunctionsClient(http: http)
        realtime = RealtimeClient(http: http, auth: auth)
        let auth = self.auth
        http.tokenSource = { try await auth.accessToken() }
    }

    /// A table or view to query: select(), insert(), upsert(), update() or delete().
    public func from(_ table: String) -> Table { Table(http: http, name: table) }

    /// Call a SQL function with named arguments and return its result.
    public func rpc(_ fn: String, params: JSONValue = [:]) async throws -> JSONValue {
        try await http.json("POST", "/rest/v1/rpc/\(fn)", body: params)
    }

    /// Shorthand for realtime.channel().
    public func channel(_ topic: String, isPrivate: Bool = false, broadcastSelf: Bool = false, broadcastAck: Bool = false) async -> RealtimeChannel {
        await realtime.channel(topic, isPrivate: isPrivate, broadcastSelf: broadcastSelf, broadcastAck: broadcastAck)
    }
}
