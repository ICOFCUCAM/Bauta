# Bauta for C# and .NET

The C# client for [Bauta](https://github.com/ICOFCUCAM/stopalava): database queries, auth, storage, realtime and Edge Functions. One library for .NET 8+ (console apps, ASP.NET Core, Blazor, MAUI) and .NET Standard 2.1 (Unity 2021.2 and later, Xamarin, Mono). It uses only `HttpClient`, `ClientWebSocket` and `System.Text.Json`. Every network call is `async` and takes a `CancellationToken`.

It is not on NuGet yet. Reference the project from a clone of the repository:

```bash
dotnet add reference path/to/stopalava/clients/csharp/src/Bauta/Bauta.csproj
```

Or build a package into a local folder and add it from there:

```bash
dotnet pack path/to/stopalava/clients/csharp/src/Bauta -c Release -o ~/nuget-local
```

```bash
dotnet add package Bauta --source ~/nuget-local
```

## Quick start

```csharp
using Bauta;

var db = new BautaClient("https://api.example.com", anonKey);

await db.Auth.SignInWithPasswordAsync(email: "ada@example.com", password: "correct horse battery staple");

public sealed class Todo
{
    public int Id { get; set; }
    public string Title { get; set; } = "";
    public bool Done { get; set; }
}

await db.From("todos").Insert(new { title = "Write docs" }).ExecuteAsync();
List<Todo> todos = await db.From("todos").Select("id,title,done").Eq("done", false).Order("id", ascending: false).Limit(10).GetAsync<Todo>();
```

C# property names map to snake_case columns (`UserId` ↔ `user_id`), so ordinary classes work as rows. Anonymous objects and dictionaries work for writes. Errors throw `BautaException` with `Status`, `Code` (e.g. `invalid_credentials`) and `RequestId`. `BautaClient` is thread-safe: create one and share it.

## Database

```csharp
var res = await db.From("todos").Select("*", CountMethod.Exact).In("priority", new[] { 1, 2 }).Range(0, 19).ExecuteAsync();
res.Rows<Todo>(); res.Count;

await db.From("todos").Update(new { done = true }).Eq("id", 1).Select().GetAsync<Todo>(); // the updated rows
await db.From("todos").Upsert(new { id = 1, title = "A" }, onConflict: "id").ExecuteAsync();
await db.From("todos").Delete().Eq("id", 1).ExecuteAsync();
Todo one = await db.From("todos").Select().Eq("id", 1).SingleAsync<Todo>();        // 406 unless exactly one row
Todo? maybe = await db.From("todos").Select().Eq("id", 9).MaybeSingleAsync<Todo>(); // null when none
string csv = (await db.From("todos").Select("id,title").Csv().ExecuteAsync()).Data.GetString()!;

int sum = await db.RpcAsync<int>("add", new { a = 1, b = 2 }); // 3
var other = db.From("events", schema: "analytics");             // a schema exposed by the Data API
```

Filters: `Eq`, `Neq`, `Gt`, `Gte`, `Lt`, `Lte`, `Like`, `ILike`, `IsNull`, `Is`, `In`, `Contains`, `ContainedBy`, `TextSearch`, `Not`, `Or`, `Match` and `Filter`. Embed related rows with `Select("id,title,owner:profiles(name)")`. Row-level security applies to everything.

## Auth

```csharp
await db.Auth.SignUpAsync(email: "ada@example.com", password: "...", data: new { plan = "free" });
await db.Auth.SignInWithOtpAsync(phone: "+14155550123");   // texts a code
await db.Auth.VerifyOtpAsync("sms", phone: "+14155550123", token: "123456");
await db.Auth.SignInAnonymouslyAsync();

// Native sign-in (Google Sign-In, Sign in with Apple): pass the provider's ID token.
await db.Auth.SignInWithIdTokenAsync("google", idToken, nonce: rawNonce);

// Browser OAuth with PKCE: open the URL, then pass the ?code= from your redirect.
var url = await db.Auth.GetOAuthSignInUrlAsync("github", redirectTo: "myapp://login-callback");
await db.Auth.ExchangeCodeForSessionAsync(code);

using var listener = db.Auth.OnAuthStateChange(change => Console.WriteLine(change.Event));
await db.Auth.SignOutAsync();
```

