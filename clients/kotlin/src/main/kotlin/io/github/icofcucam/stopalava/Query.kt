package io.github.icofcucam.stopalava

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.decodeFromJsonElement

private val NEEDS_QUOTES = Regex("""[,()"\\\s]""")

private fun scalar(v: Any?): String = when (v) {
    null -> "null"
    else -> v.toString()
}

private fun listValue(v: Any?): String {
    val s = scalar(v)
    return if (NEEDS_QUOTES.containsMatchIn(s)) "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"" else s
}

private fun opValue(op: String, value: Any?): String = when {
    op == "in" -> "in.(${(value as Iterable<*>).joinToString(",") { listValue(it) }})"
    (op == "cs" || op == "cd") && value is Iterable<*> -> "$op.{${value.joinToString(",") { listValue(it) }}}"
    (op == "cs" || op == "cd") && value is Map<*, *> -> "$op.${toJson(value)}"
    else -> "$op.${scalar(value)}"
}

public class QueryResponse(
    /** Rows (a JsonArray), one row (a JsonObject) with single(), or JsonNull. */
    public val data: JsonElement,
    /** Total rows matching the filters, when select(count = true) was used. */
    public val count: Int?,
    public val status: Int,
) {
    /** Decode the rows into your @Serializable class. */
    public inline fun <reified T> decodeList(): List<T> = json.decodeFromJsonElement(data)

    /** Decode a single row (after single() / maybeSingle()). */
    public inline fun <reified T> decodeSingle(): T = json.decodeFromJsonElement(data)
}

/**
 * A query on a table or view, run with [execute]:
 * ```
 * val todos = db.from("todos").select("id,title").eq("done", false).order("id").execute().decodeList<Todo>()
 * ```
 */
public class QueryBuilder internal constructor(private val http: Http, private val table: String) {
    private val params = mutableListOf<Pair<String, String>>()
    private var method = "GET"
    private var body: JsonElement? = null
    private val prefer = mutableListOf<String>()
    private var returning = false
    private var single: String? = null

    private fun set(key: String, value: String) {
        params.removeAll { it.first == key }
        params += key to value
    }

    /** Columns to return. After insert/update/upsert/delete, returns the affected rows. */
    public fun select(columns: String = "*", count: Boolean = false): QueryBuilder = apply {
        if (method == "GET") set("select", columns) else {
            returning = true
            if (columns != "*") set("select", columns)
        }
        if (count) prefer += "count=exact"
    }

    internal fun write(m: String, b: JsonElement?) = apply {
        method = m
        body = b
    }

    internal fun upsertOptions(onConflict: String?, ignoreDuplicates: Boolean) = apply {
        if (onConflict != null) set("on_conflict", onConflict)
        prefer += "resolution=${if (ignoreDuplicates) "ignore" else "merge"}-duplicates"
    }

    // ------------------------------------------------------------------ filters

    public fun filter(column: String, op: String, value: Any?): QueryBuilder = apply { params += column to opValue(op, value) }
    public fun eq(column: String, value: Any?): QueryBuilder = filter(column, "eq", value)
    public fun neq(column: String, value: Any?): QueryBuilder = filter(column, "neq", value)
    public fun gt(column: String, value: Any): QueryBuilder = filter(column, "gt", value)
    public fun gte(column: String, value: Any): QueryBuilder = filter(column, "gte", value)
    public fun lt(column: String, value: Any): QueryBuilder = filter(column, "lt", value)
    public fun lte(column: String, value: Any): QueryBuilder = filter(column, "lte", value)

