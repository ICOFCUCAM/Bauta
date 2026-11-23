import Foundation

private func scalar(_ v: JSONValue) -> String {
    switch v {
    case .null: return "null"
    case .bool(let b): return b ? "true" : "false"
    case .int(let i): return String(i)
    case .double(let d): return String(d)
    case .string(let s): return s
    default: return v.description
    }
}

private func listValue(_ v: JSONValue) -> String {
    let s = scalar(v)
    let needsQuotes = s.contains { ",()\"\\".contains($0) || $0.isWhitespace }
    return needsQuotes ? "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\"" : s
}

private func opValue(_ op: String, _ value: JSONValue) -> String {
    switch (op, value) {
    case ("in", .array(let a)): return "in.(\(a.map(listValue).joined(separator: ",")))"
    case ("cs", .array(let a)), ("cd", .array(let a)): return "\(op).{\(a.map(listValue).joined(separator: ","))}"
    case ("cs", .object), ("cd", .object): return "\(op).\(value.description)"
    default: return "\(op).\(scalar(value))"
    }
}

public struct QueryResponse: Sendable {
    /// Rows (an array), one row (an object) with single(), or .null.
    public let data: JSONValue
    /// Total rows matching the filters, when select(count: true) was used.
    public let count: Int?
    public let status: Int

    /// Decode the rows (or the single row) into your Decodable type.
    public func decode<T: Decodable>(_ type: T.Type = T.self, decoder: JSONDecoder = JSONDecoder()) throws -> T {
        try data.decode(T.self, decoder: decoder)
    }
}

/// A query on a table or view, run with `execute()`:
/// ```
/// let todos: [Todo] = try await db.from("todos").select("id,title").eq("done", false).order("id").execute().decode()
/// ```
public final class QueryBuilder: @unchecked Sendable {
    private let http: Http
    private let table: String
    private var params: [(String, String)] = []
    private var method = "GET"
    private var body: JSONValue?
    private var prefer: [String] = []
    private var returning = false
    private var singleMode: String?

    init(http: Http, table: String) {
        self.http = http
        self.table = table
    }

    private func set(_ key: String, _ value: String) {
        params.removeAll { $0.0 == key }
        params.append((key, value))
    }

    /// Columns to return. After insert/update/upsert/delete, returns the affected rows.
    @discardableResult
    public func select(_ columns: String = "*", count: Bool = false) -> QueryBuilder {
        if method == "GET" { set("select", columns) } else {
            returning = true
            if columns != "*" { set("select", columns) }
        }
        if count { prefer.append("count=exact") }
        return self
    }

    func write(_ m: String, _ b: JSONValue?) -> QueryBuilder {
        method = m
        body = b
        return self
    }

    func upsertOptions(onConflict: String?, ignoreDuplicates: Bool) -> QueryBuilder {
        if let onConflict { set("on_conflict", onConflict) }
        prefer.append("resolution=\(ignoreDuplicates ? "ignore" : "merge")-duplicates")
        return self
    }

    // MARK: Filters