Access tokens are refreshed before they expire. Sessions live in memory unless you pass `BautaOptions.SessionStorage`: implement `ISessionStorage` (`ReadAsync`, `WriteAsync`, `DeleteAsync`) with PlayerPrefs, SecureStorage, the browser's localStorage or a file.

MFA: `db.Auth.Mfa.EnrollAsync()`, `ChallengeAndVerifyAsync(factorId, code)`, `ListFactorsAsync()`, `UnenrollAsync(id)`.
Admin (secret key, server-side only): `db.Auth.Admin.ListUsersAsync()`, `CreateUserAsync(new { email, password, email_confirm = true })`, `UpdateUserByIdAsync(...)`, `DeleteUserAsync(...)`, `InviteUserByEmailAsync(...)`, `GenerateLinkAsync(...)`.

## Storage

```csharp
var avatars = db.Storage.From("avatars");
await avatars.UploadAsync("ada/me.png", bytes, "image/png", upsert: true);
await using (var file = File.OpenRead("big.mp4")) await avatars.UploadAsync("ada/big.mp4", file, "video/mp4"); // streamed
byte[] thumb = await avatars.DownloadAsync("ada/me.png", new TransformOptions { Width = 200, Height = 200, Format = "webp" });
string link = await avatars.CreateSignedUrlAsync("ada/me.png", 3600);
string url = avatars.GetPublicUrl("ada/me.png");
```

Also `DownloadToAsync` (into a stream), `ListAsync`, `InfoAsync`, `ExistsAsync`, `MoveAsync`, `CopyAsync`, `RemoveAsync`, `CreateSignedUploadUrlAsync` and `UploadToSignedUrlAsync`, and on `db.Storage` the bucket calls.

## Edge Functions

```csharp
var reply = await db.Functions.InvokeAsync<Reply>("hello", new { name = "Ada" });

await foreach (var chunk in db.Functions.StreamAsync("chat", new { prompt = "Hi" }))
    Console.Write(Encoding.UTF8.GetString(chunk));
```

## Realtime

```csharp
var sub = await db.Realtime.SubscribeAsync("todos", change =>
{
    Console.WriteLine($"{change.Event} {change.RecordAs<Todo>()?.Title}");
}, "INSERT");

var room = db.Channel("room:lobby", broadcastSelf: true);
room.OnBroadcast("message", m => Console.WriteLine(m.Payload));
room.OnPresence(PresenceEvent.Sync, _ => Console.WriteLine(room.PresenceState().Count));
await room.SubscribeAsync();
await room.SendAsync("message", new { text = "hello" });
await room.TrackAsync(new { name = "Ada" });

await sub.UnsubscribeAsync();
```

The connection reconnects by itself with a fresh token, then joins every channel and shares tracked presence again. **Callbacks run on the `SynchronizationContext` that was current when you registered them**: in Unity, WPF, WinForms or MAUI, register on the main thread and you can touch the UI or GameObjects directly. Without a context (console apps, ASP.NET Core), they run on a thread-pool thread.

## ASP.NET Core

Register one client and act as the caller with `WithAccessToken`, so row-level security sees the signed-in user:

```csharp
// Program.cs
builder.Services.AddSingleton(new BautaClient(builder.Configuration["Bauta:Url"]!, builder.Configuration["Bauta:AnonKey"]!));

app.MapGet("/todos", async (HttpContext http, BautaClient bauta) =>
{
    var token = http.Request.Headers.Authorization.ToString().Replace("Bearer ", "");
    using var db = bauta.WithAccessToken(token); // shares the HttpClient; queries run as that user
    return await db.From("todos").Select("id,title").GetAsync<Todo>();
});
```

