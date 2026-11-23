package io.github.icofcucam.stopalava

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.JsonElement
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody

/** Calls Edge Functions at `/functions/v1/<name>`, with the signed-in user's token. */
public class FunctionsClient internal constructor(private val http: Http) {
    private fun body(body: Any?, method: String): RequestBody? = when {
        body == null || method == "GET" -> null
        body is ByteArray -> body.toRequestBody("application/octet-stream".toMediaType())
        body is String -> body.toRequestBody("text/plain; charset=utf-8".toMediaType())
        else -> json.encodeToString(JsonElement.serializer(), toJson(body)).toRequestBody("application/json".toMediaType())
    }

    /** The response body as a String (parse JSON with [invokeJson]). */
    public suspend fun invoke(name: String, body: Any? = null, method: String = "POST", headers: Map<String, String> = emptyMap(), path: String = ""): String =
        http.send(method, "/functions/v1/$name$path", body(body, method), headers = headers).use { it.body.string() }

    /** The response parsed as JSON. */
    public suspend fun invokeJson(name: String, body: Any? = null, method: String = "POST", headers: Map<String, String> = emptyMap(), path: String = ""): JsonElement =
        json.parseToJsonElement(invoke(name, body, method, headers, path))

    /** The response body as it streams in (e.g. Server-Sent Events or AI output). */
    public fun stream(name: String, body: Any? = null, method: String = "POST", headers: Map<String, String> = emptyMap(), path: String = ""): Flow<ByteArray> = flow {
        http.send(method, "/functions/v1/$name$path", body(body, method), headers = headers).use { res ->
            val source = res.body.source()
            val buf = ByteArray(8192)
            while (true) {
                val n = source.inputStream().read(buf)
                if (n < 0) break
                emit(buf.copyOf(n))
            }
        }
    }
}
