using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>An error returned by the Bauta API, or a network failure (status 0).</summary>
    public sealed class BautaException : Exception
    {
        /// <summary>HTTP status, or 0 for network failures and timeouts.</summary>
        public int Status { get; }

        /// <summary>Machine-readable code, e.g. <c>invalid_credentials</c>.</summary>
        public string Code { get; }

        /// <summary>Server request id: include it when reporting problems.</summary>
        public string? RequestId { get; }

        /// <summary>Create an error.</summary>
        public BautaException(string message, int status = 0, string code = "http_error", string? requestId = null, Exception? inner = null)
            : base(message, inner)
        {
            Status = status;
            Code = code;
            RequestId = requestId;
        }
    }

    /// <summary>JSON settings shared by the client.</summary>
    public static class BautaJson
    {
        /// <summary>
        /// How rows and bodies are (de)serialized: C# PascalCase properties map to snake_case columns
        /// (<c>UserId</c> ↔ <c>user_id</c>), names match case-insensitively, dictionary keys are kept as they are,
        /// and nulls are written (so an update can set a column to null).
        /// </summary>
        public static JsonSerializerOptions Options { get; } = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
            PropertyNameCaseInsensitive = true,
            NumberHandling = JsonNumberHandling.AllowReadingFromString,
        };

        internal static JsonElement Parse(byte[] bytes)
        {
            using var doc = JsonDocument.Parse(bytes);
            return doc.RootElement.Clone();
        }

        internal static JsonElement Parse(string text)
        {
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.Clone();
        }

        internal static byte[] Bytes(object? value) =>
            value is JsonElement e ? JsonSerializer.SerializeToUtf8Bytes(e, Options) : JsonSerializer.SerializeToUtf8Bytes(value, value?.GetType() ?? typeof(object), Options);

        internal static string Text(object? value) => Encoding.UTF8.GetString(Bytes(value));

        internal static JsonElement ToElement(object? value) => value is JsonElement e ? e : Parse(Bytes(value));

        /// <summary>A JSON object of the pairs whose value is not null.</summary>
        internal static Dictionary<string, object?> Obj(params (string Key, object? Value)[] pairs)
        {
            var d = new Dictionary<string, object?>();
            foreach (var (k, v) in pairs)
                if (v != null) d[k] = v;
            return d;
        }

        internal static string? Str(this JsonElement e, string key) =>
            e.ValueKind == JsonValueKind.Object && e.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

        internal static JsonElement Prop(this JsonElement e, string key) =>
            e.ValueKind == JsonValueKind.Object && e.TryGetProperty(key, out var v) ? v : default;
    }

    /// <summary>Shared HTTP plumbing: API key, user token, errors.</summary>
    internal sealed class Http
    {
        private static readonly HashSet<string> BodyMethods = new HashSet<string> { "POST", "PUT", "PATCH" };

        public string BaseUrl { get; }
        public string ApiKey { get; }
        public HttpClient Client { get; }
        private readonly IReadOnlyDictionary<string, string> _headers;

        /// <summary>Supplies the access token sent as the bearer (set by the auth client).</summary>
        public Func<CancellationToken, Task<string?>>? TokenSource { get; set; }

        public Http(string baseUrl, string apiKey, IReadOnlyDictionary<string, string> headers, HttpClient client)
        {
            BaseUrl = baseUrl.TrimEnd('/');
            ApiKey = apiKey;
            _headers = headers;
            Client = client;
        }

        public static string Encode(string s) => Uri.EscapeDataString(s);

        public static string EncodePath(string path) => string.Join("/", path.Split('/').Select(Encode));

        public string Url(string path, IEnumerable<(string Key, string Value)>? query = null)
        {
            var sb = new StringBuilder(BaseUrl).Append(path);
            var first = !path.Contains('?');
            if (query != null)
                foreach (var (k, v) in query)
                {
                    sb.Append(first ? '?' : '&').Append(Encode(k)).Append('=').Append(Encode(v));
                    first = false;
                }
            return sb.ToString();
        }

        /// <summary>Send a request; throws <see cref="BautaException"/> for network failures and error responses. The caller disposes the response.</summary>
        public async Task<HttpResponseMessage> SendAsync(
            string method,
            string path,
            HttpContent? body = null,
            IEnumerable<(string, string)>? query = null,
            IDictionary<string, string>? headers = null,
            bool anonymous = false,
            string? token = null,
            bool stream = false,
            CancellationToken ct = default)
        {
            var bearer = token ?? (anonymous || TokenSource == null ? null : await TokenSource(ct).ConfigureAwait(false));
            using var req = new HttpRequestMessage(new HttpMethod(method), Url(path, query));
            req.Headers.TryAddWithoutValidation("apikey", ApiKey);
            foreach (var h in _headers) req.Headers.TryAddWithoutValidation(h.Key, h.Value);
            if (headers != null)
                foreach (var h in headers)
                {
                    req.Headers.Remove(h.Key);
                    req.Headers.TryAddWithoutValidation(h.Key, h.Value);
                }
            if (bearer != null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
            req.Content = body ?? (BodyMethods.Contains(method) ? new ByteArrayContent(Array.Empty<byte>()) : null);
            HttpResponseMessage res;
            try
            {
                res = await Client.SendAsync(req, stream ? HttpCompletionOption.ResponseHeadersRead : HttpCompletionOption.ResponseContentRead, ct)
                    .ConfigureAwait(false);
            }
            catch (HttpRequestException e)
            {
                throw new BautaException(e.Message, 0, "network_error", null, e);
            }
            catch (TaskCanceledException e) when (!ct.IsCancellationRequested)
            {
                throw new BautaException("The request timed out", 0, "timeout", null, e);
            }
            if ((int)res.StatusCode >= 400)
            {
                using (res) throw await ErrorFrom(res).ConfigureAwait(false);
            }
            return res;
        }

        public static HttpContent JsonContent(object? value)
        {
            var c = new ByteArrayContent(BautaJson.Bytes(value));
            c.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
            return c;
        }

        public async Task<(HttpResponseMessage Response, byte[] Body)> RequestAsync(
            string method,
            string path,
            object? json = null,
            IEnumerable<(string, string)>? query = null,
            IDictionary<string, string>? headers = null,
            bool anonymous = false,
            string? token = null,
            CancellationToken ct = default)
        {
            var res = await SendAsync(method, path, json == null ? null : JsonContent(json), query, headers, anonymous, token, false, ct)
                .ConfigureAwait(false);
            using (res)
            {
                var bytes = await res.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                return (res, bytes);
            }
        }

        /// <summary>The response as JSON; an empty body is <c>default</c> (ValueKind Undefined).</summary>
        public async Task<JsonElement> RequestJsonAsync(
            string method,
            string path,
            object? json = null,
            IEnumerable<(string, string)>? query = null,
            IDictionary<string, string>? headers = null,
            bool anonymous = false,
            string? token = null,
            CancellationToken ct = default)
        {
            var (_, bytes) = await RequestAsync(method, path, json, query, headers, anonymous, token, ct).ConfigureAwait(false);
            return bytes.Length == 0 ? default : BautaJson.Parse(bytes);
        }

        public static async Task<BautaException> ErrorFrom(HttpResponseMessage res)
        {
            var status = (int)res.StatusCode;
            var code = "http_error";
            var message = string.IsNullOrEmpty(res.ReasonPhrase) ? "HTTP " + status.ToString(CultureInfo.InvariantCulture) : res.ReasonPhrase!;
            string? requestId = res.Headers.TryGetValues("x-request-id", out var ids) ? ids.FirstOrDefault() : null;
            try
            {
                var body = BautaJson.Parse(await res.Content.ReadAsByteArrayAsync().ConfigureAwait(false));
                code = body.Str("error") ?? body.Str("code") ?? code;
                message = body.Str("message") ?? message;
                requestId = body.Str("request_id") ?? requestId;
            }
            catch (JsonException)
            {
                // not JSON
            }
            return new BautaException(message, status, code, requestId);
        }
    }
}
