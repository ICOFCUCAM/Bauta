package io.github.icofcucam.stopalava

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.min
import kotlin.math.pow

public enum class RealtimeStatus { CONNECTING, OPEN, CLOSED }

public enum class ChannelStatus { SUBSCRIBED, CHANNEL_ERROR, CLOSED }

private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

/**
 * One WebSocket for database change feeds and Broadcast/Presence channels.
 *
 * It connects on first use, reconnects with exponential backoff (using a fresh access
 * token), and re-subscribes everything. Callbacks run on OkHttp's WebSocket thread.
 */
public class RealtimeClient internal constructor(private val http: Http, private val auth: AuthClient) {
    private class Sub(val id: String, val table: String, val event: String, val filter: Map<String, String>?, val callback: (JsonObject) -> Unit) {
        fun message() = obj("type" to "subscribe", "id" to id, "table" to table, "events" to listOf(event), "filter" to filter)
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val subs = ConcurrentHashMap<String, Sub>()
    private val channels = ConcurrentHashMap<String, RealtimeChannel>()
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()
    private val seq = AtomicInteger()
    @Volatile private var ws: WebSocket? = null
    @Volatile private var opened: CompletableDeferred<Unit>? = null
    @Volatile private var closedByUser = false
    private var connectJob: Job? = null
    private var attempt = 0

    @Volatile public var status: RealtimeStatus = RealtimeStatus.CLOSED
        private set

    internal fun nextId(): String = "k${seq.incrementAndGet()}"

    /**
     * Call [callback] for row changes the user may see (RLS applies). [filter] uses REST
     * syntax, e.g. `mapOf("room" to "eq.general")`. Returns a function that unsubscribes.
     */
    public suspend fun subscribe(table: String, event: String = "*", filter: Map<String, String>? = null, callback: (JsonObject) -> Unit): suspend () -> Unit {
        val sub = Sub(nextId(), table, event, filter, callback)
        subs[sub.id] = sub
        val reply = request(sub.message())
        if (reply.str("type") == "error") {
            subs.remove(sub.id)
            throw IllegalStateException("Realtime subscribe failed: ${reply.str("message")}")
        }
        return {
            subs.remove(sub.id)
            send(obj("type" to "unsubscribe", "id" to sub.id))
            maybeDisconnect()
        }
    }

    /** A Broadcast/Presence channel. Call [RealtimeChannel.subscribe] to join it. */
    public fun channel(topic: String, private: Boolean = false, broadcastSelf: Boolean = false, broadcastAck: Boolean = false, presenceKey: String? = null): RealtimeChannel =
        channels.getOrPut(topic) {
            RealtimeChannel(this, topic, obj(
                "private" to private,
                "broadcast" to mapOf("self" to broadcastSelf, "ack" to broadcastAck),
                "presence" to (if (presenceKey != null) mapOf("key" to presenceKey) else emptyMap<String, Any>()),
            ))
        }

    public fun disconnect() {
        closedByUser = true
        connectJob?.cancel()
        ws?.close(1000, null)
        ws = null
        status = RealtimeStatus.CLOSED
    }

    /** Stop for good (cancels background work). */
    public fun close() {
        disconnect()
        scope.cancel()
    }

    // ------------------------------------------------------------------ internals

    internal fun send(msg: JsonObject) {
        if (status == RealtimeStatus.OPEN) ws?.send(json.encodeToString(JsonElement.serializer(), msg))
    }

    /** Send a message and wait for the reply carrying the same id. */
    internal suspend fun request(msg: JsonObject, timeoutMs: Long = 10_000): JsonObject {
        ensureConnected()
        val id = msg.str("id") ?: nextId()
        val done = CompletableDeferred<JsonObject>()
        pending[id] = done
        send(JsonObject(msg + ("id" to JsonPrimitive(id))))
        return withTimeoutOrNull(timeoutMs) { done.await() } ?: run {
            pending.remove(id)
            obj("type" to "error", "id" to id, "message" to "timeout")
        }
    }

