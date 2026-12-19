using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>The state of the realtime connection.</summary>
    public enum RealtimeStatus
    {
        /// <summary>Opening the WebSocket.</summary>
        Connecting,
        /// <summary>Connected.</summary>
        Open,
        /// <summary>Not connected (it reconnects by itself while anything is subscribed).</summary>
        Closed,
    }

    /// <summary>The state of a channel.</summary>
    public enum ChannelStatus
    {
        /// <summary>Joined.</summary>
        Subscribed,
        /// <summary>The join was refused (e.g. by a policy on a private channel).</summary>
        ChannelError,
        /// <summary>Left, or the connection dropped (it rejoins on reconnect).</summary>
        Closed,
    }

    /// <summary>Presence events.</summary>
    public enum PresenceEvent
    {
        /// <summary>The presence state changed (read it with PresenceState()).</summary>
        Sync,
        /// <summary>Someone started tracking.</summary>
        Join,
        /// <summary>Someone left or untracked.</summary>
        Leave,
    }

    /// <summary>A row change.</summary>
    public sealed class RealtimeChange
    {
        internal RealtimeChange(JsonElement msg)
        {
            Raw = msg;
            Table = msg.Str("table") ?? "";
            Event = msg.Str("event") ?? "";
            Record = msg.Prop("record");
            Old = msg.Prop("old");
        }

        /// <summary>The table, e.g. <c>public.todos</c> or <c>todos</c>.</summary>
        public string Table { get; }

        /// <summary>INSERT, UPDATE or DELETE.</summary>
        public string Event { get; }

        /// <summary>The new row (INSERT, UPDATE), as the subscriber may see it.</summary>
        public JsonElement Record { get; }

        /// <summary>The deleted row's primary key (DELETE).</summary>
        public JsonElement Old { get; }

        /// <summary>The whole message.</summary>
        public JsonElement Raw { get; }

        /// <summary>The new row as your class.</summary>
        public T? RecordAs<T>() => Record.ValueKind == JsonValueKind.Object ? Record.Deserialize<T>(BautaJson.Options) : default;
    }

    /// <summary>A Broadcast message.</summary>
    public sealed class BroadcastMessage
    {
        internal BroadcastMessage(string @event, JsonElement payload)
        {
            Event = @event;
            Payload = payload;
        }

        /// <summary>The event name.</summary>
        public string Event { get; }

        /// <summary>What was sent.</summary>
        public JsonElement Payload { get; }

        /// <summary>The payload as your class.</summary>
        public T? PayloadAs<T>() => Payload.ValueKind == JsonValueKind.Undefined ? default : Payload.Deserialize<T>(BautaJson.Options);
    }

    /// <summary>A presence change.</summary>
    public sealed class PresenceChange
    {
        internal PresenceChange(PresenceEvent e, string? key, IReadOnlyList<JsonElement> joined, IReadOnlyList<JsonElement> left)
        {
            Event = e;
            Key = key;
            NewPresences = joined;
            LeftPresences = left;
        }

        /// <summary>Sync, Join or Leave.</summary>
        public PresenceEvent Event { get; }

        /// <summary>The presence key that joined or left (null for Sync).</summary>
        public string? Key { get; }

        /// <summary>The states that joined.</summary>
        public IReadOnlyList<JsonElement> NewPresences { get; }

        /// <summary>The states that left.</summary>
        public IReadOnlyList<JsonElement> LeftPresences { get; }
    }

    /// <summary>A row-change subscription. Dispose it (or call UnsubscribeAsync) to stop.</summary>
    public sealed class RealtimeSubscription : IDisposable
    {
        private readonly RealtimeClient _rt;
        private readonly string _id;
        private int _done;

        internal RealtimeSubscription(RealtimeClient rt, string id)
        {
            _rt = rt;
            _id = id;
        }

        /// <summary>Stop receiving changes.</summary>
        public Task UnsubscribeAsync() => Interlocked.Exchange(ref _done, 1) == 0 ? _rt.UnsubscribeAsync(_id) : Task.CompletedTask;

        /// <summary>Stop receiving changes (without waiting).</summary>
        public void Dispose() => _ = UnsubscribeAsync();
    }

    internal static class Callbacks
    {
        /// <summary>Run on the context captured at registration, so a Unity, WPF or MAUI callback runs on the main thread.</summary>
        public static void Run(SynchronizationContext? ctx, Action action)
        {
            void Safe()
            {
                try
                {
                    action();
                }
                catch (Exception)
                {
                    // a failing callback must not kill the connection
                }
            }

            if (ctx != null) ctx.Post(_ => Safe(), null);
            else Safe();
        }
    }

    /// <summary>
    /// One WebSocket for database change feeds and Broadcast/Presence channels. It connects on first use,
    /// reconnects with exponential backoff (and a fresh access token), and subscribes everything again.
    /// Callbacks run on the SynchronizationContext that was current when you registered them; without one,
    /// on a thread-pool thread.
    /// </summary>
    public sealed class RealtimeClient : IDisposable
    {
        private sealed class Sub
        {
            public Sub(string id, string table, string @event, IDictionary<string, string>? filter, Action<RealtimeChange> callback)
            {
                Id = id;
                Table = table;
                Event = @event;
                Filter = filter == null ? null : new Dictionary<string, string>(filter);
                Callback = callback;
                Context = SynchronizationContext.Current;
            }

            public string Id { get; }
            public string Table { get; }
            public string Event { get; }
            public Dictionary<string, string>? Filter { get; }
            public Action<RealtimeChange> Callback { get; }
            public SynchronizationContext? Context { get; }

            public Dictionary<string, object?> Message() =>
                BautaJson.Obj(("type", "subscribe"), ("id", Id), ("table", Table), ("events", new[] { Event }), ("filter", Filter));
        }

        private readonly Http _http;
        private readonly ConcurrentDictionary<string, Sub> _subs = new ConcurrentDictionary<string, Sub>();
        private readonly ConcurrentDictionary<string, RealtimeChannel> _channels = new ConcurrentDictionary<string, RealtimeChannel>();
        private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> _pending =
            new ConcurrentDictionary<string, TaskCompletionSource<JsonElement>>();
        private readonly SemaphoreSlim _connectLock = new SemaphoreSlim(1, 1);
        private readonly SemaphoreSlim _sendLock = new SemaphoreSlim(1, 1);
        private readonly CancellationTokenSource _lifetime = new CancellationTokenSource();
        private readonly object _gate = new object();
        private ClientWebSocket? _ws;
        private int _seq;
        private int _attempt;
        private int _reconnecting;
        private volatile bool _closedByUser;
        private volatile RealtimeStatus _status = RealtimeStatus.Closed;

        internal RealtimeClient(Http http) => _http = http;

        /// <summary>The connection state.</summary>
        public RealtimeStatus Status => _status;

        /// <summary>Raised when the connection state changes (on a background thread).</summary>
        public event Action<RealtimeStatus>? StatusChanged;

        /// <summary>How long to wait for the server to answer a join, subscribe or acknowledged send.</summary>
        public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(10);

        private void SetStatus(RealtimeStatus s)
        {
            if (_status == s) return;
            _status = s;
            try
            {
                StatusChanged?.Invoke(s);
            }
            catch (Exception)
            {
                // ignore listener failures
            }
        }

        internal string NextId() => "k" + Interlocked.Increment(ref _seq).ToString(System.Globalization.CultureInfo.InvariantCulture);

        /// <summary>
        /// Call <paramref name="callback"/> for row changes the user may see (row-level security applies).
        /// <paramref name="event"/>: *, INSERT, UPDATE or DELETE. <paramref name="filter"/> uses REST syntax,
        /// e.g. <c>{ ["room"] = "eq.general" }</c>.
        /// </summary>
        public async Task<RealtimeSubscription> SubscribeAsync(string table, Action<RealtimeChange> callback, string @event = "*",
            IDictionary<string, string>? filter = null, CancellationToken ct = default)
        {
            var sub = new Sub(NextId(), table, @event, filter, callback);
            _subs[sub.Id] = sub;
            var reply = await RequestAsync(sub.Message(), ct).ConfigureAwait(false);
            if (reply.Str("type") == "error")
            {
                _subs.TryRemove(sub.Id, out _);
                MaybeDisconnect();
                throw new BautaException("Realtime subscribe failed: " + (reply.Str("message") ?? "error"), 400, reply.Str("code") ?? "subscribe_failed");
            }
            return new RealtimeSubscription(this, sub.Id);
        }

        internal async Task UnsubscribeAsync(string id)
        {
            if (!_subs.TryRemove(id, out _)) return;
            await SendAsync(BautaJson.Obj(("type", "unsubscribe"), ("id", id))).ConfigureAwait(false);
            MaybeDisconnect();
        }

        /// <summary>
        /// A Broadcast/Presence channel; join it with <see cref="RealtimeChannel.SubscribeAsync"/>.
        /// <paramref name="isPrivate"/> channels are authorized by policies on realtime.messages.
        /// </summary>
        public RealtimeChannel Channel(string topic, bool isPrivate = false, bool broadcastSelf = false, bool broadcastAck = false, string? presenceKey = null) =>
            _channels.GetOrAdd(topic, t => new RealtimeChannel(this, t, isPrivate, broadcastSelf, broadcastAck, presenceKey));

        /// <summary>Close the connection (subscriptions are kept and resume on the next subscribe).</summary>
        public void Disconnect()
        {
            _closedByUser = true;
            ClientWebSocket? ws;
            lock (_gate)
            {
                ws = _ws;
                _ws = null;
            }
            if (ws != null) _ = CloseQuietly(ws);
            foreach (var ch in _channels.Values) ch.MarkDisconnected();
            SetStatus(RealtimeStatus.Closed);
        }

        /// <summary>Stop for good.</summary>
        public void Dispose()
        {
            Disconnect();
            _lifetime.Cancel();
        }

        private static async Task CloseQuietly(ClientWebSocket ws)
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, null, cts.Token).ConfigureAwait(false);
            }
            catch (Exception)
            {
                ws.Abort();
            }
            finally
            {
                ws.Dispose();
            }
        }

        // ------------------------------------------------------------------ internals

        internal async Task SendAsync(object msg)
        {
            var ws = _ws;
            if (ws == null || _status != RealtimeStatus.Open) return;
            var bytes = BautaJson.Bytes(msg);
            await _sendLock.WaitAsync().ConfigureAwait(false);
            try
            {
                await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception)
            {
                // the receive loop notices the broken connection
            }
            finally
            {
                _sendLock.Release();
            }
        }

        private static JsonElement Error(string id, string message) =>
            BautaJson.ToElement(BautaJson.Obj(("type", "error"), ("id", id), ("message", message)));

        /// <summary>Send a message and wait for the reply that carries the same id.</summary>
        internal async Task<JsonElement> RequestAsync(Dictionary<string, object?> msg, CancellationToken ct = default)
        {
            await EnsureConnectedAsync(ct).ConfigureAwait(false);
            var id = msg.TryGetValue("id", out var v) && v is string s ? s : NextId();
            msg["id"] = id;
            var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
            _pending[id] = tcs;
            await SendAsync(msg).ConfigureAwait(false);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(Timeout);
            var done = await Task.WhenAny(tcs.Task, Task.Delay(System.Threading.Timeout.Infinite, timeout.Token)).ConfigureAwait(false);
            if (done == tcs.Task) return await tcs.Task.ConfigureAwait(false);
            _pending.TryRemove(id, out _);
            ct.ThrowIfCancellationRequested();
            return Error(id, "timeout");
        }

        private async Task EnsureConnectedAsync(CancellationToken ct)
        {
            _closedByUser = false;
            if (_status == RealtimeStatus.Open) return;
            await _connectLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (_status == RealtimeStatus.Open) return;
                await ConnectOnceAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                _connectLock.Release();
            }
        }

        private async Task ConnectOnceAsync(CancellationToken ct)
        {
            SetStatus(RealtimeStatus.Connecting);
            var q = new List<(string, string)> { ("apikey", _http.ApiKey) };
            var token = _http.TokenSource == null ? null : await _http.TokenSource(ct).ConfigureAwait(false);
            if (token != null) q.Add(("access_token", token));
            var url = _http.Url("/realtime/v1/websocket", q);
            url = "ws" + url.Substring(4);
            var ws = new ClientWebSocket();
            try
            {
                ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
            }
            catch (PlatformNotSupportedException)
            {
                // the browser's WebSocket (Blazor WebAssembly) keeps itself alive
            }
            try
            {
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token);
                cts.CancelAfter(Timeout);
                await ws.ConnectAsync(new Uri(url), cts.Token).ConfigureAwait(false);
            }
            catch (Exception e)
            {
                ws.Dispose();
                SetStatus(RealtimeStatus.Closed);
                if (ct.IsCancellationRequested) throw;
                throw new BautaException("Could not connect to Bauta Realtime: " + e.Message, 0, "realtime_unavailable", null, e);
            }
            lock (_gate) _ws = ws;
            _attempt = 0;
            SetStatus(RealtimeStatus.Open);
            _ = Task.Run(() => ReceiveLoop(ws));
            foreach (var sub in _subs.Values) _ = SendAsync(sub.Message());
            foreach (var ch in _channels.Values) _ = Task.Run(() => ch.RejoinAsync());
        }

        private async Task ReceiveLoop(ClientWebSocket ws)
        {
            var buf = new byte[16 * 1024];
            using var ms = new MemoryStream();
            int? closeCode = null;
            try
            {
                while (ws.State == WebSocketState.Open)
                {
                    var r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None).ConfigureAwait(false);
                    if (r.MessageType == WebSocketMessageType.Close)
                    {
                        closeCode = (int?)r.CloseStatus;
                        break;
                    }
                    ms.Write(buf, 0, r.Count);
                    if (!r.EndOfMessage) continue;
                    if (r.MessageType == WebSocketMessageType.Text) Dispatch(Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length));
                    ms.SetLength(0);
                }
            }
            catch (Exception)
            {
                // connection lost
            }
            OnDown(ws, closeCode);
        }

        private void OnDown(ClientWebSocket ws, int? closeCode)
        {
            lock (_gate)
            {
                if (!ReferenceEquals(_ws, ws)) return;
                _ws = null;
            }
            _ = CloseQuietly(ws);
            SetStatus(RealtimeStatus.Closed);
            foreach (var ch in _channels.Values) ch.MarkDisconnected();
            foreach (var id in _pending.Keys.ToList())
                if (_pending.TryRemove(id, out var p)) p.TrySetResult(Error(id, "disconnected"));
            if (_closedByUser || (_subs.IsEmpty && _channels.IsEmpty)) return;
            _ = ReconnectLoop(closeCode == 4001);
        }

        private async Task ReconnectLoop(bool tokenExpired)
        {
            if (Interlocked.Exchange(ref _reconnecting, 1) == 1) return;
            try
            {
                while (!_closedByUser && !_lifetime.IsCancellationRequested && !(_subs.IsEmpty && _channels.IsEmpty))
                {
                    // An expired token (4001) reconnects at once with a fresh one; other drops back off up to 30 s.
                    var delay = tokenExpired && _attempt == 0 ? 100 : (int)Math.Min(30_000, 500 * Math.Pow(2, _attempt));
                    _attempt++;
                    try
                    {
                        await Task.Delay(delay, _lifetime.Token).ConfigureAwait(false);
                        await EnsureConnectedAsync(_lifetime.Token).ConfigureAwait(false);
                        return;
                    }
                    catch (OperationCanceledException)
                    {
                        return;
                    }
                    catch (Exception)
                    {
                        // try again
                    }
                }
            }
            finally
            {
                Interlocked.Exchange(ref _reconnecting, 0);
            }
        }

        private void Dispatch(string text)
        {
            JsonElement msg;
            try
            {
                msg = BautaJson.Parse(text);
            }
            catch (JsonException)
            {
                return;
            }
            var id = msg.Str("id");
            if (id != null && _pending.TryRemove(id, out var p)) p.TrySetResult(msg);
            var type = msg.Str("type");
            if (type == "change")
            {
                if (id != null && _subs.TryGetValue(id, out var sub))
                {
                    var change = new RealtimeChange(msg);
                    Callbacks.Run(sub.Context, () => sub.Callback(change));
                }
                return;
            }
            var topic = msg.Str("topic");
            if (topic != null && _channels.TryGetValue(topic, out var ch)) ch.Handle(msg);
        }

        internal void RemoveChannel(string topic)
        {
            _channels.TryRemove(topic, out _);
            MaybeDisconnect();
        }

        private void MaybeDisconnect()
        {
            if (_subs.IsEmpty && _channels.IsEmpty) Disconnect();
        }
    }

    /// <summary>Broadcast messages and shared presence state between clients.</summary>
    public sealed class RealtimeChannel
    {
        private readonly RealtimeClient _rt;
        private readonly bool _ack;
        private readonly Dictionary<string, object?> _config;
        private readonly List<(string Event, Action<BroadcastMessage> Callback, SynchronizationContext? Context)> _broadcast =
            new List<(string, Action<BroadcastMessage>, SynchronizationContext?)>();
        private readonly List<(PresenceEvent Event, Action<PresenceChange> Callback, SynchronizationContext? Context)> _presence =
            new List<(PresenceEvent, Action<PresenceChange>, SynchronizationContext?)>();
        private readonly Dictionary<string, List<JsonElement>> _state = new Dictionary<string, List<JsonElement>>();
        private Action<ChannelStatus, string?>? _statusCallback;
        private SynchronizationContext? _statusContext;
        private object? _tracked;
        private volatile bool _joined;
        private volatile bool _wanted;

        internal RealtimeChannel(RealtimeClient rt, string topic, bool isPrivate, bool self, bool ack, string? presenceKey)
        {
            _rt = rt;
            Topic = topic;
            _ack = ack;
            _config = new Dictionary<string, object?>
            {
                ["private"] = isPrivate,
                ["broadcast"] = new Dictionary<string, object?> { ["self"] = self, ["ack"] = ack },
                ["presence"] = presenceKey == null ? new Dictionary<string, object?>() : new Dictionary<string, object?> { ["key"] = presenceKey },
            };
        }

        /// <summary>The channel name.</summary>
        public string Topic { get; }

        /// <summary>True while joined.</summary>
        public bool IsJoined => _joined;

        /// <summary>Receive Broadcast messages; <paramref name="event"/> "*" receives every event.</summary>
        public RealtimeChannel OnBroadcast(string @event, Action<BroadcastMessage> callback)
        {
            lock (_broadcast) _broadcast.Add((@event, callback, SynchronizationContext.Current));
            return this;
        }

        /// <summary>Receive presence changes.</summary>
        public RealtimeChannel OnPresence(PresenceEvent @event, Action<PresenceChange> callback)
        {
            lock (_presence) _presence.Add((@event, callback, SynchronizationContext.Current));
            return this;
        }

        /// <summary>Join the channel. Returns Subscribed, or ChannelError (e.g. refused by a policy on a private channel).</summary>
        public Task<ChannelStatus> SubscribeAsync(Action<ChannelStatus, string?>? onStatus = null)
        {
            _statusCallback = onStatus;
            _statusContext = SynchronizationContext.Current;
            _wanted = true;
            return RejoinAsync();
        }

        private void Status(ChannelStatus s, string? message)
        {
            var cb = _statusCallback;
            if (cb != null) Callbacks.Run(_statusContext, () => cb(s, message));
        }

        internal async Task<ChannelStatus> RejoinAsync()
        {
            if (!_wanted) return ChannelStatus.Closed;
            JsonElement reply;
            try
            {
                reply = await _rt.RequestAsync(BautaJson.Obj(("type", "join"), ("topic", Topic), ("config", _config))).ConfigureAwait(false);
            }
            catch (BautaException e)
            {
                Status(ChannelStatus.ChannelError, e.Message);
                return ChannelStatus.ChannelError;
            }
            if (reply.Str("type") != "joined")
            {
                Status(ChannelStatus.ChannelError, reply.Str("message"));
                return ChannelStatus.ChannelError;
            }
            _joined = true;
            var tracked = _tracked;
            if (tracked != null) await TrackAsync(tracked).ConfigureAwait(false);
            Status(ChannelStatus.Subscribed, null);
            return ChannelStatus.Subscribed;
        }

        internal void MarkDisconnected()
        {
            if (_joined) Status(ChannelStatus.Closed, null);
            _joined = false;
            lock (_state) _state.Clear();
        }

        /// <summary>Send to everyone on the channel. With broadcastAck, waits for the server to confirm.</summary>
        public async Task<bool> SendAsync(string @event, object? payload = null)
        {
            if (!_joined) return false;
            var msg = BautaJson.Obj(("type", "broadcast"), ("topic", Topic), ("event", @event), ("payload", payload ?? new Dictionary<string, object?>()));
            if (_ack) return (await _rt.RequestAsync(msg).ConfigureAwait(false)).Str("type") == "ack";
            await _rt.SendAsync(msg).ConfigureAwait(false);
            return true;
        }

        /// <summary>Share this client's state (any object) with the channel; it is shared again after a reconnect.</summary>
        public async Task<bool> TrackAsync(object presence)
        {
            _tracked = presence;
            if (!_joined) return true;
            var reply = await _rt.RequestAsync(BautaJson.Obj(("type", "presence"), ("topic", Topic), ("event", "track"), ("payload", presence)))
                .ConfigureAwait(false);
            return reply.Str("type") == "ack";
        }

        /// <summary>Stop sharing this client's state.</summary>
        public async Task<bool> UntrackAsync()
        {
            _tracked = null;
            if (!_joined) return true;
            var reply = await _rt.RequestAsync(BautaJson.Obj(("type", "presence"), ("topic", Topic), ("event", "untrack"))).ConfigureAwait(false);
            return reply.Str("type") == "ack";
        }

        /// <summary>Everyone's presence state, by key.</summary>
        public Dictionary<string, List<JsonElement>> PresenceState()
        {
            lock (_state) return _state.ToDictionary(kv => kv.Key, kv => new List<JsonElement>(kv.Value));
        }

        /// <summary>Leave the channel.</summary>
        public async Task UnsubscribeAsync()
        {
            _wanted = false;
            if (_joined) await _rt.RequestAsync(BautaJson.Obj(("type", "leave"), ("topic", Topic))).ConfigureAwait(false);
            _joined = false;
            Status(ChannelStatus.Closed, null);
            _rt.RemoveChannel(Topic);
        }

        private static Dictionary<string, List<JsonElement>> Metas(JsonElement raw)
        {
            var d = new Dictionary<string, List<JsonElement>>();
            if (raw.ValueKind != JsonValueKind.Object) return d;
            foreach (var p in raw.EnumerateObject())
                d[p.Name] = p.Value.ValueKind == JsonValueKind.Array ? p.Value.EnumerateArray().ToList() : new List<JsonElement>();
            return d;
        }

        private void Emit(PresenceChange change)
        {
            (PresenceEvent Event, Action<PresenceChange> Callback, SynchronizationContext? Context)[] hs;
            lock (_presence) hs = _presence.ToArray();
            foreach (var h in hs)
                if (h.Event == change.Event) Callbacks.Run(h.Context, () => h.Callback(change));
        }

        private static readonly IReadOnlyList<JsonElement> None = Array.Empty<JsonElement>();

        internal void Handle(JsonElement msg)
        {
            switch (msg.Str("type"))
            {
                case "broadcast":
                {
                    var m = new BroadcastMessage(msg.Str("event") ?? "", msg.Prop("payload"));
                    (string Event, Action<BroadcastMessage> Callback, SynchronizationContext? Context)[] hs;
                    lock (_broadcast) hs = _broadcast.ToArray();
                    foreach (var h in hs)
                        if (h.Event == "*" || h.Event == m.Event) Callbacks.Run(h.Context, () => h.Callback(m));
                    break;
                }
                case "presence_state":
                    lock (_state)
                    {
                        _state.Clear();
                        foreach (var kv in Metas(msg.Prop("state"))) _state[kv.Key] = kv.Value;
                    }
                    Emit(new PresenceChange(PresenceEvent.Sync, null, None, None));
                    break;
                case "presence_diff":
                {
                    var changes = new List<PresenceChange>();
                    lock (_state)
                    {
                        foreach (var kv in Metas(msg.Prop("leaves")))
                        {
                            var refs = new HashSet<string?>(kv.Value.Select(x => x.Str("presence_ref")));
                            var kept = (_state.TryGetValue(kv.Key, out var cur) ? cur : new List<JsonElement>())
                                .Where(x => !refs.Contains(x.Str("presence_ref"))).ToList();
                            if (kept.Count == 0) _state.Remove(kv.Key);
                            else _state[kv.Key] = kept;
                            changes.Add(new PresenceChange(PresenceEvent.Leave, kv.Key, None, kv.Value));
                        }
                        foreach (var kv in Metas(msg.Prop("joins")))
                        {
                            var refs = new HashSet<string?>(kv.Value.Select(x => x.Str("presence_ref")));
                            var kept = (_state.TryGetValue(kv.Key, out var cur) ? cur : new List<JsonElement>())
                                .Where(x => !refs.Contains(x.Str("presence_ref"))).ToList();
                            kept.AddRange(kv.Value);
                            _state[kv.Key] = kept;
                            changes.Add(new PresenceChange(PresenceEvent.Join, kv.Key, kv.Value, None));
                        }
                    }
                    foreach (var c in changes) Emit(c);
                    Emit(new PresenceChange(PresenceEvent.Sync, null, None, None));
                    break;
                }
            }
        }
    }
}
