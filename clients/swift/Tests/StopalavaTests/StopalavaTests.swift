// Runs against a real Stopalava server started from clients/test-server.ts.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import Stopalava

/// Thread-safe holder for values set from callbacks.
final class Box<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: T
    init(_ v: T) { _value = v }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return _value }
        set { lock.lock(); _value = newValue; lock.unlock() }
    }
}

final class StopalavaTests: XCTestCase {
    nonisolated(unsafe) static var server: Process?
    nonisolated(unsafe) static var stdin: Pipe?
    nonisolated(unsafe) static var info: JSONValue = .null
    static let pw = "correct horse battery staple"

    override class func setUp() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["npx", "tsx", "clients/test-server.ts", "stopalava_test_swift"]
        p.currentDirectoryURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let out = Pipe(), input = Pipe()
        p.standardOutput = out
        p.standardInput = input
        p.standardError = FileHandle.nullDevice
        try! p.run()
        var line = Data()
        while true {
            let byte = out.fileHandleForReading.readData(ofLength: 1)
            if byte.isEmpty || byte == Data("\n".utf8) { break }
            line.append(byte)
        }
        info = try! JSONDecoder().decode(JSONValue.self, from: line)
        server = p
        stdin = input
    }

    override class func tearDown() {
        try? stdin?.fileHandleForWriting.close()
        server?.waitUntilExit()
    }

    var url: String { Self.info["url"]!.stringValue! }
    var anon: String { Self.info["anon_key"]!.stringValue! }
    var service: String { Self.info["service_key"]!.stringValue! }
    func email() -> String { "swift-\(UInt32.random(in: 0...UInt32.max))@example.com" }
    func get(_ u: URL) async throws -> String { String(decoding: try await URLSession.shared.data(from: u).0, as: UTF8.self) }
    func outbox(_ kind: String) async throws -> [JSONValue] {
        try JSONDecoder().decode(JSONValue.self, from: try await URLSession.shared.data(from: URL(string: "\(Self.info["outbox"]!.stringValue!)/\(kind)")!).0).arrayValue!
    }

    func testSignUpSignInErrorsAndClaims() async throws {
        let db = Stopalava(url: url, key: anon)
        let addr = email()
        let res = try await db.auth.signUp(email: addr, password: Self.pw, data: ["plan": "free"])
        XCTAssertNotNil(res.session)
        try await db.auth.signOut()
        let gone = try await db.auth.getSession()
        XCTAssertNil(gone)

        let s = try await db.auth.signInWithPassword(email: addr, password: Self.pw)
        XCTAssertEqual(s.user["email"]?.stringValue, addr)
        XCTAssertEqual(s.claims["role"]?.stringValue, "authenticated")
        let user = try await db.auth.getUser()
        XCTAssertEqual(user["user_metadata"]?["plan"]?.stringValue, "free")

        do {
            try await db.auth.signInWithPassword(email: addr, password: "wrong password 123")
            XCTFail("expected an error")
        } catch let e as StopalavaError {
            XCTAssertEqual(e.code, "invalid_credentials")
            XCTAssertEqual(e.status, 400)
            XCTAssertNotNil(e.requestId)
        }
    }

    func testPhoneCodeSignIn() async throws {
        let db = Stopalava(url: url, key: anon)
        let phone = "+1415555" + String(format: "%04d", Int.random(in: 0..<10000))
        try await db.auth.signInWithOtp(phone: phone)
        let sms = try await outbox("sms").last { $0["to"]?.stringValue == phone }!
        let body = sms["body"]!.stringValue!
        let code = String(body[body.range(of: "[0-9]{6}", options: .regularExpression)!])
        let s = try await db.auth.verifyOtp(type: "sms", token: code, phone: phone)
        XCTAssertEqual(s.user["phone"]?.stringValue, phone)
    }

    func testSessionStorageEventsAndRefresh() async throws {
        let storage = MemorySessionStorage()
        let db = Stopalava(url: url, key: anon, sessionStorage: storage)
        let events = Box<[AuthEvent]>([])
        let stream = await db.auth.onAuthStateChange()
        let collector = Task { for await c in stream { events.value.append(c.event) } }
        try await db.auth.signUp(email: email(), password: Self.pw)
        let stored = await storage.data["stopalava.session"]
        XCTAssertNotNil(stored)

        let db2 = Stopalava(url: url, key: anon, sessionStorage: storage)
        let u2 = try await db2.auth.getUser()
        let current = await db.auth.currentSession
        XCTAssertEqual(u2["id"], current?.user["id"])

        let old = current!.refreshToken
        await db.auth.expireAccessToken()
        async let a = db.auth.getUser()
        async let b = db.auth.getUser()
        _ = try await (a, b)
        let refreshed = await db.auth.currentSession
        XCTAssertNotEqual(refreshed?.refreshToken, old)

        try await db.auth.updateUser(data: ["theme": "dark"])
        try await db.auth.signOut()
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(events.value, [.signedIn, .tokenRefreshed, .userUpdated, .signedOut])
        let after = await storage.data["stopalava.session"]
        XCTAssertNil(after)
        collector.cancel()
    }

    func testAnonymousOAuthURLAndAdmin() async throws {
        let db = Stopalava(url: url, key: anon)
        let s = try await db.auth.signInAnonymously()
        XCTAssertEqual(s.claims["is_anonymous"]?.boolValue, true)
        let u = await db.auth.getOAuthSignInURL(provider: "github", redirectTo: "myapp://callback")
        XCTAssertTrue(u.absoluteString.contains("/auth/v1/authorize?provider=github"))
        XCTAssertTrue(u.absoluteString.contains("code_challenge="))
        XCTAssertEqual(AuthClient.s256("abc"), "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0") // SHA-256 test vector

        let admin = Stopalava(url: url, key: service)
        let user = try await admin.auth.admin.createUser(["email": .string(email()), "password": .string(Self.pw)])
        let id = user["id"]!.stringValue!
        _ = try await admin.auth.admin.updateUserById(id, ["app_metadata": ["role": "editor"]])
        let fetched = try await admin.auth.admin.getUserById(id)
        XCTAssertEqual(fetched["app_metadata"]?["role"]?.stringValue, "editor")
        try await admin.auth.admin.deleteUser(id)
        do {
            _ = try await admin.auth.admin.getUserById(id)
            XCTFail("expected 404")
        } catch let e as StopalavaError {
            XCTAssertEqual(e.status, 404)
        }
    }

    struct Todo: Codable, Equatable {
        let id: Int
        let title: String
        let done: Bool
        let priority: Int
    }

    func testQueriesFiltersCountAndTypedRows() async throws {
        let db = Stopalava(url: url, key: anon)
        try await db.auth.signUp(email: email(), password: Self.pw)
        let todos = db.from("todos")
        let rows = try await todos.insert([
            ["title": "Write docs", "priority": 2, "tags": ["work"]],
            ["title": "Buy milk", "priority": 1, "tags": ["home", "shopping"]],
            ["title": "Ship (v1), \"quoted\"", "priority": 3],
        ]).select("id,title").execute()
        XCTAssertEqual(rows.data.arrayValue?.count, 3)

        let res = try await todos.select("*", count: true).gte("priority", 2).order("priority", ascending: false).execute()
        XCTAssertEqual(try res.decode([Todo].self).map(\.priority), [3, 2])
        XCTAssertEqual(res.count, 2)

        let docs: Todo = try await todos.select().ilike("title", "%DOCS%").single().execute().decode()
        XCTAssertEqual(docs.title, "Write docs")
        let inList = try await todos.select("id").in("title", ["Buy milk", "Ship (v1), \"quoted\""]).execute()
        XCTAssertEqual(inList.data.arrayValue?.count, 2)
        let milk: Todo = try await todos.select().contains("tags", ["home"]).single().execute().decode()
        XCTAssertEqual(milk.title, "Buy milk")
        let none = try await todos.select("id").eq("title", "nope").maybeSingle().execute()
        XCTAssertTrue(none.data.isNull)
        let either = try await todos.select("id").or("priority.eq.1,priority.eq.3").execute()
        XCTAssertEqual(either.data.arrayValue?.count, 2)
        let notOne = try await todos.select("id").not("priority", "eq", 1).execute()
        XCTAssertEqual(notOne.data.arrayValue?.count, 2)
        let page = try await todos.select("id").order("id").range(0, 1).execute()
        XCTAssertEqual(page.data.arrayValue?.count, 2)

        let updated: [Todo] = try await todos.update(["done": true]).eq("priority", 1).select().execute().decode()
        XCTAssertEqual(updated.first?.done, true)
        _ = try await todos.delete().eq("done", true).execute()
        let left = try await todos.select("id").execute()
        XCTAssertEqual(left.data.arrayValue?.count, 2)
        do {
            _ = try await todos.select("id").single().execute()
            XCTFail("expected not_single")
        } catch let e as StopalavaError {
            XCTAssertEqual(e.code, "not_single")
        }
        let sum = try await db.rpc("add", params: ["a": 2, "b": 3])
        XCTAssertEqual(sum.intValue, 5)
    }

    func testStorage() async throws {
        let admin = Stopalava(url: url, key: service)
        try await admin.storage.createBucket("swift-files", isPublic: true)
        let b = admin.storage.from("swift-files")
        try await b.upload("docs/hello world.txt", data: Data("hi there".utf8), contentType: "text/plain")
        let t754 = String(decoding: try await b.download("docs/hello world.txt"), as: UTF8.self)
        XCTAssertEqual(t754, "hi there")
        let listed = try await b.list(prefix: "docs/").compactMap { $0["name"]?.stringValue }
        XCTAssertEqual(listed, ["docs/hello world.txt"])
        try await b.copy("docs/hello world.txt", to: "docs/copy.txt")
        try await b.move("docs/copy.txt", to: "archive/copy.txt")
        let t979 = String(decoding: try await b.download("archive/copy.txt"), as: UTF8.self)
        XCTAssertEqual(t979, "hi there")
        let signed = try await get(try await b.createSignedURL("docs/hello world.txt", expiresIn: 60))
        XCTAssertEqual(signed, "hi there")
        let publicURL = try await get(b.getPublicURL("docs/hello world.txt"))
        XCTAssertEqual(publicURL, "hi there")
        let up = try await b.createSignedUploadURL("uploads/u.txt")
        try await b.uploadToSignedURL("uploads/u.txt", token: up.token, data: Data("via signed url".utf8), contentType: "text/plain")
        let t117 = String(decoding: try await b.download("uploads/u.txt"), as: UTF8.self)
        XCTAssertEqual(t117, "via signed url")
        try await b.remove(["docs/hello world.txt", "archive/copy.txt", "uploads/u.txt"])
        let empty = try await b.list()
        XCTAssertTrue(empty.isEmpty)
        try await admin.storage.deleteBucket("swift-files")
    }

    func testEdgeFunctions() async throws {
        guard Self.info["functions"]?.boolValue == true else { throw XCTSkip("Deno not available") }
        let db = Stopalava(url: url, key: anon)
        try await db.auth.signInAnonymously()
        let out = try await db.functions.invokeJSON("echo", body: ["x": 1])
        XCTAssertEqual(out, ["method": "POST", "body": ["x": 1], "auth": true])
        var streamed = Data()
        for try await chunk in db.functions.stream("echo", body: ["y": 2]) { streamed.append(chunk) }
        XCTAssertTrue(String(decoding: streamed, as: UTF8.self).contains("\"y\":2"))
    }

    func testRealtimeChangesBroadcastAndPresence() async throws {
        let db = Stopalava(url: url, key: anon)
        try await db.auth.signUp(email: email(), password: Self.pw)
        // Linux builds of Foundation use libcurl, which often lacks WebSockets; Apple platforms always have them.
        do {
            let probe = try await db.realtime.subscribe(table: "todos") { _ in }
            await probe()
        } catch let e as StopalavaError where e.message.contains("not supported by libcurl") {
            throw XCTSkip("This platform's URLSession has no WebSocket support: \(e.message)")
        }

        let change = expectation(description: "change")
        let got = Box<JSONValue>(.null)
        let unsubscribe = try await db.realtime.subscribe(table: "todos", event: "INSERT") { c in
            got.value = c
            change.fulfill()
        }
        _ = try await db.from("todos").insert(["title": "live!"]).execute()
        await fulfillment(of: [change], timeout: 10)
        XCTAssertEqual(got.value["event"]?.stringValue, "INSERT")
        XCTAssertEqual(got.value["record"]?["title"]?.stringValue, "live!")
        await unsubscribe()

        let heard = expectation(description: "broadcast")
        let synced = expectation(description: "presence")
        synced.assertForOverFulfill = false
        let payload = Box<JSONValue>(.null)
        let room = await db.channel("room:swift", broadcastSelf: true, broadcastAck: true)
        await room.onBroadcast("hello") { m in
            payload.value = m["payload"] ?? .null
            heard.fulfill()
        }
        await room.onPresence("sync") { _ in Task { if await !room.presenceState().isEmpty { synced.fulfill() } } }
        let status = try await room.subscribe()
        XCTAssertEqual(status, .subscribed)
        let tracked = try await room.track(["name": "Ada"])
        XCTAssertTrue(tracked)
        await fulfillment(of: [synced], timeout: 10)
        let state = await room.presenceState()
        XCTAssertEqual(state.values.first?.first?["name"]?.stringValue, "Ada")
        let sent = try await room.send("hello", payload: ["text": "hi"])
        XCTAssertTrue(sent)
        await fulfillment(of: [heard], timeout: 10)
        XCTAssertEqual(payload.value, ["text": "hi"])
        try await room.unsubscribe()
    }
}