    private suspend fun ensureConnected() {
        closedByUser = false
        if (status == RealtimeStatus.OPEN) return
        val wait = synchronized(this) {
            opened ?: CompletableDeferred<Unit>().also {
                opened = it
                connectJob = scope.launch { connect() }
            }
        }
        withTimeoutOrNull(10_000) { wait.await() } ?: throw IllegalStateException("Could not connect to Stopalava Realtime")
    }

    private suspend fun connect() {
        status = RealtimeStatus.CONNECTING
        val q = mutableListOf("apikey" to http.apiKey)
        auth.accessToken()?.let { q += "access_token" to it }
        val url = http.url("/realtime/v1/websocket", q).toString().replaceFirst("http", "ws")
        ws = http.client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                attempt = 0
                status = RealtimeStatus.OPEN
                opened?.complete(Unit)
                opened = null
                for (sub in subs.values) send(sub.message())
                for (ch in channels.values) scope.launch { ch.rejoin() }
            }

            override fun onMessage(webSocket: WebSocket, text: String) = dispatch(text)

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onDown(webSocket)

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onDown(webSocket)
        })
    }

    private fun onDown(socket: WebSocket) {
        if (ws !== socket && ws != null) return
        ws = null
        status = RealtimeStatus.CLOSED
        for (ch in channels.values) ch.markDisconnected()
        if (closedByUser || (subs.isEmpty() && channels.isEmpty())) {
            opened?.completeExceptionally(IllegalStateException("Realtime disconnected"))
            opened = null
            return
        }
        val delayMs = min(30_000.0, 500 * 2.0.pow(attempt++)).toLong()
        connectJob = scope.launch {
            delay(delayMs)
            connect()
        }
    }

    private fun dispatch(text: String) {
        val msg = try { json.parseToJsonElement(text).jsonObject } catch (_: Exception) { return }
        val id = msg.str("id")
        if (id != null) pending.remove(id)?.complete(msg)
        try {
            if (msg.str("type") == "change") {
                subs[id]?.callback?.invoke(JsonObject(msg - "type" - "id"))
            } else {
                msg.str("topic")?.let { channels[it] }?.handle(msg)
            }
        } catch (_: Exception) {
            // a failing callback must not kill the connection
        }
    }

    internal fun removeChannel(topic: String) {
        channels.remove(topic)
        maybeDisconnect()
    }

    private fun maybeDisconnect() {
        if (subs.isEmpty() && channels.isEmpty()) disconnect()
    }
}

/** Broadcast messages and shared presence state between clients. */
public class RealtimeChannel internal constructor(private val rt: RealtimeClient, public val topic: String, private val config: JsonObject) {
    private val broadcastHandlers = mutableListOf<Pair<String, (JsonObject) -> Unit>>()
    private val presenceHandlers = mutableListOf<Pair<String, (JsonObject) -> Unit>>()
    private val state = ConcurrentHashMap<String, List<JsonObject>>()
    @Volatile private var tracked: Map<String, Any?>? = null
    @Volatile private var statusCallback: ((ChannelStatus, String?) -> Unit)? = null
    @Volatile private var joined = false
    @Volatile private var wanted = false

    /** [event] "*" receives every event. The callback gets {event, payload}. */
    public fun onBroadcast(event: String, callback: (JsonObject) -> Unit): RealtimeChannel = apply { broadcastHandlers += event to callback }

    /** [event]: sync, join or leave. */
    public fun onPresence(event: String, callback: (JsonObject) -> Unit): RealtimeChannel = apply { presenceHandlers += event to callback }

    /** Join the channel. Returns SUBSCRIBED, or CHANNEL_ERROR (e.g. denied by RLS on a private channel). */
    public suspend fun subscribe(callback: ((ChannelStatus, String?) -> Unit)? = null): ChannelStatus {
        statusCallback = callback
        wanted = true
        return rejoin()
    }

