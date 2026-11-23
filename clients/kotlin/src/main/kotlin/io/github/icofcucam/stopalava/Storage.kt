package io.github.icofcucam.stopalava

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder

private fun enc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")
private fun encPath(p: String) = p.split('/').joinToString("/") { enc(it) }

/** On-the-fly image transformation (JPEG, PNG, GIF, WebP, AVIF sources). */
public data class TransformOptions(
    /** 1–2500 */
    val width: Int? = null,
    /** 1–2500 */
    val height: Int? = null,
    /** cover (default), contain or fill */
    val resize: String? = null,
    /** 20–100 */
    val quality: Int? = null,
    /** origin (default), webp, avif, jpeg or png */
    val format: String? = null,
) {
    internal fun query(): List<Pair<String, String>> = listOfNotNull(
        width?.let { "width" to "$it" },
        height?.let { "height" to "$it" },
        resize?.let { "resize" to it },
        quality?.let { "quality" to "$it" },
        format?.let { "format" to it },
    )
}

/** Buckets and files. Access is checked by RLS policies on storage.objects. */
public class StorageClient internal constructor(private val http: Http) {
    public fun from(bucket: String): BucketClient = BucketClient(http, bucket)

    public suspend fun listBuckets(): JsonArray = http.requestJson("GET", "/storage/v1/bucket")!!.jsonArray

    public suspend fun createBucket(id: String, public: Boolean = false, fileSizeLimit: Long? = null, allowedMimeTypes: List<String>? = null) {
        http.request("POST", "/storage/v1/bucket",
            obj("id" to id, "public" to public, "file_size_limit" to fileSizeLimit, "allowed_mime_types" to allowedMimeTypes))
    }

    public suspend fun updateBucket(id: String, public: Boolean = false, fileSizeLimit: Long? = null, allowedMimeTypes: List<String>? = null) {
        http.request("PUT", "/storage/v1/bucket/${enc(id)}",
            obj("public" to public, "file_size_limit" to fileSizeLimit, "allowed_mime_types" to allowedMimeTypes))
    }

    /** Delete an empty bucket. */
    public suspend fun deleteBucket(id: String) {
        http.request("DELETE", "/storage/v1/bucket/${enc(id)}")
    }
}

public class BucketClient internal constructor(private val http: Http, public val bucket: String) {
    private fun url(path: String, kind: String = "") = "/storage/v1/object/$kind${enc(bucket)}/${encPath(path)}"
    private fun render(path: String, access: String) = "/storage/v1/render/image/$access/${enc(bucket)}/${encPath(path)}"

    private fun headers(upsert: Boolean, cacheControl: String?) = buildMap {
        if (upsert) put("x-upsert", "true")
        if (cacheControl != null) put("cache-control", cacheControl)
    }

    /** Upload bytes with a content type (default application/octet-stream). */
    public suspend fun upload(path: String, bytes: ByteArray, contentType: String = "application/octet-stream", upsert: Boolean = false, cacheControl: String? = null): JsonObject =
        http.send("POST", url(path), bytes.toRequestBody(contentType.toMediaType()), headers = headers(upsert, cacheControl))
            .use { json.parseToJsonElement(it.body.string()).jsonObject }

    /** The file's bytes. With [transform], a resized or converted image. */
    public suspend fun download(path: String, transform: TransformOptions? = null): ByteArray =
        if (transform != null) http.request("GET", render(path, "authenticated"), query = transform.query()).second
        else http.request("GET", url(path)).second

    public suspend fun info(path: String): JsonObject = http.requestJson("GET", url(path, "info/"))!!.jsonObject

    public suspend fun remove(paths: List<String>) {
        for (p in paths) http.request("DELETE", url(p))
    }

    public suspend fun list(prefix: String = "", limit: Int? = null, offset: Int? = null): JsonArray =
        http.requestJson("POST", "/storage/v1/object/list/${enc(bucket)}", obj("prefix" to prefix, "limit" to limit, "offset" to offset))!!.jsonArray

    public suspend fun move(fromPath: String, toPath: String, destinationBucket: String? = null): JsonObject =
        http.requestJson("POST", "/storage/v1/object/move",
            obj("bucketId" to bucket, "sourceKey" to fromPath, "destinationKey" to toPath, "destinationBucket" to destinationBucket))!!.jsonObject

    public suspend fun copy(fromPath: String, toPath: String, destinationBucket: String? = null): JsonObject =
        http.requestJson("POST", "/storage/v1/object/copy",
            obj("bucketId" to bucket, "sourceKey" to fromPath, "destinationKey" to toPath, "destinationBucket" to destinationBucket))!!.jsonObject

    /** A time-limited link. With [transform], the image size is locked by the signature. */
    public suspend fun createSignedUrl(path: String, expiresIn: Int, transform: TransformOptions? = null): String {
        val r = http.requestJson("POST", url(path, "sign/"),
            obj("expiresIn" to expiresIn, "transform" to transform?.query()?.toMap()))!!.jsonObject
        return "${http.baseUrl}${r["signedURL"]!!.jsonPrimitive.content}"
    }

    public data class SignedUpload(val signedUrl: String, val token: String, val path: String)

    /** A URL (valid 2 hours) that lets whoever holds it upload this one object. */
    public suspend fun createSignedUploadUrl(path: String, upsert: Boolean = false): SignedUpload {
        val r = http.requestJson("POST", url(path, "upload/sign/"), headers = if (upsert) mapOf("x-upsert" to "true") else emptyMap())!!.jsonObject
        return SignedUpload("${http.baseUrl}${r["url"]!!.jsonPrimitive.content}", r["token"]!!.jsonPrimitive.content, r["path"]!!.jsonPrimitive.content)
    }

    public suspend fun uploadToSignedUrl(path: String, token: String, bytes: ByteArray, contentType: String = "application/octet-stream", cacheControl: String? = null): JsonObject =
        http.send("PUT", url(path, "upload/sign/"), bytes.toRequestBody(contentType.toMediaType()),
            query = listOf("token" to token), headers = headers(false, cacheControl), anonymous = true)
            .use { json.parseToJsonElement(it.body.string()).jsonObject }

    /** URL of a file in a public bucket (no request is made). */
    public fun getPublicUrl(path: String, transform: TransformOptions? = null): String =
        if (transform != null) http.url(render(path, "public"), transform.query()).toString()
        else "${http.baseUrl}${url(path, "public/")}"
}
