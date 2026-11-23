package io.github.icofcucam.stopalava

import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** An error returned by the Stopalava API (or a network failure, with status 0). */
public class StopalavaException(
    message: String,
    /** HTTP status, or 0 for network failures. */
    public val status: Int = 0,
    /** Machine-readable code, e.g. `invalid_credentials`. */
    public val code: String = "http_error",
    /** Server request id: include it when reporting problems. */
    public val requestId: String? = null,
) : Exception(message)

@PublishedApi
internal val json: Json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }
private val JSON_TYPE = "application/json".toMediaType()

/** Shared HTTP plumbing: API key, user token, errors. */
internal class Http(baseUrl: String, val apiKey: String, private val extraHeaders: Map<String, String>, val client: OkHttpClient) {
    val baseUrl: String = baseUrl.trimEnd('/')

    /** Supplies the signed-in user's access token (set by the auth client). */
    var tokenSource: (suspend () -> String?)? = null

    fun url(path: String, query: List<Pair<String, String>> = emptyList()): HttpUrl {
        val b = "$baseUrl$path".toHttpUrl().newBuilder()
        for ((k, v) in query) b.addQueryParameter(k, v)
        return b.build()
    }

    /** Send a request. Throws [StopalavaException] for network failures and error responses. The caller closes the response. */
    suspend fun send(
        method: String,
        path: String,
        body: RequestBody? = null,
        query: List<Pair<String, String>> = emptyList(),
        headers: Map<String, String> = emptyMap(),
        anonymous: Boolean = false,
        token: String? = null,
    ): Response {
        val b = Request.Builder().url(url(path, query)).header("apikey", apiKey)
        for ((k, v) in extraHeaders + headers) b.header(k, v)
        val bearer = token ?: if (anonymous) null else tokenSource?.invoke()
        if (bearer != null) b.header("authorization", "Bearer $bearer")
        val needsBody = method in setOf("POST", "PUT", "PATCH")
        b.method(method, body ?: if (needsBody) ByteArray(0).toRequestBody(null) else null)
        val res = try {
            client.newCall(b.build()).await()
        } catch (e: IOException) {
            throw StopalavaException(e.message ?: "Network error", 0, "network_error")
        }
        if (res.code >= 400) throw res.use { errorFrom(it) }
        return res
    }

    suspend fun request(
        method: String,
        path: String,
        body: JsonElement? = null,
        query: List<Pair<String, String>> = emptyList(),
        headers: Map<String, String> = emptyMap(),
        anonymous: Boolean = false,
        token: String? = null,
    ): Pair<Response, ByteArray> {
        val res = send(method, path, body?.let { json.encodeToString(JsonElement.serializer(), it).toRequestBody(JSON_TYPE) }, query, headers, anonymous, token)
        return res.use { it to (it.body.bytes()) }
    }

    suspend fun requestJson(
        method: String,
        path: String,
        body: JsonElement? = null,
        query: List<Pair<String, String>> = emptyList(),
        headers: Map<String, String> = emptyMap(),
        anonymous: Boolean = false,
        token: String? = null,
    ): JsonElement? {
        val (_, bytes) = request(method, path, body, query, headers, anonymous, token)
        return if (bytes.isEmpty()) null else json.parseToJsonElement(bytes.decodeToString())
    }

    companion object {
        fun errorFrom(res: Response): StopalavaException {
            var code = "http_error"
            var message = res.message.ifEmpty { "HTTP ${res.code}" }
            var requestId = res.header("x-request-id")
            try {
                val body = json.parseToJsonElement(res.body.string()) as? JsonObject
                if (body != null) {
                    code = body["error"]?.jsonPrimitive?.contentOrNull ?: code
                    message = body["message"]?.jsonPrimitive?.contentOrNull ?: message
                    requestId = body["request_id"]?.jsonPrimitive?.contentOrNull ?: requestId
                }
            } catch (_: Exception) {
                // not JSON
            }
            return StopalavaException(message, res.code, code, requestId)
        }
    }
}

internal suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
    cont.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) = cont.resume(response)
        override fun onFailure(call: Call, e: IOException) = cont.resumeWithException(e)
    })
}