To check the tokens yourself with `Microsoft.AspNetCore.Authentication.JwtBearer`, set up a signing key first (Authentication → Signing keys). Then validate with issuer `bauta`, audience `authenticated` and the public keys from `/auth/v1/.well-known/jwks.json`. Use the secret key only on the server, for admin calls.

## Blazor

Blazor Server works like ASP.NET Core. In Blazor WebAssembly, register the client with the publishable key and keep the session in the browser:

```csharp
public sealed class LocalStorageSession : ISessionStorage
{
    private readonly IJSRuntime _js;
    public LocalStorageSession(IJSRuntime js) => _js = js;
    public async Task<string?> ReadAsync(string key) => await _js.InvokeAsync<string?>("localStorage.getItem", key);
    public async Task WriteAsync(string key, string value) => await _js.InvokeVoidAsync("localStorage.setItem", key, value);
    public async Task DeleteAsync(string key) => await _js.InvokeVoidAsync("localStorage.removeItem", key);
}

builder.Services.AddSingleton(sp => new BautaClient(url, anonKey,
    new BautaOptions { SessionStorage = new LocalStorageSession(sp.GetRequiredService<IJSRuntime>()) }));
```

Realtime works in the browser too (`ClientWebSocket` is the browser's WebSocket there).

## Unity

Unity 2021.2 and later load the .NET Standard 2.1 build. Build it and its dependencies into a folder:

```bash
dotnet publish path/to/stopalava/clients/csharp/src/Bauta -c Release -f netstandard2.1 -o unity-plugins
```

Copy `Bauta.dll`, `System.Text.Json.dll`, `System.Text.Encodings.Web.dll`, `Microsoft.Bcl.AsyncInterfaces.dll` and `System.Runtime.CompilerServices.Unsafe.dll` into `Assets/Plugins`. If Unity reports one of the other DLLs in the folder as missing, copy it too. Leave out any DLL that another package in your project already provides.

```csharp
#nullable enable
using System.Threading.Tasks;
using Bauta;
using UnityEngine;

public class Todos : MonoBehaviour
{
    public static BautaClient Db = new BautaClient(BautaConfig.Url, BautaConfig.AnonKey,
        new BautaOptions { SessionStorage = new PlayerPrefsSession() });

    async void Start()
    {
        if (await Db.Auth.GetSessionAsync() == null) await Db.Auth.SignInAnonymouslyAsync();
        foreach (var t in await Db.From("todos").Select("id,title").GetAsync<Todo>()) Debug.Log(t.Title);
        // Registered on the main thread, so the callback may touch GameObjects.
        await Db.Realtime.SubscribeAsync("todos", c => Debug.Log("New: " + c.RecordAs<Todo>()?.Title), "INSERT");
    }

    void OnApplicationQuit() => Db.Dispose();
}

public class PlayerPrefsSession : ISessionStorage
{
    public Task<string?> ReadAsync(string key) => Task.FromResult(PlayerPrefs.HasKey(key) ? PlayerPrefs.GetString(key) : null);
    public Task WriteAsync(string key, string value) { PlayerPrefs.SetString(key, value); PlayerPrefs.Save(); return Task.CompletedTask; }
    public Task DeleteAsync(string key) { PlayerPrefs.DeleteKey(key); return Task.CompletedTask; }
}
```

With IL2CPP, keep your row classes from being stripped: add them, and `Bauta`, to `Assets/link.xml` (`<linker><assembly fullname="Bauta" preserve="all"/></linker>`), or read rows as `JsonElement` (`ExecuteAsync().Data`). WebGL builds can't use the client: Unity's WebGL player has no threads, `HttpClient` or `ClientWebSocket`. Use `UnityWebRequest` against the REST API there.

## Development

The tests start a real Bauta server, so they need Node and PostgreSQL like the main test suite:

```bash
cd clients/csharp/tests/Bauta.Tests && dotnet run
```

Run them against the .NET Standard build that Unity uses:

```bash
cd clients/csharp/tests/Bauta.Tests && dotnet run -p:BautaTarget=netstandard2.1
```
