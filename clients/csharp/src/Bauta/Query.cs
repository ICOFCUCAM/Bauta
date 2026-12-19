using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>How to count the rows that match, with Select(count: ...).</summary>
    public enum CountMethod
    {
        /// <summary>No count.</summary>
        None,
        /// <summary>An exact count (COUNT(*)).</summary>
        Exact,
        /// <summary>The planner's estimate: fast on large tables.</summary>
        Planned,
        /// <summary>Exact below a threshold, estimated above it.</summary>
        Estimated,
    }

    /// <summary>The result of a query.</summary>
    public sealed class QueryResponse
    {
        internal QueryResponse(JsonElement data, int? count, int status)
        {
            Data = data;
            Count = count;
            Status = status;
        }

        /// <summary>The rows (an array), one row (an object) after Single(), or Undefined/Null when nothing was returned.</summary>
        public JsonElement Data { get; }

        /// <summary>Rows matching the filters, when Select(count: ...) was used.</summary>
        public int? Count { get; }

        /// <summary>HTTP status.</summary>
        public int Status { get; }

        /// <summary>The rows as your class (PascalCase properties match snake_case columns).</summary>
        public List<T> Rows<T>() =>
            Data.ValueKind == JsonValueKind.Array ? Data.Deserialize<List<T>>(BautaJson.Options) ?? new List<T>()
            : Data.ValueKind == JsonValueKind.Object ? new List<T> { Data.Deserialize<T>(BautaJson.Options)! }
            : new List<T>();

        /// <summary>One row (after Single() or MaybeSingle()), or default when there is none.</summary>
        public T? Row<T>() =>
            Data.ValueKind == JsonValueKind.Object ? Data.Deserialize<T>(BautaJson.Options)
            : Data.ValueKind == JsonValueKind.Array && Data.GetArrayLength() > 0 ? Data[0].Deserialize<T>(BautaJson.Options)
            : default;
    }

    /// <summary>
    /// A query on a table or view, run with <see cref="ExecuteAsync"/> (or <see cref="GetAsync{T}"/>):
    /// <code>var todos = await db.From("todos").Select("id,title").Eq("done", false).Order("id").GetAsync&lt;Todo&gt;();</code>
    /// </summary>
    public sealed class QueryBuilder
    {
        private static readonly Regex NeedsQuotes = new Regex(@"[,()""\\\s]", RegexOptions.Compiled);

        private readonly Http _http;
        private readonly string _path;
        private readonly List<(string Key, string Value)> _params = new List<(string, string)>();
        private readonly List<string> _prefer = new List<string>();
        private readonly Dictionary<string, string> _headers = new Dictionary<string, string>();
        private string _method = "GET";
        private object? _body;
        private bool _returning;
        private string? _single;

        private readonly string? _schema;

        internal QueryBuilder(Http http, string path, string? schema)
        {
            _http = http;
            _path = path;
            _schema = schema;
        }

        private QueryBuilder Set(string key, string value)
        {
            _params.RemoveAll(p => p.Key == key);
            _params.Add((key, value));
            return this;
        }

        internal QueryBuilder Write(string method, object? body)
        {
            _method = method;
            _body = body;
            return this;
        }

        internal QueryBuilder UpsertOptions(string? onConflict, bool ignoreDuplicates)
        {
            if (onConflict != null) Set("on_conflict", onConflict);
            _prefer.Add("resolution=" + (ignoreDuplicates ? "ignore" : "merge") + "-duplicates");
            return this;
        }

        /// <summary>
        /// Columns to return, with embedded relations (<c>"id,title,owner:profiles(name)"</c>).
        /// After Insert, Update, Upsert or Delete it returns the affected rows.
        /// </summary>
        public QueryBuilder Select(string columns = "*", CountMethod count = CountMethod.None)
        {
            if (_method == "GET") Set("select", columns);
            else
            {
                _returning = true;
                if (columns != "*") Set("select", columns);
            }
            if (count != CountMethod.None) _prefer.Add("count=" + count.ToString().ToLowerInvariant());
            return this;
        }

        // ------------------------------------------------------------------ values

        internal static string Scalar(object? v)
        {
            switch (v)
            {
                case null:
                    return "null";
                case bool b:
                    return b ? "true" : "false";
                case string s:
                    return s;
                case DateTime d:
                    return d.ToString("o", CultureInfo.InvariantCulture);
                case DateTimeOffset d:
                    return d.ToString("o", CultureInfo.InvariantCulture);
                case Enum e:
                    return e.ToString();
                case JsonElement j:
                    return j.ValueKind == JsonValueKind.String ? j.GetString()! : j.GetRawText();
                case IFormattable f:
                    return f.ToString(null, CultureInfo.InvariantCulture);
                default:
                    return v.ToString() ?? "";
            }
        }

        private static string ListValue(object? v)
        {
            var s = Scalar(v);
            return NeedsQuotes.IsMatch(s) ? "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"" : s;
        }

        private static IEnumerable<object?> Items(object value) =>
            value is IEnumerable e && !(value is string) ? e.Cast<object?>() : new[] { value };

        private static string OpValue(string op, object? value)
        {
            if (op == "in") return "in.(" + string.Join(",", Items(value!).Select(ListValue)) + ")";
            if ((op == "cs" || op == "cd") && value is IEnumerable && !(value is string) && !(value is IDictionary))
                return op + ".{" + string.Join(",", Items(value).Select(ListValue)) + "}";
            if ((op == "cs" || op == "cd") && !(value is string) && value != null && !(value is IEnumerable && !(value is IDictionary)))
                return op + "." + BautaJson.Text(value);
            return op + "." + Scalar(value);
        }

        // ------------------------------------------------------------------ filters

        /// <summary>Any operator: <c>Filter("age", "gte", 18)</c>.</summary>
        public QueryBuilder Filter(string column, string op, object? value)
        {
            _params.Add((column, OpValue(op, value)));
            return this;
        }

        /// <summary>column = value</summary>
        public QueryBuilder Eq(string column, object? value) => Filter(column, "eq", value);
        /// <summary>column &lt;&gt; value</summary>
        public QueryBuilder Neq(string column, object? value) => Filter(column, "neq", value);
        /// <summary>column &gt; value</summary>
        public QueryBuilder Gt(string column, object value) => Filter(column, "gt", value);
        /// <summary>column &gt;= value</summary>
        public QueryBuilder Gte(string column, object value) => Filter(column, "gte", value);
        /// <summary>column &lt; value</summary>
        public QueryBuilder Lt(string column, object value) => Filter(column, "lt", value);
        /// <summary>column &lt;= value</summary>
        public QueryBuilder Lte(string column, object value) => Filter(column, "lte", value);
        /// <summary>SQL LIKE; % (or *) is the wildcard.</summary>
        public QueryBuilder Like(string column, string pattern) => Filter(column, "like", pattern.Replace('%', '*'));
        /// <summary>Case-insensitive LIKE.</summary>
        public QueryBuilder ILike(string column, string pattern) => Filter(column, "ilike", pattern.Replace('%', '*'));
        /// <summary>column IS NULL</summary>
        public QueryBuilder IsNull(string column) => Filter(column, "is", null);
        /// <summary>column IS true / false / null</summary>
        public QueryBuilder Is(string column, bool? value) => Filter(column, "is", value);
        /// <summary>column IN (values)</summary>
        public QueryBuilder In(string column, IEnumerable values) => Filter(column, "in", values);
        /// <summary>Array or JSON column contains the value (@&gt;).</summary>
        public QueryBuilder Contains(string column, object value) => Filter(column, "cs", value);
        /// <summary>Array or JSON column is contained by the value (&lt;@).</summary>
        public QueryBuilder ContainedBy(string column, object value) => Filter(column, "cd", value);

        /// <summary>Full-text search; <paramref name="websearch"/> accepts quotes, OR and -word.</summary>
        public QueryBuilder TextSearch(string column, string query, bool websearch = false) => Filter(column, websearch ? "wfts" : "fts", query);

        /// <summary>NOT: <c>Not("status", "eq", "archived")</c>.</summary>
        public QueryBuilder Not(string column, string op, object? value)
        {
            _params.Add((column, "not." + OpValue(op, value)));
            return this;
        }

        /// <summary>A raw OR expression, e.g. <c>Or("status.eq.active,priority.gt.3")</c>.</summary>
        public QueryBuilder Or(string expression)
        {
            _params.Add(("or", "(" + expression + ")"));
            return this;
        }

        /// <summary>Several equality filters at once.</summary>
        public QueryBuilder Match(IDictionary<string, object?> values)
        {
            foreach (var kv in values) Eq(kv.Key, kv.Value);
            return this;
        }

        // ------------------------------------------------------------------ modifiers

        /// <summary>Sort; call again for further columns.</summary>
        public QueryBuilder Order(string column, bool ascending = true, bool? nullsFirst = null)
        {
            var part = column + "." + (ascending ? "asc" : "desc");
            if (nullsFirst != null) part += nullsFirst.Value ? ".nullsfirst" : ".nullslast";
            var existing = _params.FirstOrDefault(p => p.Key == "order").Value;
            return Set("order", existing == null ? part : existing + "," + part);
        }

        /// <summary>At most <paramref name="n"/> rows.</summary>
        public QueryBuilder Limit(int n) => Set("limit", n.ToString(CultureInfo.InvariantCulture));

        /// <summary>Inclusive row range: Range(0, 9) is the first ten rows.</summary>
        public QueryBuilder Range(int from, int to)
        {
            Set("offset", from.ToString(CultureInfo.InvariantCulture));
            return Set("limit", (to - from + 1).ToString(CultureInfo.InvariantCulture));
        }

        /// <summary>Return exactly one row (an object); fails with 406 if zero or several match.</summary>
        public QueryBuilder Single()
        {
            _single = "single";
            return this;
        }

        /// <summary>Return one row, or nothing when none match.</summary>
        public QueryBuilder MaybeSingle()
        {
            _single = "maybe";
            return this;
        }

        /// <summary>Rows as CSV (read them from <see cref="ExecuteAsync"/>'s Data as a string).</summary>
        public QueryBuilder Csv()
        {
            _headers["accept"] = "text/csv";
            return this;
        }

        // ------------------------------------------------------------------ execution

        /// <summary>Run the query.</summary>
        public async Task<QueryResponse> ExecuteAsync(CancellationToken ct = default)
        {
            var prefer = new List<string>(_prefer);
            if (_method != "GET") prefer.Add("return=" + (_returning ? "representation" : "minimal"));
            var headers = new Dictionary<string, string>(_headers);
            if (prefer.Count > 0) headers["prefer"] = string.Join(",", prefer);
            if (_schema != null) headers[_method == "GET" ? "accept-profile" : "content-profile"] = _schema;
            var (res, bytes) = await _http.RequestAsync(_method, _path, _body, _params, headers, ct: ct).ConfigureAwait(false);
            int? count = null;
            if (res.Content.Headers.TryGetValues("content-range", out var ranges) || res.Headers.TryGetValues("content-range", out ranges))
            {
                var r = ranges.FirstOrDefault() ?? "";
                var slash = r.LastIndexOf('/');
                if (slash >= 0 && int.TryParse(r.Substring(slash + 1), NumberStyles.Integer, CultureInfo.InvariantCulture, out var n)) count = n;
            }
            JsonElement data = default;
            if (bytes.Length > 0)
            {
                var type = res.Content.Headers.ContentType?.MediaType ?? "";
                data = type.Contains("json") ? BautaJson.Parse(bytes) : BautaJson.ToElement(System.Text.Encoding.UTF8.GetString(bytes));
            }
            if (_single != null && data.ValueKind == JsonValueKind.Array)
            {
                var len = data.GetArrayLength();
                if (len > 1 || (len == 0 && _single == "single"))
                    throw new BautaException("Expected one row, got " + len.ToString(CultureInfo.InvariantCulture), 406, "not_single");
                data = len == 0 ? default : data[0];
            }
            return new QueryResponse(data, count, (int)res.StatusCode);
        }

        /// <summary>Run the query and return the rows as <typeparamref name="T"/>.</summary>
        public async Task<List<T>> GetAsync<T>(CancellationToken ct = default) => (await ExecuteAsync(ct).ConfigureAwait(false)).Rows<T>();

        /// <summary>Run the query and return exactly one row (406 if zero or several match).</summary>
        public async Task<T> SingleAsync<T>(CancellationToken ct = default)
        {
            Single();
            return (await ExecuteAsync(ct).ConfigureAwait(false)).Row<T>()!;
        }

        /// <summary>Run the query and return one row, or default when none match.</summary>
        public async Task<T?> MaybeSingleAsync<T>(CancellationToken ct = default)
        {
            MaybeSingle();
            return (await ExecuteAsync(ct).ConfigureAwait(false)).Row<T>();
        }
    }

    /// <summary>A table or view. Each operation starts a new query, so a Table can be kept and reused.</summary>
    public sealed class Table
    {
        private readonly Http _http;

        internal Table(Http http, string name, string? schema)
        {
            _http = http;
            Name = name;
            Schema = schema;
        }

        /// <summary>The table or view name.</summary>
        public string Name { get; }

        /// <summary>The schema, when not the default (public).</summary>
        public string? Schema { get; }

        private QueryBuilder New() => new QueryBuilder(_http, "/rest/v1/" + Http.Encode(Name), Schema);

        /// <summary>Read rows.</summary>
        public QueryBuilder Select(string columns = "*", CountMethod count = CountMethod.None) => New().Select(columns, count);

        /// <summary>Insert one row or a list of rows: your class, an anonymous object, a dictionary or a list of them.</summary>
        public QueryBuilder Insert(object values) => New().Write("POST", values);

        /// <summary>Insert, or update rows whose key (or <paramref name="onConflict"/> columns) already exists.</summary>
        public QueryBuilder Upsert(object values, string? onConflict = null, bool ignoreDuplicates = false) =>
            New().Write("POST", values).UpsertOptions(onConflict, ignoreDuplicates);

        /// <summary>Change the rows that match the filters you add: <c>Update(new { done = true }).Eq("id", 1)</c>.</summary>
        public QueryBuilder Update(object values) => New().Write("PATCH", values);

        /// <summary>Delete the rows that match the filters you add.</summary>
        public QueryBuilder Delete() => New().Write("DELETE", null);
    }

}