    public func filter(_ column: String, _ op: String, _ value: JSONValue) -> QueryBuilder {
        params.append((column, opValue(op, value)))
        return self
    }
    public func eq(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "eq", value) }
    public func neq(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "neq", value) }
    public func gt(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "gt", value) }
    public func gte(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "gte", value) }
    public func lt(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "lt", value) }
    public func lte(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "lte", value) }
    /// SQL LIKE; % (or *) is the wildcard.
    public func like(_ column: String, _ pattern: String) -> QueryBuilder {
        filter(column, "like", .string(pattern.replacingOccurrences(of: "%", with: "*")))
    }
    public func ilike(_ column: String, _ pattern: String) -> QueryBuilder {
        filter(column, "ilike", .string(pattern.replacingOccurrences(of: "%", with: "*")))
    }
    public func `is`(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "is", value) }
    public func `in`(_ column: String, _ values: [JSONValue]) -> QueryBuilder { filter(column, "in", .array(values)) }
    public func contains(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "cs", value) }
    public func containedBy(_ column: String, _ value: JSONValue) -> QueryBuilder { filter(column, "cd", value) }
    public func textSearch(_ column: String, _ query: String, websearch: Bool = false) -> QueryBuilder {
        filter(column, websearch ? "wfts" : "fts", .string(query))
    }
    public func not(_ column: String, _ op: String, _ value: JSONValue) -> QueryBuilder {
        params.append((column, "not.\(opValue(op, value))"))
        return self
    }
    /// Raw OR expression, e.g. `.or("status.eq.active,priority.gt.3")`.
    public func or(_ expression: String) -> QueryBuilder {
        params.append(("or", "(\(expression))"))
        return self
    }

    // MARK: Modifiers

    public func order(_ column: String, ascending: Bool = true, nullsFirst: Bool? = nil) -> QueryBuilder {
        var part = "\(column).\(ascending ? "asc" : "desc")"
        if let nullsFirst { part += nullsFirst ? ".nullsfirst" : ".nullslast" }
        let existing = params.first { $0.0 == "order" }?.1
        set("order", existing.map { "\($0),\(part)" } ?? part)
        return self
    }

    public func limit(_ n: Int) -> QueryBuilder {
        set("limit", String(n))
        return self
    }

    /// Inclusive row range: range(0, 9) is the first ten rows.
    public func range(_ from: Int, _ to: Int) -> QueryBuilder {
        set("offset", String(from))
        set("limit", String(to - from + 1))
        return self
    }

    /// Return exactly one row (an object); throws if zero or several match.
    public func single() -> QueryBuilder {
        singleMode = "single"
        return self
    }

    /// Return one row, or .null if none match.
    public func maybeSingle() -> QueryBuilder {
        singleMode = "maybe"
        return self
    }

    // MARK: Execution

    public func execute() async throws -> QueryResponse {
        var p = prefer
        if method != "GET" { p.append("return=\(returning ? "representation" : "minimal")") }
        let bodyData = try body.map { try JSONEncoder().encode($0) }
        let (data, res) = try await http.send(method, "/rest/v1/\(table)", body: bodyData, query: params,
                                              headers: p.isEmpty ? [:] : ["prefer": p.joined(separator: ",")])
        let total = (res.value(forHTTPHeaderField: "content-range") ?? "").split(separator: "/").last.map(String.init) ?? ""
        let count = total == "*" ? nil : Int(total)
        var json: JSONValue = data.isEmpty ? .null : try JSONDecoder().decode(JSONValue.self, from: data)
        if let singleMode, case .array(let rows) = json {
            if rows.count > 1 || (rows.isEmpty && singleMode == "single") {
                throw StopalavaError("Expected one row, got \(rows.count)", status: 406, code: "not_single")
            }
            json = rows.first ?? .null
        }
        return QueryResponse(data: json, count: count, status: res.statusCode)
    }
}

/// A table or view. Each operation starts a new query, so a Table can be kept and reused.
public struct Table: Sendable {
    let http: Http
    public let name: String

    private func new() -> QueryBuilder { QueryBuilder(http: http, table: name) }

    public func select(_ columns: String = "*", count: Bool = false) -> QueryBuilder { new().select(columns, count: count) }
    /// Insert one row (an object) or several (an array).
    public func insert(_ values: JSONValue) -> QueryBuilder { new().write("POST", values) }
    /// Insert Encodable values.
    public func insert<T: Encodable>(encoding values: T) throws -> QueryBuilder { new().write("POST", try JSONValue(encoding: values)) }
    public func upsert(_ values: JSONValue, onConflict: String? = nil, ignoreDuplicates: Bool = false) -> QueryBuilder {
        new().write("POST", values).upsertOptions(onConflict: onConflict, ignoreDuplicates: ignoreDuplicates)
    }
    public func update(_ values: JSONValue) -> QueryBuilder { new().write("PATCH", values) }
    public func delete() -> QueryBuilder { new().write("DELETE", nil) }
}
