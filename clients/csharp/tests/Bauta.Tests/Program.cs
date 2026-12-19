using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Bauta;

// Runs every test against a real Bauta server started from clients/test-server.ts.
// Exit code 0 when all pass. Run one test with: dotnet run -- <part of its name>
return await Tests.Run(args);

public sealed class Todo
{
    public int Id { get; set; }
    public string Title { get; set; } = "";
    public bool Done { get; set; }
    public int Priority { get; set; }
    public string[] Tags { get; set; } = Array.Empty<string>();
}

/// <summary>Posts callbacks onto one thread, like Unity's or a UI framework's main thread.</summary>
public sealed class MainThread : SynchronizationContext, IDisposable
{
    private readonly BlockingCollection<(SendOrPostCallback, object?)> _queue = new();
    private readonly Thread _thread;

    public MainThread()
    {
        _thread = new Thread(() =>
        {
            SetSynchronizationContext(this);
            foreach (var (cb, state) in _queue.GetConsumingEnumerable()) cb(state);
        }) { IsBackground = true, Name = "main" };
        _thread.Start();
    }

    public int ThreadId => _thread.ManagedThreadId;

    public override void Post(SendOrPostCallback d, object? state) => _queue.Add((d, state));

    public void Dispose() => _queue.CompleteAdding();
}

public static class Tests
{
    private const string PW = "correct horse battery staple";
    private static JsonElement _info;
    private static readonly HttpClient Plain = new();
    private static readonly Random Rng = new();

    private static string Url => _info.GetProperty("url").GetString()!;
    private static string AnonKey => _info.GetProperty("anon_key").GetString()!;
    private static string ServiceKey => _info.GetProperty("service_key").GetString()!;
    private static string Email() => $"cs-{Rng.Next()}@example.com";

