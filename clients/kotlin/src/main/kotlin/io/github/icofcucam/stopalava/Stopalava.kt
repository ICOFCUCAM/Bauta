package io.github.icofcucam.stopalava

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * The Stopalava client.
 * ```
 * val db = Stopalava("https://api.example.com", anonKey)
 * db.auth.signInWithPassword(email = "ada@example.com", password = "...")
 * val todos = db.from("todos").select().eq("done", false).execute().decodeList<Todo>()
 * ```
 * Thread-safe. All network calls are suspend functions.
 */
public class Stopalava(
    url: String,
    key: String,
    sessionStorage: SessionStorage = MemorySessionStorage(),
    storageKey: String = "stopalava.session",
    autoRefreshToken: Boolean = true,
    headers: Map<String, String> = emptyMap(),
    httpClient: OkHttpClient = OkHttpClient.Builder().readTimeout(60, TimeUnit.SECONDS).build(),
) {
    init {
        require(url.isNotEmpty()) { "Stopalava URL is required" }
        require(key.isNotEmpty()) { "Stopalava API key is required" }
    }

    private val http = Http(url, key, headers, httpClient)
    public val auth: AuthClient = AuthClient(http, sessionStorage, storageKey, autoRefreshToken)
    public val storage: StorageClient = StorageClient(http)
    public val functions: FunctionsClient = FunctionsClient(http)
    public val realtime: RealtimeClient = RealtimeClient(http, auth)

    init {
        http.tokenSource = auth::accessToken
    }

    /** A table or view to query: select(), insert(), upsert(), update() or delete(). */
    public fun from(table: String): Table = Table(http, table)

    /** Call a SQL function with named arguments and return its result. */
    public suspend fun rpc(fn: String, params: Map<String, Any?> = emptyMap()): JsonElement? =
        http.requestJson("POST", "/rest/v1/rpc/$fn", toJson(params) as JsonObject)

    /** Shorthand for realtime.channel(). */
    public fun channel(topic: String, private: Boolean = false, broadcastSelf: Boolean = false, broadcastAck: Boolean = false): RealtimeChannel =
        realtime.channel(topic, private, broadcastSelf, broadcastAck)

    /** Release connections and background work. */
    public fun close() {
        realtime.close()
    }
}
