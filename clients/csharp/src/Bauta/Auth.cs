using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>What changed in the auth state.</summary>
    public enum AuthEvent
    {
        /// <summary>A sign-in, sign-up with a session, or a verified code.</summary>
        SignedIn,
        /// <summary>Signed out, or the session could no longer be refreshed.</summary>
        SignedOut,
        /// <summary>New tokens from the refresh token.</summary>
        TokenRefreshed,
        /// <summary>The user was changed with UpdateUserAsync.</summary>
        UserUpdated,
        /// <summary>Signed in from a password recovery link or code: ask for a new password.</summary>
        PasswordRecovery,
        /// <summary>A second factor was verified (the session is now aal2).</summary>
        MfaChallengeVerified,
    }

    /// <summary>A signed-in user.</summary>
    public sealed class User
    {
        /// <summary>The user id (a UUID).</summary>
        public string Id { get; set; } = "";
        /// <summary>Email address, if any.</summary>
        public string? Email { get; set; }
        /// <summary>Phone number, if any.</summary>
        public string? Phone { get; set; }
        /// <summary>Usually <c>authenticated</c>.</summary>
        public string? Role { get; set; }
        /// <summary>True for anonymous sign-ins.</summary>
        public bool IsAnonymous { get; set; }
        /// <summary>When the email was confirmed (ISO 8601), or null.</summary>
        public string? EmailConfirmedAt { get; set; }
        /// <summary>When the phone was confirmed (ISO 8601), or null.</summary>
        public string? PhoneConfirmedAt { get; set; }
        /// <summary>ISO 8601.</summary>
        public string? CreatedAt { get; set; }
        /// <summary>ISO 8601.</summary>
        public string? LastSignInAt { get; set; }
        /// <summary>Data the user may change (sign-up <c>data</c>, UpdateUserAsync).</summary>
        public JsonElement UserMetadata { get; set; }
        /// <summary>Data only the server and admins change (provider, roles...).</summary>
        public JsonElement AppMetadata { get; set; }
        /// <summary>Linked sign-in identities.</summary>
        public JsonElement Identities { get; set; }
        /// <summary>The whole user object as the server returned it.</summary>
        [JsonIgnore]
        public JsonElement Raw { get; private set; }

        internal static User From(JsonElement e)
        {
            if (e.ValueKind != JsonValueKind.Object) return new User();
            var u = e.Deserialize<User>(BautaJson.Options) ?? new User();
            u.Raw = e;
            return u;
        }
    }

    /// <summary>Tokens for the signed-in user.</summary>
    public sealed class Session
    {
        /// <summary>Refresh the access token when it has less than this many seconds left.</summary>
        public const int RefreshMarginSeconds = 30;

        /// <summary>The JWT sent with every request.</summary>
        [JsonPropertyName("access_token")]
        public string AccessToken { get; set; } = "";

        /// <summary>Exchanged for new tokens (each works once).</summary>
        [JsonPropertyName("refresh_token")]
        public string RefreshToken { get; set; } = "";

        /// <summary>Lifetime of the access token, in seconds.</summary>
        [JsonPropertyName("expires_in")]
        public long ExpiresIn { get; set; } = 3600;

        /// <summary>When the access token expires (Unix seconds).</summary>
        [JsonPropertyName("expires_at")]
        public long ExpiresAt { get; set; }

        /// <summary>Always <c>bearer</c>.</summary>
        [JsonPropertyName("token_type")]
        public string TokenType { get; set; } = "bearer";

        /// <summary>The user as JSON (stored with the session).</summary>
        [JsonPropertyName("user")]
        public JsonElement UserJson { get; set; } = EmptyObject;

        /// <summary>The signed-in user.</summary>
        [JsonIgnore]
        public User User => User.From(UserJson);

        /// <summary>The access token's claims (decoded, not verified: the server verifies them).</summary>
        [JsonIgnore]
        public JsonElement Claims
        {
            get
            {
                var parts = AccessToken.Split('.');
                if (parts.Length < 2) return default;
                var s = parts[1].Replace('-', '+').Replace('_', '/');
                s = s.PadRight(s.Length + (4 - s.Length % 4) % 4, '=');
                return BautaJson.Parse(Convert.FromBase64String(s));
            }
        }

        [JsonIgnore]
        internal bool IsExpiring => ExpiresAt - DateTimeOffset.UtcNow.ToUnixTimeSeconds() < RefreshMarginSeconds;

        private static readonly JsonElement EmptyObject = BautaJson.Parse("{}");

        internal static Session From(JsonElement o)
        {
            var expiresIn = o.Prop("expires_in").ValueKind == JsonValueKind.Number ? o.Prop("expires_in").GetInt64() : 3600;
            return new Session
            {
                AccessToken = o.Str("access_token") ?? throw new BautaException("The response has no session", 500, "no_session"),
                RefreshToken = o.Str("refresh_token") ?? "",
                ExpiresIn = expiresIn,
                ExpiresAt = o.Prop("expires_at").ValueKind == JsonValueKind.Number
                    ? o.Prop("expires_at").GetInt64()
                    : DateTimeOffset.UtcNow.ToUnixTimeSeconds() + expiresIn,
                UserJson = o.Prop("user").ValueKind == JsonValueKind.Object ? o.Prop("user") : EmptyObject,
            };
        }
    }

    /// <summary>An auth state change.</summary>
    public sealed class AuthStateChange
    {
        internal AuthStateChange(AuthEvent e, Session? s)
        {
            Event = e;
            Session = s;
        }

        /// <summary>What happened.</summary>
        public AuthEvent Event { get; }

        /// <summary>The session afterwards (null when signed out).</summary>
        public Session? Session { get; }
    }

    /// <summary>
    /// Where the session is kept between launches. Implement it with PlayerPrefs (Unity),
    /// SecureStorage (MAUI), the browser's localStorage (Blazor WebAssembly) or a file.
    /// The default, <see cref="MemorySessionStorage"/>, forgets on exit.
    /// </summary>
    public interface ISessionStorage
    {
        /// <summary>The stored value, or null.</summary>
        Task<string?> ReadAsync(string key);

        /// <summary>Store a value.</summary>
        Task WriteAsync(string key, string value);

        /// <summary>Remove a value.</summary>
        Task DeleteAsync(string key);
    }

    /// <summary>Keeps the session in memory only.</summary>
    public sealed class MemorySessionStorage : ISessionStorage
    {
        /// <summary>The stored values.</summary>
        public ConcurrentDictionary<string, string> Data { get; } = new ConcurrentDictionary<string, string>();

        /// <inheritdoc/>
        public Task<string?> ReadAsync(string key) => Task.FromResult(Data.TryGetValue(key, out var v) ? v : null);

        /// <inheritdoc/>
        public Task WriteAsync(string key, string value)
        {
            Data[key] = value;
            return Task.CompletedTask;
        }

        /// <inheritdoc/>
        public Task DeleteAsync(string key)
        {
            Data.TryRemove(key, out _);
            return Task.CompletedTask;
        }
    }

    /// <summary>The result of a sign-up: the session is null until the email or phone is confirmed.</summary>
    public sealed class SignUpResult
    {
        internal SignUpResult(User user, Session? session)
        {
            User = user;
            Session = session;
        }

        /// <summary>The new user.</summary>
        public User User { get; }

        /// <summary>The session, or null when confirmation is required.</summary>
        public Session? Session { get; }
    }

    /// <summary>Sign-up, sign-in and the user's session. Access tokens are refreshed automatically.</summary>
    public sealed class AuthClient
    {
        private readonly Http _http;
        private readonly ISessionStorage _storage;
        private readonly string _storageKey;
        private readonly bool _autoRefresh;
        private readonly SemaphoreSlim _lock = new SemaphoreSlim(1, 1);
        private readonly List<Listener> _listeners = new List<Listener>();
        private Session? _session;
        private bool _restored;

        private sealed class Listener : IDisposable
        {
            public readonly Action<AuthStateChange> Callback;
            public readonly SynchronizationContext? Context;
            public readonly AuthClient Owner;

            public Listener(AuthClient owner, Action<AuthStateChange> cb)
            {
                Owner = owner;
                Callback = cb;
                Context = SynchronizationContext.Current;
            }

            public void Dispose()
            {
                lock (Owner._listeners) Owner._listeners.Remove(this);
            }
        }

        internal AuthClient(Http http, ISessionStorage storage, string storageKey, bool autoRefresh)
        {
            _http = http;
            _storage = storage;
            _storageKey = storageKey;
            _autoRefresh = autoRefresh;
            Mfa = new MfaApi(http, this);
            Admin = new AdminApi(http);
        }

        /// <summary>Authenticator-app (TOTP) second factors.</summary>
        public MfaApi Mfa { get; }

        /// <summary>User administration (service key, server-side only).</summary>
        public AdminApi Admin { get; }

        /// <summary>The session as last known, without refreshing.</summary>
        public Session? CurrentSession => _session;

        /// <summary>
        /// Call <paramref name="callback"/> on every sign-in, sign-out, refresh and user update. It runs on the
        /// SynchronizationContext that was current when you registered (the main thread in Unity, WPF or MAUI).
        /// Dispose the result to stop.
        /// </summary>
        public IDisposable OnAuthStateChange(Action<AuthStateChange> callback)
        {
            var l = new Listener(this, callback);
            lock (_listeners) _listeners.Add(l);
            return l;
        }

        private void Emit(AuthEvent e, Session? s)
        {
            Listener[] ls;
            lock (_listeners) ls = _listeners.ToArray();
            var change = new AuthStateChange(e, s);
            foreach (var l in ls)
            {
                if (l.Context != null) l.Context.Post(_ => Safe(l.Callback, change), null);
                else Safe(l.Callback, change);
            }
        }

        private static void Safe(Action<AuthStateChange> cb, AuthStateChange c)
        {
            try
            {
                cb(c);
            }
            catch (Exception)
            {
                // a failing listener must not break auth
            }
        }

        private async Task RestoreAsync()
        {
            if (_restored) return;
            _restored = true;
            var raw = await _storage.ReadAsync(_storageKey).ConfigureAwait(false);
            if (raw == null) return;
            try
            {
                _session = JsonSerializer.Deserialize<Session>(raw, BautaJson.Options);
            }
            catch (JsonException)
            {
                await _storage.DeleteAsync(_storageKey).ConfigureAwait(false);
                _session = null;
            }
        }

        /// <summary>The current access token, refreshed first if it is about to expire; null when signed out.</summary>
        public async Task<string?> AccessTokenAsync(CancellationToken ct = default)
        {
            await _lock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await RestoreAsync().ConfigureAwait(false);
                var s = _session;
                if (s == null) return null;
                if (_autoRefresh && s.IsExpiring)
                {
                    try
                    {
                        await RefreshLockedAsync(ct).ConfigureAwait(false);
                    }
                    catch (BautaException e) when (e.Status == 400 || e.Status == 401 || e.Status == 403)
                    {
                        await SetSessionAsync(null, AuthEvent.SignedOut).ConfigureAwait(false);
                        return null;
                    }
                }
                return _session?.AccessToken;
            }
            finally
            {
                _lock.Release();
            }
        }

        /// <summary>The session (refreshed if it is about to expire), or null when signed out.</summary>
        public async Task<Session?> GetSessionAsync(CancellationToken ct = default)
        {
            await AccessTokenAsync(ct).ConfigureAwait(false);
            return _session;
        }

        /// <summary>Exchange the refresh token for new tokens.</summary>
        public async Task<Session> RefreshSessionAsync(CancellationToken ct = default)
        {
            await _lock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                return await RefreshLockedAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                _lock.Release();
            }
        }

        /// <summary>Restore a session from a refresh token your app stored elsewhere.</summary>
        public async Task<Session> SetSessionAsync(string refreshToken, CancellationToken ct = default)
        {
            await _lock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                _restored = true;
                _session = new Session { RefreshToken = refreshToken };
                return await RefreshLockedAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                _lock.Release();
            }
        }

        private async Task<Session> RefreshLockedAsync(CancellationToken ct)
        {
            await RestoreAsync().ConfigureAwait(false);
            var s = _session ?? throw new BautaException("Not signed in", 401, "not_signed_in");
            var data = await _http.RequestJsonAsync("POST", "/auth/v1/token", BautaJson.Obj(("refresh_token", s.RefreshToken)),
                new[] { ("grant_type", "refresh_token") }, anonymous: true, ct: ct).ConfigureAwait(false);
            return (await SetSessionAsync(Session.From(data), AuthEvent.TokenRefreshed).ConfigureAwait(false))!;
        }

        internal async Task<Session?> SetSessionAsync(Session? s, AuthEvent e)
        {
            _session = s;
            _restored = true;
            if (s == null) await _storage.DeleteAsync(_storageKey).ConfigureAwait(false);
            else await _storage.WriteAsync(_storageKey, JsonSerializer.Serialize(s, BautaJson.Options)).ConfigureAwait(false);
            Emit(e, s);
            return s;
        }

        private async Task<Session> GrantAsync(string grant, object body, CancellationToken ct)
        {
            var data = await _http.RequestJsonAsync("POST", "/auth/v1/token", body, new[] { ("grant_type", grant) }, anonymous: true, ct: ct)
                .ConfigureAwait(false);
            return (await SetSessionAsync(Session.From(data), AuthEvent.SignedIn).ConfigureAwait(false))!;
        }

        // ------------------------------------------------------------------ sign up / sign in

        /// <summary>Create an account with an email or phone and a password.</summary>
        /// <param name="data">Stored as the user's metadata.</param>
        public async Task<SignUpResult> SignUpAsync(string? email = null, string? phone = null, string password = "", object? data = null,
            string? redirectTo = null, string? captchaToken = null, CancellationToken ct = default)
        {
            var res = await _http.RequestJsonAsync("POST", "/auth/v1/signup", BautaJson.Obj(("email", email), ("phone", phone), ("password", password),
                ("data", data), ("redirect_to", redirectTo), ("captcha_token", captchaToken)), anonymous: true, ct: ct).ConfigureAwait(false);
            var user = User.From(res.Prop("user"));
            if (res.Str("access_token") == null) return new SignUpResult(user, null);
            return new SignUpResult(user, await SetSessionAsync(Session.From(res), AuthEvent.SignedIn).ConfigureAwait(false));
        }

        /// <summary>Sign in with an email or phone and a password.</summary>
        public Task<Session> SignInWithPasswordAsync(string? email = null, string? phone = null, string password = "", CancellationToken ct = default) =>
            GrantAsync("password", BautaJson.Obj(("email", email), ("phone", phone), ("password", password)), ct);

        /// <summary>Sign in without an account (when anonymous sign-ins are on). Link an email later with UpdateUserAsync.</summary>
        public async Task<Session> SignInAnonymouslyAsync(object? data = null, CancellationToken ct = default)
        {
            var res = await _http.RequestJsonAsync("POST", "/auth/v1/signup", BautaJson.Obj(("data", data)), anonymous: true, ct: ct).ConfigureAwait(false);
            return (await SetSessionAsync(Session.From(res), AuthEvent.SignedIn).ConfigureAwait(false))!;
        }

        /// <summary>Email a magic link and code, or text a code to a phone. Finish with <see cref="VerifyOtpAsync"/>.</summary>
        public async Task SignInWithOtpAsync(string? email = null, string? phone = null, bool shouldCreateUser = true, string? redirectTo = null,
            object? data = null, CancellationToken ct = default)
        {
            await _http.RequestAsync("POST", "/auth/v1/otp", BautaJson.Obj(("email", email), ("phone", phone), ("create_user", shouldCreateUser),
                ("redirect_to", redirectTo), ("data", data)), anonymous: true, ct: ct).ConfigureAwait(false);
        }

        /// <summary>Check a code. <paramref name="type"/>: email, signup, magiclink, recovery, invite, email_change, sms or phone_change.</summary>
        public async Task<Session> VerifyOtpAsync(string type, string? token = null, string? email = null, string? phone = null, string? tokenHash = null,
            CancellationToken ct = default)
        {
            var res = await _http.RequestJsonAsync("POST", "/auth/v1/verify", BautaJson.Obj(("type", type), ("token", token), ("email", email),
                ("phone", phone), ("token_hash", tokenHash)), anonymous: true, ct: ct).ConfigureAwait(false);
            return (await SetSessionAsync(Session.From(res), type == "recovery" ? AuthEvent.PasswordRecovery : AuthEvent.SignedIn).ConfigureAwait(false))!;
        }

        /// <summary>
        /// Sign in with an ID token from a provider's own SDK (Google Sign-In, Sign in with Apple...). If you gave the
        /// provider a hashed nonce, pass the raw <paramref name="nonce"/> here. Each token works once.
        /// </summary>
        public Task<Session> SignInWithIdTokenAsync(string provider, string idToken, string? nonce = null, CancellationToken ct = default) =>
            GrantAsync("id_token", BautaJson.Obj(("provider", provider), ("id_token", idToken), ("nonce", nonce)), ct);

        /// <summary>
        /// The URL that starts an OAuth sign-in (PKCE). Open it in a browser; the provider redirects to
        /// <paramref name="redirectTo"/> with <c>?code=</c>, which you pass to <see cref="ExchangeCodeForSessionAsync"/>.
        /// </summary>
        public async Task<string> GetOAuthSignInUrlAsync(string provider, string? redirectTo = null, string? scopes = null)
        {
            var verifier = B64Url(RandomBytes(32));
            await _storage.WriteAsync(_storageKey + ".code_verifier", verifier).ConfigureAwait(false);
            string challenge;
            using (var sha = SHA256.Create()) challenge = B64Url(sha.ComputeHash(Encoding.ASCII.GetBytes(verifier)));
            var q = new List<(string, string)> { ("provider", provider), ("code_challenge", challenge), ("code_challenge_method", "s256") };
            if (redirectTo != null) q.Add(("redirect_to", redirectTo));
            if (scopes != null) q.Add(("scopes", scopes));
            return _http.Url("/auth/v1/authorize", q);
        }

        /// <summary>Finish an OAuth sign-in with the code from the redirect.</summary>
        public async Task<Session> ExchangeCodeForSessionAsync(string authCode, CancellationToken ct = default)
        {
            var verifier = await _storage.ReadAsync(_storageKey + ".code_verifier").ConfigureAwait(false)
                ?? throw new BautaException("No PKCE code verifier: call GetOAuthSignInUrlAsync first", 400, "pkce_missing");
            var s = await GrantAsync("pkce", BautaJson.Obj(("auth_code", authCode), ("code_verifier", verifier)), ct).ConfigureAwait(false);
            await _storage.DeleteAsync(_storageKey + ".code_verifier").ConfigureAwait(false);
            return s;
        }

        /// <summary>Email a password recovery link and code.</summary>
        public async Task ResetPasswordForEmailAsync(string email, string? redirectTo = null, CancellationToken ct = default)
        {
            await _http.RequestAsync("POST", "/auth/v1/recover", BautaJson.Obj(("email", email), ("redirect_to", redirectTo)), anonymous: true, ct: ct)
                .ConfigureAwait(false);
        }

        /// <summary>Send a confirmation again. <paramref name="type"/>: signup, email_change, sms or phone_change.</summary>
        public async Task ResendAsync(string type, string? email = null, string? phone = null, CancellationToken ct = default)
        {
            await _http.RequestAsync("POST", "/auth/v1/resend", BautaJson.Obj(("type", type), ("email", email), ("phone", phone)), anonymous: true, ct: ct)
                .ConfigureAwait(false);
        }

        // ------------------------------------------------------------------ the signed-in user

        /// <summary>The signed-in user, fresh from the server.</summary>
        public async Task<User> GetUserAsync(CancellationToken ct = default) =>
            User.From(await _http.RequestJsonAsync("GET", "/auth/v1/user", ct: ct).ConfigureAwait(false));

        /// <summary>Change email (confirmed at the new address), phone (confirmed by SMS), password or metadata.</summary>
        public async Task<User> UpdateUserAsync(string? email = null, string? phone = null, string? password = null, object? data = null,
            CancellationToken ct = default)
        {
            var user = await _http.RequestJsonAsync("PUT", "/auth/v1/user", BautaJson.Obj(("email", email), ("phone", phone), ("password", password),
                ("data", data)), ct: ct).ConfigureAwait(false);
            await _lock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                var s = _session;
                if (s != null)
                    await SetSessionAsync(new Session
                    {
                        AccessToken = s.AccessToken,
                        RefreshToken = s.RefreshToken,
                        ExpiresIn = s.ExpiresIn,
                        ExpiresAt = s.ExpiresAt,
                        UserJson = user,
                    }, AuthEvent.UserUpdated).ConfigureAwait(false);
            }
            finally
            {
                _lock.Release();
            }
            return User.From(user);
        }

        /// <summary>The user's signed-in sessions (devices).</summary>
        public async Task<JsonElement> ListSessionsAsync(CancellationToken ct = default) =>
            await _http.RequestJsonAsync("GET", "/auth/v1/sessions", ct: ct).ConfigureAwait(false);

        /// <summary>Sign out one of the user's sessions.</summary>
        public async Task RevokeSessionAsync(string id, CancellationToken ct = default) =>
            await _http.RequestAsync("DELETE", "/auth/v1/sessions/" + Http.Encode(id), ct: ct).ConfigureAwait(false);

        /// <summary>Remove a linked identity (the user keeps at least one way to sign in).</summary>
        public async Task UnlinkIdentityAsync(string identityId, CancellationToken ct = default) =>
            await _http.RequestAsync("DELETE", "/auth/v1/user/identities/" + Http.Encode(identityId), ct: ct).ConfigureAwait(false);

        /// <summary>Sign out. <paramref name="scope"/>: local (this session), global (every session) or others.</summary>
        public async Task SignOutAsync(string scope = "local", CancellationToken ct = default)
        {
            await _lock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await RestoreAsync().ConfigureAwait(false);
            }
            finally
            {
                _lock.Release();
            }
            var token = _session?.AccessToken;
            try
            {
                if (!string.IsNullOrEmpty(token))
                    await _http.RequestAsync("POST", "/auth/v1/logout", null, new[] { ("scope", scope) }, token: token, ct: ct).ConfigureAwait(false);
            }
            catch (BautaException e) when (e.Status == 401 || e.Status == 403)
            {
                // already signed out on the server
            }
            finally
            {
                if (scope != "others")
                {
                    await _lock.WaitAsync(CancellationToken.None).ConfigureAwait(false);
                    try
                    {
                        await SetSessionAsync(null, AuthEvent.SignedOut).ConfigureAwait(false);
                    }
                    finally
                    {
                        _lock.Release();
                    }
                }
            }
        }

        private static byte[] RandomBytes(int n)
        {
            var b = new byte[n];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return b;
        }

        private static string B64Url(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    /// <summary>Multi-factor authentication with authenticator apps (TOTP).</summary>
    public sealed class MfaApi
    {
        private readonly Http _http;
        private readonly AuthClient _auth;

        internal MfaApi(Http http, AuthClient auth)
        {
            _http = http;
            _auth = auth;
        }

        /// <summary>Returns {id, totp: {qr_code, secret, uri}}: show qr_code (an SVG image) to scan, then verify a code.</summary>
        public Task<JsonElement> EnrollAsync(string? friendlyName = null, string? issuer = null, CancellationToken ct = default) =>
            _http.RequestJsonAsync("POST", "/auth/v1/factors", BautaJson.Obj(("factor_type", "totp"), ("friendly_name", friendlyName), ("issuer", issuer)), ct: ct);

        /// <summary>Start a challenge; returns {id, expires_at}.</summary>
        public Task<JsonElement> ChallengeAsync(string factorId, CancellationToken ct = default) =>
            _http.RequestJsonAsync("POST", "/auth/v1/factors/" + Http.Encode(factorId) + "/challenge", new Dictionary<string, object?>(), ct: ct);

        /// <summary>Verify a code; the session becomes aal2.</summary>
        public async Task<Session> VerifyAsync(string factorId, string challengeId, string code, CancellationToken ct = default)
        {
            var res = await _http.RequestJsonAsync("POST", "/auth/v1/factors/" + Http.Encode(factorId) + "/verify",
                BautaJson.Obj(("challenge_id", challengeId), ("code", code)), ct: ct).ConfigureAwait(false);
            return (await _auth.SetSessionAsync(Session.From(res), AuthEvent.MfaChallengeVerified).ConfigureAwait(false))!;
        }

        /// <summary>Challenge and verify in one step.</summary>
        public async Task<Session> ChallengeAndVerifyAsync(string factorId, string code, CancellationToken ct = default)
        {
            var challenge = await ChallengeAsync(factorId, ct).ConfigureAwait(false);
            return await VerifyAsync(factorId, challenge.Str("id") ?? "", code, ct).ConfigureAwait(false);
        }

        /// <summary>Remove a factor.</summary>
        public async Task UnenrollAsync(string factorId, CancellationToken ct = default) =>
            await _http.RequestAsync("DELETE", "/auth/v1/factors/" + Http.Encode(factorId), ct: ct).ConfigureAwait(false);

        /// <summary>The user's factors.</summary>
        public Task<JsonElement> ListFactorsAsync(CancellationToken ct = default) => _http.RequestJsonAsync("GET", "/auth/v1/factors", ct: ct);

        /// <summary>{currentLevel, nextLevel}: aal1 or aal2.</summary>
        public Task<JsonElement> GetAuthenticatorAssuranceLevelAsync(CancellationToken ct = default) =>
            _http.RequestJsonAsync("GET", "/auth/v1/factors/aal", ct: ct);
    }

    /// <summary>User administration. Needs a client created with the secret (service_role) key: server-side only.</summary>
    public sealed class AdminApi
    {
        private readonly Http _http;

        internal AdminApi(Http http) => _http = http;

        /// <summary>A page of users.</summary>
        public async Task<List<User>> ListUsersAsync(int page = 1, int perPage = 50, CancellationToken ct = default)
        {
            var res = await _http.RequestJsonAsync("GET", "/auth/v1/admin/users", null, new[]
            {
                ("page", page.ToString(CultureInfo.InvariantCulture)), ("per_page", perPage.ToString(CultureInfo.InvariantCulture)),
            }, ct: ct).ConfigureAwait(false);
            var list = new List<User>();
            foreach (var u in res.Prop("users").EnumerateArray()) list.Add(User.From(u));
            return list;
        }

        /// <summary>One user.</summary>
        public async Task<User> GetUserByIdAsync(string id, CancellationToken ct = default) =>
            User.From(await _http.RequestJsonAsync("GET", "/auth/v1/admin/users/" + Http.Encode(id), ct: ct).ConfigureAwait(false));

        /// <summary>
        /// Create a user: email or phone, and optionally password, email_confirm, phone_confirm, user_metadata, app_metadata
        /// (an anonymous object or a dictionary, with those names).
        /// </summary>
        public async Task<User> CreateUserAsync(object attributes, CancellationToken ct = default) =>
            User.From(await _http.RequestJsonAsync("POST", "/auth/v1/admin/users", attributes, ct: ct).ConfigureAwait(false));

        /// <summary>Change user_metadata, app_metadata, email_confirm, phone, phone_confirm, password or ban_duration (seconds or "none").</summary>
        public async Task<User> UpdateUserByIdAsync(string id, object attributes, CancellationToken ct = default) =>
            User.From(await _http.RequestJsonAsync("PUT", "/auth/v1/admin/users/" + Http.Encode(id), attributes, ct: ct).ConfigureAwait(false));

        /// <summary>Delete a user.</summary>
        public async Task DeleteUserAsync(string id, CancellationToken ct = default) =>
            await _http.RequestAsync("DELETE", "/auth/v1/admin/users/" + Http.Encode(id), ct: ct).ConfigureAwait(false);

        /// <summary>Email an invitation.</summary>
        public async Task<User> InviteUserByEmailAsync(string email, object? data = null, string? redirectTo = null, CancellationToken ct = default) =>
            User.From(await _http.RequestJsonAsync("POST", "/auth/v1/invite", BautaJson.Obj(("email", email), ("data", data), ("redirect_to", redirectTo)), ct: ct)
                .ConfigureAwait(false));

        /// <summary>A sign-in, recovery, invite or email-change link, without sending email. Returns {action_link, ...}.</summary>
        public Task<JsonElement> GenerateLinkAsync(string type, string email, string? newEmail = null, string? redirectTo = null, CancellationToken ct = default) =>
            _http.RequestJsonAsync("POST", "/auth/v1/admin/generate_link",
                BautaJson.Obj(("type", type), ("email", email), ("new_email", newEmail), ("redirect_to", redirectTo)), ct: ct);
    }
}