    private static void Eq<T>(T expected, T actual, string what = "")
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual)) throw new Exception($"{what} expected <{expected}>, got <{actual}>");
    }

    private static void True(bool cond, string what)
    {
        if (!cond) throw new Exception("expected: " + what);
    }

    private static async Task<BautaException> Throws(Func<Task> f)
    {
        try
        {
            await f();
        }
        catch (BautaException e)
        {
            return e;
        }
        throw new Exception("expected a BautaException");
    }

    private static async Task<T> Within<T>(Task<T> t, int ms = 10_000)
    {
        if (await Task.WhenAny(t, Task.Delay(ms)) != t) throw new Exception("timed out");
        return await t;
    }

    private static async Task<JsonElement> Outbox(string kind) =>
        JsonDocument.Parse(await Plain.GetStringAsync(_info.GetProperty("outbox").GetString() + "/" + kind)).RootElement.Clone();

    public static async Task<int> Run(string[] args)
    {
        var root = AppContext.BaseDirectory;
        while (!File.Exists(Path.Combine(root, "clients", "test-server.ts"))) root = Path.GetDirectoryName(root) ?? throw new Exception("repository root not found");
        var psi = new ProcessStartInfo("npx", "tsx clients/test-server.ts bauta_test_csharp")
        {
            WorkingDirectory = root,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        using var server = Process.Start(psi)!;
        server.ErrorDataReceived += (_, _) => { };
        server.BeginErrorReadLine();
        _info = JsonDocument.Parse(await server.StandardOutput.ReadLineAsync() ?? throw new Exception("the test server did not start")).RootElement.Clone();

        var tests = new (string Name, Func<Task> Fn)[]
        {
            ("sign up, sign in, errors and claims", SignIn),
            ("phone code sign-in", PhoneCode),
            ("session storage, events and refresh", SessionStorage),
            ("anonymous, OAuth URL and admin API", AnonymousAndAdmin),
            ("queries, filters, count and typed rows", Queries),
            ("typed inserts, upsert, CSV and RPC", TypedWrites),
            ("a forwarded access token (ASP.NET Core)", Forwarded),
            ("storage", StorageTest),
            ("edge functions", Functions),
            ("realtime changes, broadcast and presence", Realtime),
            ("callbacks run on the registering thread (Unity, UI)", Context),
        };
        var failed = 0;
        var n = 0;
        foreach (var (name, fn) in tests)
        {
            if (args.Length > 0 && !name.Contains(args[0], StringComparison.OrdinalIgnoreCase)) continue;
            n++;
            var sw = Stopwatch.StartNew();
            try
            {
                await fn();
                Console.WriteLine($"ok {n} - {name} ({sw.ElapsedMilliseconds} ms)");
            }
            catch (Exception e)
            {
                failed++;
                Console.WriteLine($"not ok {n} - {name}\n  {e.GetType().Name}: {e.Message}\n{e.StackTrace}");
            }
        }
        Console.WriteLine($"# pass {n - failed}\n# fail {failed}");
        server.StandardInput.Close();
        if (!server.WaitForExit(30_000)) server.Kill(true);
        return failed == 0 ? 0 : 1;
    }

    private static async Task SignIn()
    {
        using var db = new BautaClient(Url, AnonKey);
        var addr = Email();
        var res = await db.Auth.SignUpAsync(email: addr, password: PW, data: new { plan = "free" });
        True(res.Session != null, "a session after sign-up");
        Eq(addr, res.User.Email, "user email");
        await db.Auth.SignOutAsync();
        True(await db.Auth.GetSessionAsync() == null, "signed out");

        var s = await db.Auth.SignInWithPasswordAsync(email: addr, password: PW);
        Eq(addr, s.User.Email);
        Eq("authenticated", s.Claims.GetProperty("role").GetString());
        Eq("free", (await db.Auth.GetUserAsync()).UserMetadata.GetProperty("plan").GetString());

        var e = await Throws(() => db.Auth.SignInWithPasswordAsync(email: addr, password: "wrong password 123"));
        Eq("invalid_credentials", e.Code);
        Eq(400, e.Status);
        True(e.RequestId != null, "a request id");
    }

    private static async Task PhoneCode()
    {
        using var db = new BautaClient(Url, AnonKey);
        var phone = "+1415555" + Rng.Next(10000).ToString("D4");
        await db.Auth.SignInWithOtpAsync(phone: phone);
        var sms = (await Outbox("sms")).EnumerateArray().Last(m => m.GetProperty("to").GetString() == phone);
        var code = Regex.Match(sms.GetProperty("body").GetString()!, @"\d{6}").Value;
        Eq(phone.TrimStart('+'), (await db.Auth.VerifyOtpAsync("sms", phone: phone, token: code)).User.Phone?.TrimStart('+'));
    }

    private static async Task SessionStorage()
    {
        var storage = new MemorySessionStorage();
        using var db = new BautaClient(Url, AnonKey, new BautaOptions { SessionStorage = storage });
        var events = new List<AuthEvent>();
        using var listener = db.Auth.OnAuthStateChange(c =>
        {
            lock (events) events.Add(c.Event);
        });
        await db.Auth.SignUpAsync(email: Email(), password: PW);
        True(storage.Data.ContainsKey("bauta.session"), "the session is stored");

        using var db2 = new BautaClient(Url, AnonKey, new BautaOptions { SessionStorage = storage });
        Eq(db.Auth.CurrentSession!.User.Id, (await db2.Auth.GetUserAsync()).Id, "restored user");

        var old = db.Auth.CurrentSession!.RefreshToken;
        db.Auth.CurrentSession!.ExpiresAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        await db.Auth.GetUserAsync();
        True(old != db.Auth.CurrentSession!.RefreshToken, "refreshed before the request");

        await db.Auth.UpdateUserAsync(data: new { theme = "dark" });
        Eq("dark", db.Auth.CurrentSession!.User.UserMetadata.GetProperty("theme").GetString());
        await db.Auth.SignOutAsync();
        lock (events)
            Eq("SignedIn,TokenRefreshed,UserUpdated,SignedOut", string.Join(",", events));
        True(!storage.Data.ContainsKey("bauta.session"), "the session is removed");
    }

    private static async Task AnonymousAndAdmin()
    {
        using (var db = new BautaClient(Url, AnonKey))
        {
            var s = await db.Auth.SignInAnonymouslyAsync();
            True(s.Claims.GetProperty("is_anonymous").GetBoolean(), "is_anonymous claim");
            True(s.User.IsAnonymous, "User.IsAnonymous");
            var u = await db.Auth.GetOAuthSignInUrlAsync("github", redirectTo: "myapp://callback");
            True(u.Contains("/auth/v1/authorize?provider=github") && u.Contains("code_challenge="), "a PKCE authorize URL");
            Eq("pkce_missing", (await Throws(() => new BautaClient(Url, AnonKey).Auth.ExchangeCodeForSessionAsync("x"))).Code);
        }

        using var admin = new BautaClient(Url, ServiceKey);
        var user = await admin.Auth.Admin.CreateUserAsync(new { email = Email(), password = PW, email_confirm = true });
        await admin.Auth.Admin.UpdateUserByIdAsync(user.Id, new { app_metadata = new { role = "editor" } });
        Eq("editor", (await admin.Auth.Admin.GetUserByIdAsync(user.Id)).AppMetadata.GetProperty("role").GetString());
        True((await admin.Auth.Admin.ListUsersAsync(perPage: 200)).Any(x => x.Id == user.Id), "listed");
        await admin.Auth.Admin.DeleteUserAsync(user.Id);
        Eq(404, (await Throws(() => admin.Auth.Admin.GetUserByIdAsync(user.Id))).Status);
    }

    private static async Task Queries()
    {
        using var db = new BautaClient(Url, AnonKey);
        await db.Auth.SignUpAsync(email: Email(), password: PW);
        var todos = db.From("todos");
        var rows = await todos.Insert(new object[]
        {
            new { title = "Write docs", priority = 2, tags = new[] { "work" } },
            new { title = "Buy milk", priority = 1, tags = new[] { "home", "shopping" } },
            new { title = "Ship (v1), \"quoted\"", priority = 3 },
        }).Select("id,title").ExecuteAsync();
        Eq(3, rows.Data.GetArrayLength(), "inserted");

        var res = await todos.Select("*", CountMethod.Exact).Gte("priority", 2).Order("priority", ascending: false).ExecuteAsync();
        Eq("3,2", string.Join(",", res.Rows<Todo>().Select(t => t.Priority)));
        Eq(2, res.Count);

        Eq("Write docs", (await todos.Select().ILike("title", "%DOCS%").SingleAsync<Todo>()).Title);
        Eq(2, (await todos.Select("id").In("title", new[] { "Buy milk", "Ship (v1), \"quoted\"" }).GetAsync<Todo>()).Count, "in");
        Eq("Buy milk", (await todos.Select().Contains("tags", new[] { "home" }).SingleAsync<Todo>()).Title);
        Eq(1, (await todos.Select("id").TextSearch("title", "milk").GetAsync<Todo>()).Count, "text search");
        True(await todos.Select("id").Eq("title", "nope").MaybeSingleAsync<Todo>() == null, "maybe single: none");
        Eq(2, (await todos.Select("id").Or("priority.eq.1,priority.eq.3").GetAsync<Todo>()).Count, "or");
        Eq(2, (await todos.Select("id").Not("priority", "eq", 1).GetAsync<Todo>()).Count, "not");
        Eq(2, (await todos.Select("id").Order("id").Range(0, 1).GetAsync<Todo>()).Count, "range");
        Eq(1, (await todos.Select("id").Eq("done", false).Eq("priority", 1).GetAsync<Todo>()).Count, "bool filter");
        Eq(1, (await todos.Select("id").Match(new Dictionary<string, object?> { ["priority"] = 2, ["done"] = false }).GetAsync<Todo>()).Count, "match");

        var updated = await todos.Update(new { done = true }).Eq("priority", 1).Select().GetAsync<Todo>();
        True(updated.Single().Done, "updated");
        await todos.Delete().Eq("done", true).ExecuteAsync();
        Eq(2, (await todos.Select("id").GetAsync<Todo>()).Count, "after delete");
        Eq("not_single", (await Throws(() => todos.Select("id").SingleAsync<Todo>())).Code);
    }

    private static async Task TypedWrites()
    {
        using var db = new BautaClient(Url, AnonKey);
        await db.Auth.SignUpAsync(email: Email(), password: PW);
        var todos = db.From("todos");
        var created = await todos.Insert(new Dictionary<string, object?> { ["title"] = "Typed", ["priority"] = 5, ["tags"] = new[] { "a" } })
            .Select().SingleAsync<Todo>();
        Eq("Typed", created.Title);
        created.Title = "Typed, upserted";
        created.Done = true;
        var up = await todos.Upsert(new { id = created.Id, title = created.Title, done = true, priority = 5 }, onConflict: "id").Select().SingleAsync<Todo>();
        Eq("Typed, upserted", up.Title);
        Eq(1, (await todos.Select("id").Eq("id", created.Id).GetAsync<Todo>()).Count, "upsert kept one row");
        var csv = await todos.Select("title,priority").Eq("id", created.Id).Csv().ExecuteAsync();
        Eq("title,priority\n\"Typed, upserted\",5", csv.Data.GetString()!.Trim().Replace("\r", ""));
        Eq(5, await db.RpcAsync<int>("add", new { a = 2, b = 3 }));
        Eq(7, (await db.RpcAsync("add", new Dictionary<string, object?> { ["a"] = 3, ["b"] = 4 })).GetInt32());
    }

    private static async Task Forwarded()
    {
        // An ASP.NET Core API receives the user's bearer token and queries as that user.
        using var app = new BautaClient(Url, AnonKey);
        using var browser = new BautaClient(Url, AnonKey);
        var session = await browser.Auth.SignUpAsync(email: Email(), password: PW);
        await browser.From("todos").Insert(new { title = "mine" }).ExecuteAsync();
        using var asUser = app.WithAccessToken(session.Session!.AccessToken);
        Eq("mine", (await asUser.From("todos").Select("title").SingleAsync<Todo>()).Title);
        Eq(403, (await Throws(() => app.From("todos").Select("id").GetAsync<Todo>())).Status, "anon has no grant on todos");
        var refused = await Throws(() => asUser.Auth.Admin.GetUserByIdAsync(session.User.Id));
        True(refused.Status == 401 || refused.Status == 403, "admin calls are refused for a user token");
    }

    private static async Task StorageTest()
    {
        using var admin = new BautaClient(Url, ServiceKey);
        await admin.Storage.CreateBucketAsync("cs-files", isPublic: true);
        var b = admin.Storage.From("cs-files");
        await b.UploadAsync("docs/hello world.txt", Encoding.UTF8.GetBytes("hi there"), "text/plain");
        Eq("hi there", Encoding.UTF8.GetString(await b.DownloadAsync("docs/hello world.txt")));
        Eq("docs/hello world.txt", string.Join(",", (await b.ListAsync("docs/")).EnumerateArray().Select(x => x.GetProperty("name").GetString())));
        True(await b.ExistsAsync("docs/hello world.txt") && !await b.ExistsAsync("docs/nope.txt"), "exists");
        await b.CopyAsync("docs/hello world.txt", "docs/copy.txt");
        await b.MoveAsync("docs/copy.txt", "archive/copy.txt");
        var ms = new MemoryStream();
        await b.DownloadToAsync("archive/copy.txt", ms);
        Eq("hi there", Encoding.UTF8.GetString(ms.ToArray()));
        Eq("hi there", await Plain.GetStringAsync(await b.CreateSignedUrlAsync("docs/hello world.txt", 60)));
        Eq("hi there", await Plain.GetStringAsync(b.GetPublicUrl("docs/hello world.txt")));
        using (var stream = new MemoryStream(Encoding.UTF8.GetBytes("from a stream")))
            await b.UploadAsync("docs/stream.txt", stream, "text/plain");
        Eq("from a stream", Encoding.UTF8.GetString(await b.DownloadAsync("docs/stream.txt")));
        var upload = await b.CreateSignedUploadUrlAsync("uploads/u.txt");
        await b.UploadToSignedUrlAsync("uploads/u.txt", upload.Token, Encoding.UTF8.GetBytes("via signed url"), "text/plain");
        Eq("via signed url", Encoding.UTF8.GetString(await b.DownloadAsync("uploads/u.txt")));
        await b.RemoveAsync(new[] { "docs/hello world.txt", "archive/copy.txt", "uploads/u.txt", "docs/stream.txt" });
        Eq(0, (await b.ListAsync()).GetArrayLength(), "empty");
        await admin.Storage.DeleteBucketAsync("cs-files");
    }

    private static async Task Functions()
    {
        if (!_info.GetProperty("functions").GetBoolean())
        {
            Console.WriteLine("  (skipped: Deno is not installed)");
            return;
        }
        using var db = new BautaClient(Url, AnonKey);
        await db.Auth.SignInAnonymouslyAsync();
        var o = await db.Functions.InvokeJsonAsync("echo", new { x = 1 });
        Eq("POST", o.GetProperty("method").GetString());
        Eq(1, o.GetProperty("body").GetProperty("x").GetInt32());
        True(o.GetProperty("auth").GetBoolean(), "sent the user token");
        var sb = new StringBuilder();
        await foreach (var chunk in db.Functions.StreamAsync("echo", new { y = 2 })) sb.Append(Encoding.UTF8.GetString(chunk));
        True(sb.ToString().Contains("\"y\":2"), "streamed");
    }

    private static async Task Realtime()
    {
        using var db = new BautaClient(Url, AnonKey);
        await db.Auth.SignUpAsync(email: Email(), password: PW);
        var change = new TaskCompletionSource<RealtimeChange>();
        var sub = await db.Realtime.SubscribeAsync("todos", c => change.TrySetResult(c), "INSERT");
        Eq(RealtimeStatus.Open, db.Realtime.Status);
        await db.From("todos").Insert(new { title = "live!" }).ExecuteAsync();
        var c = await Within(change.Task);
        Eq("INSERT", c.Event);
        Eq("live!", c.RecordAs<Todo>()!.Title);
        await sub.UnsubscribeAsync();

        var heard = new TaskCompletionSource<BroadcastMessage>();
        var synced = new TaskCompletionSource<bool>();
        var room = db.Channel("room:csharp", broadcastSelf: true, broadcastAck: true);
        room.OnBroadcast("hello", m => heard.TrySetResult(m));
        room.OnPresence(PresenceEvent.Sync, _ =>
        {
            if (room.PresenceState().Count > 0) synced.TrySetResult(true);
        });
        Eq(ChannelStatus.Subscribed, await room.SubscribeAsync());
        True(await room.TrackAsync(new { name = "Ada" }), "tracked");
        await Within(synced.Task);
        Eq("Ada", room.PresenceState().Values.First().First().GetProperty("name").GetString());
        True(await room.SendAsync("hello", new { text = "hi" }), "acknowledged");
        Eq("hi", (await Within(heard.Task)).Payload.GetProperty("text").GetString());

        // An administrator drops the connection: it reconnects, joins again and tracks again by itself.
        var statuses = new List<ChannelStatus>();
        var rejoined = new TaskCompletionSource<bool>();
        var again = db.Channel("room:csharp-2", broadcastSelf: true, broadcastAck: true);
        await again.SubscribeAsync((st, _) =>
        {
            lock (statuses) statuses.Add(st);
            if (st == ChannelStatus.Subscribed && statuses.Count > 1) rejoined.TrySetResult(true);
        });
        var list = new HttpRequestMessage(HttpMethod.Get, Url + "/admin/v1/realtime/connections");
        list.Headers.Add("apikey", ServiceKey);
        var conns = JsonDocument.Parse(await (await Plain.SendAsync(list)).Content.ReadAsStringAsync()).RootElement;
        var id = conns.EnumerateArray()
            .First(x => x.GetProperty("channels").EnumerateArray().Any(ch => ch.GetProperty("topic").GetString() == "room:csharp-2"))
            .GetProperty("id").GetString();
        var drop = new HttpRequestMessage(HttpMethod.Delete, Url + "/admin/v1/realtime/connections/" + id);
        drop.Headers.Add("apikey", ServiceKey);
        True((await Plain.SendAsync(drop)).IsSuccessStatusCode, "dropped the connection");
        await Within(rejoined.Task, 15_000);
        lock (statuses) Eq("Subscribed,Closed,Subscribed", string.Join(",", statuses));
        var after = new TaskCompletionSource<BroadcastMessage>();
        again.OnBroadcast("*", m => after.TrySetResult(m));
        True(await again.SendAsync("after", new { n = 1 }), "send after reconnect");
        Eq("after", (await Within(after.Task)).Event);
        Eq("Ada", room.PresenceState().Values.FirstOrDefault()?.FirstOrDefault().Str("name") ?? (await Within(ReSynced(room))), "tracked again");
        await room.UnsubscribeAsync();
        await again.UnsubscribeAsync();
        Eq(RealtimeStatus.Closed, db.Realtime.Status, "closed when nothing is subscribed");
    }

    private static string? Str(this JsonElement e, string key) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(key, out var v) ? v.GetString() : null;

    private static Task<string> ReSynced(RealtimeChannel room)
    {
        var t = new TaskCompletionSource<string>();
        room.OnPresence(PresenceEvent.Sync, _ =>
        {
            var name = room.PresenceState().Values.FirstOrDefault()?.FirstOrDefault().Str("name");
            if (name != null) t.TrySetResult(name);
        });
        return t.Task;
    }

    private static async Task Context()
    {
        using var main = new MainThread();
        using var db = new BautaClient(Url, AnonKey);
        var ran = new TaskCompletionSource<int>();
        var authRan = new TaskCompletionSource<int>();
        var registered = new TaskCompletionSource<Task<RealtimeSubscription>>();
        main.Post(_ =>
        {
            db.Auth.OnAuthStateChange(_ => authRan.TrySetResult(Environment.CurrentManagedThreadId));
            registered.SetResult(Task.Run(async () =>
            {
                await db.Auth.SignUpAsync(email: Email(), password: PW);
                return await db.Realtime.SubscribeAsync("todos", _ => ran.TrySetResult(Environment.CurrentManagedThreadId));
            }));
        }, null);
        await Within(authRan.Task);
        Eq(main.ThreadId, await authRan.Task, "auth event thread");
        // Subscribed from a pool thread (no context): runs on a pool thread.
        var sub = await await registered.Task;
        await db.From("todos").Insert(new { title = "ctx" }).ExecuteAsync();
        True(await Within(ran.Task) != main.ThreadId, "no context: not the main thread");
        await sub.UnsubscribeAsync();

        // Subscribed on the main thread: runs on the main thread.
        var onMain = new TaskCompletionSource<int>();
        var subscribed = new TaskCompletionSource<RealtimeSubscription>();
        main.Post(async _ => subscribed.SetResult(await db.Realtime.SubscribeAsync("todos", _ => onMain.TrySetResult(Environment.CurrentManagedThreadId))), null);
        var sub2 = await Within(subscribed.Task);
        await db.From("todos").Insert(new { title = "ctx 2" }).ExecuteAsync();
        Eq(main.ThreadId, await Within(onMain.Task), "change callback thread");
        await sub2.UnsubscribeAsync();
    }
}