    internal suspend fun rejoin(): ChannelStatus {
        if (!wanted) return ChannelStatus.CLOSED
        val reply = rt.request(obj("type" to "join", "topic" to topic, "config" to config))
        if (reply.str("type") != "joined") {
            statusCallback?.invoke(ChannelStatus.CHANNEL_ERROR, reply.str("message"))
            return ChannelStatus.CHANNEL_ERROR
        }
        joined = true
        tracked?.let { track(it) }
        statusCallback?.invoke(ChannelStatus.SUBSCRIBED, null)
        return ChannelStatus.SUBSCRIBED
    }

    internal fun markDisconnected() {
        if (joined) statusCallback?.invoke(ChannelStatus.CLOSED, null)
        joined = false
        state.clear()
    }

    /** Broadcast to everyone on the channel (acknowledged when created with broadcastAck). */
    public suspend fun send(event: String, payload: Any? = null): Boolean {
        if (!joined) return false
        val msg = obj("type" to "broadcast", "topic" to topic, "event" to event, "payload" to (payload ?: emptyMap<String, Any>()))
        val ack = (config["broadcast"] as? JsonObject)?.str("ack") == "true"
        if (ack) return rt.request(msg).str("type") == "ack"
        rt.send(msg)
        return true
    }

    /** Share this client's presence state with the channel. */
    public suspend fun track(presence: Map<String, Any?>): Boolean {
        tracked = presence
        if (!joined) return true
        return rt.request(obj("type" to "presence", "topic" to topic, "event" to "track", "payload" to presence)).str("type") == "ack"
    }

    public suspend fun untrack(): Boolean {
        tracked = null
        if (!joined) return true
        return rt.request(obj("type" to "presence", "topic" to topic, "event" to "untrack")).str("type") == "ack"
    }

    public fun presenceState(): Map<String, List<JsonObject>> = HashMap(state)

    public suspend fun unsubscribe() {
        wanted = false
        if (joined) rt.request(obj("type" to "leave", "topic" to topic))
        joined = false
        statusCallback?.invoke(ChannelStatus.CLOSED, null)
        rt.removeChannel(topic)
    }

    internal fun handle(msg: JsonObject) {
        when (msg.str("type")) {
            "broadcast" -> {
                val event = msg.str("event")
                for ((e, cb) in broadcastHandlers) {
                    if (e == "*" || e == event) cb(obj("event" to event, "payload" to msg["payload"]))
                }
            }
            "presence_state" -> {
                state.clear()
                state.putAll(metas(msg["state"]))
                emitPresence("sync", JsonObject(emptyMap()))
            }
            "presence_diff" -> {
                for ((key, left) in metas(msg["leaves"])) {
                    val refs = left.map { it.str("presence_ref") }.toSet()
                    val kept = (state[key] ?: emptyList()).filter { it.str("presence_ref") !in refs }
                    if (kept.isEmpty()) state.remove(key) else state[key] = kept
                    emitPresence("leave", obj("key" to key, "leftPresences" to JsonArray(left)))
                }
                for ((key, joins) in metas(msg["joins"])) {
                    val refs = joins.map { it.str("presence_ref") }.toSet()
                    state[key] = (state[key] ?: emptyList()).filter { it.str("presence_ref") !in refs } + joins
                    emitPresence("join", obj("key" to key, "newPresences" to JsonArray(joins)))
                }
                emitPresence("sync", JsonObject(emptyMap()))
            }
        }
    }

    private fun metas(raw: JsonElement?): Map<String, List<JsonObject>> =
        (raw as? JsonObject)?.mapValues { (_, v) -> v.jsonArray.map { it.jsonObject } } ?: emptyMap()

    private fun emitPresence(event: String, payload: JsonObject) {
        for ((e, cb) in presenceHandlers) if (e == event) cb(payload)
    }
}

