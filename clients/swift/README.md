# Stopalava for Swift

The Swift client for [Stopalava](https://github.com/ICOFCUCAM/stopalava): database queries, auth, storage, realtime and Edge Functions, with `async`/`await`. iOS 15+, macOS 12+, tvOS 15+, watchOS 8+ and Linux. No dependencies beyond Foundation.

```swift
// Package.swift
.package(url: "https://github.com/ICOFCUCAM/stopalava", branch: "main")
```

## Quick start

```swift
import Stopalava

let db = Stopalava(url: "https://api.example.com", key: anonKey)

try await db.auth.signInWithPassword(email: "ada@example.com", password: "correct horse battery staple")

struct Todo: Codable { let id: Int; let title: String; let done: Bool }

_ = try await db.from("todos").insert(["title": "Write docs"]).execute()
let todos: [Todo] = try await db.from("todos").select("id,title,done").eq("done", false)
    .order("id", ascending: false).limit(10).execute().decode()
```

Values are written as JSON literals (`["title": "Write docs", "tags": ["work"]]`) or `Encodable` types (`insert(encoding:)`). Errors throw `StopalavaError` with `status`, `code` (e.g. `invalid_credentials`) and `requestId`.

## Database

```swift
let res = try await db.from("todos").select("*", count: true).in("priority", [1, 2]).range(0, 19).execute()
let rows: [Todo] = try res.decode(); res.count

_ = try await db.from("todos").update(["done": true]).eq("id", 1).select().execute() // the updated rows
_ = try await db.from("todos").upsert(["id": 1, "title": "A"], onConflict: "id").execute()
_ = try await db.from("todos").delete().eq("id", 1).execute()
let todo: Todo = try await db.from("todos").select().eq("id", 1).single().execute().decode()

let sum = try await db.rpc("add", params: ["a": 1, "b": 2]) // 3
```

Filters: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `is`, `in`, `contains`, `containedBy`, `textSearch`, `not`, `or`, `filter`. Row-level security applies to everything.

## Auth

```swift
try await db.auth.signUp(email: "ada@example.com", password: "...")
try await db.auth.signInWithOtp(phone: "+14155550123")              // texts a code
try await db.auth.verifyOtp(type: "sms", token: "123456", phone: "+14155550123")

// Sign in with Apple: pass the identity token (and the raw nonce you hashed into the request).
try await db.auth.signInWithIdToken(provider: "apple", idToken: identityToken, nonce: rawNonce)

// Browser-based OAuth (PKCE) with ASWebAuthenticationSession:
let url = await db.auth.getOAuthSignInURL(provider: "github", redirectTo: "myapp://login-callback")
try await db.auth.exchangeCodeForSession(codeFromCallback)

for await change in await db.auth.onAuthStateChange() { print(change.event) }
try await db.auth.signOut()
```

Access tokens are refreshed automatically before they expire. Sessions live in memory by default; implement `SessionStorage` (`read`, `write`, `delete`) with the Keychain to keep users signed in between launches.

MFA: `db.auth.mfa.enroll()`, `challengeAndVerify(factorId:code:)`, `listFactors()`, `unenroll(factorId:)`.
Admin (service key, server-side only): `db.auth.admin.listUsers()`, `createUser(_:)`, `updateUserById(_:_:)`, `deleteUser(_:)`.

## Storage

```swift
let avatars = db.storage.from("avatars")
try await avatars.upload("ada/me.png", data: png, contentType: "image/png", upsert: true)
let thumb = try await avatars.download("ada/me.png", transform: TransformOptions(width: 200, height: 200, format: "webp"))
let link = try await avatars.createSignedURL("ada/me.png", expiresIn: 3600)
let publicURL = avatars.getPublicURL("ada/me.png")
```

## Edge Functions

```swift
let reply = try await db.functions.invokeJSON("hello", body: ["name": "Ada"])

for try await chunk in db.functions.stream("chat", body: ["prompt": "Hi"]) {
    print(String(decoding: chunk, as: UTF8.self), terminator: "")
}
```

## Realtime

```swift
let unsubscribe = try await db.realtime.subscribe(table: "todos", event: "INSERT") { change in
    print(change["event"]!, change["record"]!)
}

let room = await db.channel("room:lobby", broadcastSelf: true)
await room.onBroadcast("message") { print($0["payload"]!) }
try await room.subscribe()
try await room.send("message", payload: ["text": "hello"])
try await room.track(["name": "Ada"])
```

The connection reconnects by itself and re-subscribes everything. Callbacks may run on any thread: hop to the main actor before touching UI.

Realtime uses `URLSessionWebSocketTask`. It works on all Apple platforms; on Linux it needs a libcurl built with WebSocket support (many distributions' builds don't have it).

## Development

```bash
swift build
swift test   # starts a real Stopalava server (needs Node and PostgreSQL, like the main test suite)
```
