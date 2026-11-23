import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum RealtimeStatus: Sendable { case connecting, open, closed }

public enum ChannelStatus: Sendable { case subscribed, channelError, closed }

/// One WebSocket for database change feeds and Broadcast/Presence channels.
///
/// It connects on first use, reconnects with exponential backoff (using a fresh
/// access token), and re-subscribes everything.
public actor RealtimeClient {
    struct Sub {
        let id: String
        let table: String
        let event: String
        let filter: [String: String]?
        let callback: @Sendable (JSONValue) -> Void

        var message: JSONValue {
            object([
                ("type", "subscribe"), ("id", .string(id)), ("table", .string(table)), ("events", [.string(event)]),
                ("filter", filter.map { .object($0.mapValues { .string($0) }) }),
            ])
        }
    }

    private let http: Http
    private let auth: AuthClient
    private var task: URLSessionWebSocketTask?
    private var subs: [String: Sub] = [:]
    private var channels: [String: RealtimeChannel] = [:]
    private var pending: [String: CheckedContinuation<JSONValue, Never>] = [:]
    private var waiters: [CheckedContinuation<Void, Error>] = []
    private var seq = 0
    private var attempt = 0
    private var closedByUser = false
    private var generation = 0
    public private(set) var status: RealtimeStatus = .closed

    init(http: Http, auth: AuthClient) {
        self.http = http
        self.auth = auth
    }

    func nextId() -> String {
        seq += 1
        return "s\(seq)"
    }

    /// Call `callback` for row changes the user may see (RLS applies). `filter` uses REST syntax,
    /// e.g. `["room": "eq.general"]`. Returns a function that unsubscribes.
    public func subscribe(table: String, event: String = "*", filter: [String: String]? = nil,
                          callback: @escaping @Sendable (JSONValue) -> Void) async throws -> @Sendable () async -> Void {
        let sub = Sub(id: nextId(), table: table, event: event, filter: filter, callback: callback)
        subs[sub.id] = sub
        let reply = try await request(sub.message)
        if reply["type"]?.stringValue == "error" {
            subs[sub.id] = nil
            throw StopalavaError("Realtime subscribe failed: \(reply["message"]?.stringValue ?? "")", code: "realtime_error")
        }
        return { [weak self] in await self?.unsubscribe(sub.id) }
    }

    private func unsubscribe(_ id: String) {
        subs[id] = nil
        send(["type": "unsubscribe", "id": .string(id)])
        maybeDisconnect()
    }

    /// A Broadcast/Presence channel. Call `subscribe()` on it to join.
    public func channel(_ topic: String, isPrivate: Bool = false, broadcastSelf: Bool = false, broadcastAck: Bool = false,
                        presenceKey: String? = nil) -> RealtimeChannel {
        if let ch = channels[topic] { return ch }
        let config: JSONValue = [
            "private": .bool(isPrivate),
            "broadcast": ["self": .bool(broadcastSelf), "ack": .bool(broadcastAck)],
            "presence": presenceKey.map { ["key": .string($0)] } ?? [:],
        ]
        let ch = RealtimeChannel(rt: self, topic: topic, config: config)
        channels[topic] = ch
        return ch
    }

    public func disconnect() {
        closedByUser = true
        generation += 1
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        status = .closed
    }

    // MARK: Internals

    func send(_ msg: JSONValue) {
        guard status == .open, let task, let data = try? JSONEncoder().encode(msg) else { return }
        task.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }

    /// Send a message and wait for the reply carrying the same id.
    func request(_ msg: JSONValue, timeout: TimeInterval = 10) async throws -> JSONValue {
        try await ensureConnected()
        var message = msg.objectValue ?? [:]
        let id = message["id"]?.stringValue ?? nextId()
        message["id"] = .string(id)
        let timeoutTask = Task { [weak self] in
            try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
            await self?.resolve(id, ["type": "error", "id": .string(id), "message": "timeout"])
        }
        defer { timeoutTask.cancel() }
        return await withCheckedContinuation { c in
            pending[id] = c
            send(.object(message))
        }
    }

    private func resolve(_ id: String, _ msg: JSONValue) {
        pending.removeValue(forKey: id)?.resume(returning: msg)
    }

    private func ensureConnected() async throws {
        closedByUser = false
        if status == .open { return }
        if status == .closed {
            status = .connecting
            Task { await connect() }
        }
        let timeout = Task { [weak self] in
            try await Task.sleep(nanoseconds: 10_000_000_000)
            await self?.failWaiters(StopalavaError("Could not connect to Stopalava Realtime", code: "realtime_timeout"))
        }
        defer { timeout.cancel() }
        try await withCheckedThrowingContinuation { waiters.append($0) }
    }

    private func failWaiters(_ error: Error) {
        for w in waiters { w.resume(throwing: error) }
        waiters = []
    }

    private func connect() async {
        status = .connecting
        generation += 1
        let gen = generation
        var q = [("apikey", http.apiKey)]
        if let token = try? await auth.accessToken() { q.append(("access_token", token)) }
        var comps = URLComponents(url: http.url("/realtime/v1/websocket", query: q), resolvingAgainstBaseURL: false)!
        comps.scheme = comps.scheme == "https" ? "wss" : "ws"
        let t = http.session.webSocketTask(with: comps.url!)
        task = t
        t.resume()
        // The server's first message ({"type": "connected"}) shows the socket is open.
        receive(t, gen)
    }

    private func opened(_ gen: Int) {
        guard gen == generation, status != .open else { return }
        attempt = 0
        status = .open
        for w in waiters { w.resume() }
        waiters = []
        for sub in subs.values { send(sub.message) }
        for ch in channels.values { Task { _ = try? await ch.rejoin() } }
    }

    private nonisolated func receive(_ t: URLSessionWebSocketTask, _ gen: Int) {
        t.receive { [weak self] result in
            Task {
                guard let self else { return }
                switch result {
                case .success(let message):
                    await self.opened(gen)
                    if case .string(let text) = message { await self.dispatch(text) }
                    self.receive(t, gen)
                case .failure(let error):
                    await self.down(gen, error)
                }
            }
        }
    }

    private func down(_ gen: Int, _ error: Error? = nil) {
        guard gen == generation else { return }
        // Failing before ever opening (e.g. a platform without WebSocket support): tell the callers why.
        if status != .open, let error {
            failWaiters(StopalavaError("Realtime connection failed: \(error.localizedDescription)", code: "realtime_unavailable"))
        }
        task = nil
        status = .closed
        for ch in channels.values { Task { await ch.markDisconnected() } }
        if closedByUser || (subs.isEmpty && channels.isEmpty) {
            for w in waiters { w.resume(throwing: StopalavaError("Realtime disconnected", code: "realtime_closed")) }
            waiters = []
            return
        }
        let delay = min(30.0, 0.5 * pow(2.0, Double(attempt)))
        attempt += 1
        Task {
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            await self.reconnect(gen)
        }
    }

    private func reconnect(_ gen: Int) async {
        guard gen == generation, !closedByUser else { return }
        await connect()
    }

    private func dispatch(_ text: String) async {
        guard let msg = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) else { return }
        let id = msg["id"]?.stringValue
        if let id { resolve(id, msg) }
        if msg["type"]?.stringValue == "change", let id, let sub = subs[id] {
            var change = msg.objectValue ?? [:]
            change["type"] = nil
            change["id"] = nil
            sub.callback(.object(change))
        } else if let topic = msg["topic"]?.stringValue, let ch = channels[topic] {
            await ch.handle(msg)
        }
    }

    func removeChannel(_ topic: String) {
        channels[topic] = nil
        maybeDisconnect()
    }

    private func maybeDisconnect() {
        if subs.isEmpty && channels.isEmpty { disconnect() }
    }
}

