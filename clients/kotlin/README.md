# Stopalava for Kotlin and Android

The Kotlin client for [Stopalava](https://github.com/ICOFCUCAM/stopalava): database queries, auth, storage, realtime and Edge Functions. Runs on Android (API 26+) and any JVM 17+. Built on OkHttp, kotlinx.coroutines and kotlinx.serialization; every network call is a `suspend` function.

Not yet on Maven Central. Build it into your local Maven repository from a clone of the repository (`cd clients/kotlin && gradle publishToMavenLocal`), then:

```kotlin
repositories {
    mavenLocal()
}
dependencies {
    implementation("io.github.icofcucam:stopalava-kotlin:0.10.0")
}
```

## Quick start

```kotlin
val db = Stopalava("https://api.example.com", anonKey)

db.auth.signInWithPassword(email = "ada@example.com", password = "correct horse battery staple")

@Serializable data class Todo(val id: Int, val title: String, val done: Boolean)

db.from("todos").insert(mapOf("title" to "Write docs")).execute()
val todos = db.from("todos").select("id,title,done").eq("done", false).order("id", ascending = false).limit(10)
    .execute().decodeList<Todo>()
```

Errors throw `StopalavaException` with `status`, `code` (e.g. `invalid_credentials`) and `requestId`.

## Database

```kotlin
val res = db.from("todos").select("*", count = true).isIn("priority", listOf(1, 2)).range(0, 19).execute()
res.decodeList<Todo>(); res.count

db.from("todos").update(mapOf("done" to true)).eq("id", 1).select().execute() // the updated rows
db.from("todos").upsert(mapOf("id" to 1, "title" to "A"), onConflict = "id").execute()
db.from("todos").insertAs(Todo(id = 2, title = "Typed", done = false)).execute()
db.from("todos").delete().eq("id", 1).execute()
val todo = db.from("todos").select().eq("id", 1).single().execute().decodeSingle<Todo>()

db.rpc("add", mapOf("a" to 1, "b" to 2)) // 3
```

Filters: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `isNull`, `isValue`, `isIn`, `contains`, `containedBy`, `textSearch`, `not`, `or`, `filter`. Row-level security applies to everything.

## Auth

```kotlin
db.auth.signUp(email = "ada@example.com", password = "...")
db.auth.signInWithOtp(phone = "+14155550123")              // texts a code
db.auth.verifyOtp(type = "sms", phone = "+14155550123", token = "123456")

// Native Google sign-in (Credential Manager): pass the ID token.
db.auth.signInWithIdToken(provider = "google", idToken = credential.idToken, nonce = rawNonce)

// Browser-based OAuth (PKCE) in a Custom Tab, then handle the deep link back.
val url = db.auth.getOAuthSignInUrl("github", redirectTo = "myapp://login-callback")
db.auth.exchangeCodeForSession(codeFromDeepLink)

db.auth.events.collect { change -> println(change.event) }
db.auth.signOut()
```

Access tokens are refreshed automatically before they expire. Sessions live in memory by default; implement `SessionStorage` (`read`, `write`, `delete`) with e.g. EncryptedSharedPreferences or DataStore to keep users signed in between launches.

MFA: `db.auth.mfa.enroll()`, `challengeAndVerify(factorId, code)`, `listFactors()`, `unenroll()`.
Admin (service key, server-side only): `db.auth.admin.listUsers()`, `createUser(...)`, `updateUserById(...)`, `deleteUser(...)`.

## Storage

```kotlin
val avatars = db.storage.from("avatars")
avatars.upload("ada/me.png", bytes, contentType = "image/png", upsert = true)
val thumb = avatars.download("ada/me.png", TransformOptions(width = 200, height = 200, format = "webp"))
val link = avatars.createSignedUrl("ada/me.png", 3600)
val url = avatars.getPublicUrl("ada/me.png")
```

## Edge Functions

```kotlin
val reply = db.functions.invokeJson("hello", mapOf("name" to "Ada"))

db.functions.stream("chat", mapOf("prompt" to "Hi")).collect { chunk -> print(chunk.decodeToString()) }
```

## Realtime

```kotlin
val unsubscribe = db.realtime.subscribe("todos", event = "INSERT") { change ->
    println("${change["event"]} ${change["record"]}")
}

val room = db.channel("room:lobby", broadcastSelf = true)
room.onBroadcast("message") { println(it["payload"]) }
room.onPresence("sync") { println(room.presenceState()) }
room.subscribe()
room.send("message", mapOf("text" to "hello"))
room.track(mapOf("name" to "Ada"))
```

The connection reconnects by itself and re-subscribes everything. Callbacks run on OkHttp's WebSocket thread: switch to the main thread before touching UI.

## Development

```bash
gradle test   # starts a real Stopalava server (needs Node and PostgreSQL, like the main test suite)
```
