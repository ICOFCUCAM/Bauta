using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>Calls Edge Functions at <c>/functions/v1/&lt;name&gt;</c>, with the signed-in user's token.</summary>
    public sealed class FunctionsClient
    {
        private readonly Http _http;

        internal FunctionsClient(Http http) => _http = http;

        private static HttpContent? Body(object? body, string method)
        {
            if (body == null || method == "GET") return null;
            switch (body)
            {
                case byte[] bytes:
                    var b = new ByteArrayContent(bytes);
                    b.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                    return b;
                case Stream s:
                    var c = new StreamContent(s);
                    c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                    return c;
                case string text:
                    return new StringContent(text, Encoding.UTF8, "text/plain");
                case HttpContent content:
                    return content;
                default:
                    return Http.JsonContent(body);
            }
        }

        private Task<HttpResponseMessage> Send(string name, object? body, string method, IDictionary<string, string>? headers, string path, bool stream,
            CancellationToken ct) =>
            _http.SendAsync(method, "/functions/v1/" + Http.Encode(name) + path, Body(body, method), null, headers, stream: stream, ct: ct);

        /// <summary>
        /// Call a function and return the response body as text. <paramref name="body"/>: an object (sent as JSON),
        /// a string, bytes, a stream or an HttpContent. <paramref name="path"/> is appended to the URL (e.g. "/items/3").
        /// </summary>
        public async Task<string> InvokeAsync(string name, object? body = null, string method = "POST", IDictionary<string, string>? headers = null,
            string path = "", CancellationToken ct = default)
        {
            using var res = await Send(name, body, method, headers, path, false, ct).ConfigureAwait(false);
            return await res.Content.ReadAsStringAsync().ConfigureAwait(false);
        }

        /// <summary>Call a function and parse its JSON response as <typeparamref name="T"/>.</summary>
        public async Task<T> InvokeAsync<T>(string name, object? body = null, string method = "POST", IDictionary<string, string>? headers = null,
            string path = "", CancellationToken ct = default)
        {
            var text = await InvokeAsync(name, body, method, headers, path, ct).ConfigureAwait(false);
            return JsonSerializer.Deserialize<T>(text, BautaJson.Options)!;
        }

        /// <summary>Call a function and return its JSON response.</summary>
        public async Task<JsonElement> InvokeJsonAsync(string name, object? body = null, string method = "POST", IDictionary<string, string>? headers = null,
            string path = "", CancellationToken ct = default) =>
            BautaJson.Parse(await InvokeAsync(name, body, method, headers, path, ct).ConfigureAwait(false));

        /// <summary>The response body as it arrives (Server-Sent Events, AI output, large files): <c>await foreach (var chunk in ...)</c>.</summary>
        public async IAsyncEnumerable<byte[]> StreamAsync(string name, object? body = null, string method = "POST", IDictionary<string, string>? headers = null,
            string path = "", [EnumeratorCancellation] CancellationToken ct = default)
        {
            using var res = await Send(name, body, method, headers, path, true, ct).ConfigureAwait(false);
            using var stream = await res.Content.ReadAsStreamAsync().ConfigureAwait(false);
            var buf = new byte[8192];
            while (true)
            {
                var n = await stream.ReadAsync(buf, 0, buf.Length, ct).ConfigureAwait(false);
                if (n <= 0) yield break;
                var chunk = new byte[n];
                System.Array.Copy(buf, chunk, n);
                yield return chunk;
            }
        }
    }
}