/// Broadcast messages and shared presence state between clients.
public actor RealtimeChannel {
    private let rt: RealtimeClient
    public nonisolated let topic: String
    private let config: JSONValue
    private var broadcastHandlers: [(String, @Sendable (JSONValue) -> Void)] = []
    private var presenceHandlers: [(String, @Sendable (JSONValue) -> Void)] = []
    private var state: [String: [JSONValue]] = [:]
    private var tracked: JSONValue?
    private var statusCallback: (@Sendable (ChannelStatus, String?) -> Void)?
    private var joined = false
    private var wanted = false

    init(rt: RealtimeClient, topic: String, config: JSONValue) {
        self.rt = rt
        self.topic = topic
        self.config = config
    }

    /// `event` "*" receives every event. The callback gets {event, payload}.
    public func onBroadcast(_ event: String, _ callback: @escaping @Sendable (JSONValue) -> Void) {
        broadcastHandlers.append((event, callback))
    }

    /// `event`: sync, join or leave.
    public func onPresence(_ event: String, _ callback: @escaping @Sendable (JSONValue) -> Void) {
        presenceHandlers.append((event, callback))
    }

    /// Join the channel. Returns .subscribed, or .channelError (e.g. denied by RLS on a private channel).
    @discardableResult
    public func subscribe(_ callback: (@Sendable (ChannelStatus, String?) -> Void)? = nil) async throws -> ChannelStatus {
        statusCallback = callback
        wanted = true
        return try await rejoin()
    }

    @discardableResult
    func rejoin() async throws -> ChannelStatus {
        guard wanted else { return .closed }
        let reply = try await rt.request(["type": "join", "topic": .string(topic), "config": config])
        guard reply["type"]?.stringValue == "joined" else {
            statusCallback?(.channelError, reply["message"]?.stringValue)
            return .channelError
        }
        joined = true
        if let tracked { _ = try await track(tracked) }
        statusCallback?(.subscribed, nil)
        return .subscribed
    }

    func markDisconnected() {
        if joined { statusCallback?(.closed, nil) }
        joined = false
        state = [:]
    }

    /// Broadcast to everyone on the channel (acknowledged when created with broadcastAck).
    @discardableResult
    public func send(_ event: String, payload: JSONValue = [:]) async throws -> Bool {
        guard joined else { return false }
        let msg: JSONValue = ["type": "broadcast", "topic": .string(topic), "event": .string(event), "payload": payload]
        if config["broadcast"]?["ack"]?.boolValue == true { return try await rt.request(msg)["type"]?.stringValue == "ack" }
        await rt.send(msg)
        return true
    }

    /// Share this client's presence state with the channel.
    @discardableResult
    public func track(_ presence: JSONValue) async throws -> Bool {
        tracked = presence
        guard joined else { return true }
        return try await rt.request(["type": "presence", "topic": .string(topic), "event": "track", "payload": presence])["type"]?.stringValue == "ack"
    }

    @discardableResult
    public func untrack() async throws -> Bool {
        tracked = nil
        guard joined else { return true }
        return try await rt.request(["type": "presence", "topic": .string(topic), "event": "untrack"])["type"]?.stringValue == "ack"
    }

    public func presenceState() -> [String: [JSONValue]] { state }

    public func unsubscribe() async throws {
        wanted = false
        if joined { _ = try await rt.request(["type": "leave", "topic": .string(topic)]) }
        joined = false
        statusCallback?(.closed, nil)
        await rt.removeChannel(topic)
    }

    func handle(_ msg: JSONValue) {
        switch msg["type"]?.stringValue {
        case "broadcast":
            let event = msg["event"]?.stringValue ?? ""
            for (e, cb) in broadcastHandlers where e == "*" || e == event {
                cb(["event": .string(event), "payload": msg["payload"] ?? .null])
            }
        case "presence_state":
            state = Self.metas(msg["state"])
            emitPresence("sync", [:])
        case "presence_diff":
            for (key, left) in Self.metas(msg["leaves"]) {
                let refs = Set(left.compactMap { $0["presence_ref"]?.stringValue })
                let kept = (state[key] ?? []).filter { !refs.contains($0["presence_ref"]?.stringValue ?? "") }
                state[key] = kept.isEmpty ? nil : kept
                emitPresence("leave", ["key": .string(key), "leftPresences": .array(left)])
            }
            for (key, joins) in Self.metas(msg["joins"]) {
                let refs = Set(joins.compactMap { $0["presence_ref"]?.stringValue })
                state[key] = (state[key] ?? []).filter { !refs.contains($0["presence_ref"]?.stringValue ?? "") } + joins
                emitPresence("join", ["key": .string(key), "newPresences": .array(joins)])
            }
            emitPresence("sync", [:])
        default:
            break
        }
    }

    private static func metas(_ raw: JSONValue?) -> [String: [JSONValue]] {
        (raw?.objectValue ?? [:]).mapValues { $0.arrayValue ?? [] }
    }

    private func emitPresence(_ event: String, _ payload: JSONValue) {
        for (e, cb) in presenceHandlers where e == event { cb(payload) }
    }
}