    /** SQL LIKE; % (or *) is the wildcard. */
    public fun like(column: String, pattern: String): QueryBuilder = filter(column, "like", pattern.replace('%', '*'))
    public fun ilike(column: String, pattern: String): QueryBuilder = filter(column, "ilike", pattern.replace('%', '*'))
    public fun isNull(column: String): QueryBuilder = filter(column, "is", null)
    public fun isValue(column: String, value: Boolean?): QueryBuilder = filter(column, "is", value)
    public fun isIn(column: String, values: Iterable<Any?>): QueryBuilder = filter(column, "in", values)
    public fun contains(column: String, value: Any): QueryBuilder = filter(column, "cs", value)
    public fun containedBy(column: String, value: Any): QueryBuilder = filter(column, "cd", value)
    public fun textSearch(column: String, query: String, websearch: Boolean = false): QueryBuilder =
        filter(column, if (websearch) "wfts" else "fts", query)

    public fun not(column: String, op: String, value: Any?): QueryBuilder = apply { params += column to "not.${opValue(op, value)}" }

    /** Raw OR expression, e.g. `or("status.eq.active,priority.gt.3")`. */
    public fun or(expression: String): QueryBuilder = apply { params += "or" to "($expression)" }

    // ------------------------------------------------------------------ modifiers

    public fun order(column: String, ascending: Boolean = true, nullsFirst: Boolean? = null): QueryBuilder = apply {
        var part = "$column.${if (ascending) "asc" else "desc"}"
        if (nullsFirst != null) part += if (nullsFirst) ".nullsfirst" else ".nullslast"
        val existing = params.firstOrNull { it.first == "order" }?.second
        set("order", if (existing == null) part else "$existing,$part")
    }

    public fun limit(n: Int): QueryBuilder = apply { set("limit", "$n") }

    /** Inclusive row range: range(0, 9) is the first ten rows. */
    public fun range(from: Int, to: Int): QueryBuilder = apply {
        set("offset", "$from")
        set("limit", "${to - from + 1}")
    }

    /** Return exactly one row (a JsonObject); throws if zero or several match. */
    public fun single(): QueryBuilder = apply { single = "single" }

    /** Return one row, or JsonNull if none match. */
    public fun maybeSingle(): QueryBuilder = apply { single = "maybe" }

    // ------------------------------------------------------------------ execution

    public suspend fun execute(): QueryResponse {
        val p = prefer.toMutableList()
        if (method != "GET") p += "return=${if (returning) "representation" else "minimal"}"
        val (res, bytes) = http.request(method, "/rest/v1/$table", body, params,
            if (p.isEmpty()) emptyMap() else mapOf("prefer" to p.joinToString(",")))
        val total = (res.header("content-range") ?: "").substringAfterLast('/', "")
        val count = if (total.isNotEmpty() && total != "*") total.toIntOrNull() else null
        var data: JsonElement = if (bytes.isEmpty()) JsonNull else json.parseToJsonElement(bytes.decodeToString())
        if (single != null && data is JsonArray) {
            val rows = data
            if (rows.size > 1 || (rows.isEmpty() && single == "single")) {
                throw StopalavaException("Expected one row, got ${rows.size}", 406, "not_single")
            }
            data = rows.firstOrNull() ?: JsonNull
        }
        return QueryResponse(data, count, res.code)
    }
}

/** A table or view. Each operation starts a new query, so a Table can be kept and reused. */
public class Table internal constructor(private val http: Http, public val name: String) {
    private fun new() = QueryBuilder(http, name)

    public fun select(columns: String = "*", count: Boolean = false): QueryBuilder = new().select(columns, count)

    /** Insert one row or a list of rows (maps or JsonElements). See also [insertAs] for @Serializable classes. */
    public fun insert(values: Any): QueryBuilder = new().write("POST", toJson(values))

    public fun upsert(values: Any, onConflict: String? = null, ignoreDuplicates: Boolean = false): QueryBuilder =
        new().write("POST", toJson(values)).upsertOptions(onConflict, ignoreDuplicates)

    public fun update(values: Map<String, Any?>): QueryBuilder = new().write("PATCH", toJson(values))

    public fun delete(): QueryBuilder = new().write("DELETE", null)

    /** Insert @Serializable values. */
    public inline fun <reified T> insertAs(values: T): QueryBuilder = insert(json.encodeToJsonElement(kotlinx.serialization.serializer<T>(), values))
}

