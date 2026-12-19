using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>Settings for <see cref="BautaClient"/>.</summary>
    public sealed class BautaOptions
    {
        /// <summary>Where the session is kept between launches (default: memory only).</summary>
        public ISessionStorage SessionStorage { get; set; } = new MemorySessionStorage();

        /// <summary>The storage key for the session.</summary>
        public string StorageKey { get; set; } = "bauta.session";

        /// <summary>Refresh the access token before it expires (default true).</summary>
        public bool AutoRefreshToken { get; set; } = true;

        /// <summary>Headers sent with every request.</summary>
        public IDictionary<string, string> Headers { get; set; } = new Dictionary<string, string>();

        /// <summary>The HttpClient to use (e.g. from IHttpClientFactory). By default the client makes its own.</summary>
        public HttpClient? HttpClient { get; set; }

        /// <summary>
        /// Supplies the access token instead of Bauta Auth: a token forwarded from an incoming request (ASP.NET Core),
        /// or one from another identity provider set up as a third-party issuer.
        /// </summary>
        public Func<CancellationToken, Task<string?>>? AccessToken { get; set; }
    }

    /// <summary>
    /// The Bauta client.
    /// <code>
    /// var db = new BautaClient("https://api.example.com", anonKey);
    /// await db.Auth.SignInWithPasswordAsync(email: "ada@example.com", password: "...");
    /// var todos = await db.From("todos").Select().Eq("done", false).GetAsync&lt;Todo&gt;();
    /// </code>
    /// Thread-safe: create one and share it (in ASP.NET Core, register it as a singleton and use
    /// <see cref="WithAccessToken"/> per request).
    /// </summary>
    public sealed class BautaClient : IDisposable
    {
        private readonly Http _http;
        private readonly BautaOptions _options;
        private readonly bool _ownsHttpClient;

        /// <summary>Create a client for a Bauta server with its publishable (anon) key, or the secret key on a server.</summary>
        public BautaClient(string url, string key, BautaOptions? options = null)
        {
            if (string.IsNullOrEmpty(url)) throw new ArgumentException("Bauta URL is required", nameof(url));
            if (string.IsNullOrEmpty(key)) throw new ArgumentException("Bauta API key is required", nameof(key));
            _options = options ?? new BautaOptions();
            _ownsHttpClient = _options.HttpClient == null;
            var client = _options.HttpClient ?? new HttpClient { Timeout = TimeSpan.FromSeconds(60) };
            _http = new Http(url, key, new Dictionary<string, string>(_options.Headers), client);
            Url = _http.BaseUrl;
            Auth = new AuthClient(_http, _options.SessionStorage, _options.StorageKey, _options.AutoRefreshToken);
            Storage = new StorageClient(_http);
            Functions = new FunctionsClient(_http);
            Realtime = new RealtimeClient(_http);
            var external = _options.AccessToken;
            _http.TokenSource = external ?? Auth.AccessTokenAsync;
        }

        /// <summary>The server URL.</summary>
        public string Url { get; }

        /// <summary>Sign-up, sign-in and the session.</summary>
        public AuthClient Auth { get; }

        /// <summary>Buckets and files.</summary>
        public StorageClient Storage { get; }

        /// <summary>Edge Functions.</summary>
        public FunctionsClient Functions { get; }

        /// <summary>Row changes, Broadcast and Presence.</summary>
        public RealtimeClient Realtime { get; }

        /// <summary>A table or view to query: Select(), Insert(), Upsert(), Update() or Delete().</summary>
        public Table From(string table, string? schema = null) => new Table(_http, table, schema);

        /// <summary>Call a SQL function with named arguments (an anonymous object or a dictionary) and return its result.</summary>
        public async Task<JsonElement> RpcAsync(string fn, object? args = null, string? schema = null, CancellationToken ct = default)
        {
            var headers = schema == null ? null : new Dictionary<string, string> { ["content-profile"] = schema };
            return await _http.RequestJsonAsync("POST", "/rest/v1/rpc/" + Http.Encode(fn), args ?? new Dictionary<string, object?>(), null, headers, ct: ct)
                .ConfigureAwait(false);
        }

        /// <summary>Call a SQL function and read its result as <typeparamref name="T"/> (rows for a set-returning function).</summary>
        public async Task<T> RpcAsync<T>(string fn, object? args = null, string? schema = null, CancellationToken ct = default) =>
            (await RpcAsync(fn, args, schema, ct).ConfigureAwait(false)).Deserialize<T>(BautaJson.Options)!;

        /// <summary>Shorthand for Realtime.Channel().</summary>
        public RealtimeChannel Channel(string topic, bool isPrivate = false, bool broadcastSelf = false, bool broadcastAck = false) =>
            Realtime.Channel(topic, isPrivate, broadcastSelf, broadcastAck);

        /// <summary>
        /// A client that acts as the user who holds <paramref name="accessToken"/> (for example the bearer token of an incoming
        /// ASP.NET Core request), sharing this client's HttpClient. Row-level security applies as that user.
        /// </summary>
        public BautaClient WithAccessToken(string accessToken)
        {
            var o = new BautaOptions
            {
                Headers = _options.Headers,
                HttpClient = _http.Client,
                AutoRefreshToken = false,
                AccessToken = _ => Task.FromResult<string?>(accessToken),
            };
            return new BautaClient(_http.BaseUrl, _http.ApiKey, o);
        }

        /// <summary>Close the realtime connection (and the HttpClient, if this client made it).</summary>
        public void Dispose()
        {
            Realtime.Dispose();
            if (_ownsHttpClient) _http.Client.Dispose();
        }
    }
}
