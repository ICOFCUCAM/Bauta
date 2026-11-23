package io.github.icofcucam.stopalava

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeAll
import java.io.File
import java.net.URI
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Runs against a real Stopalava server started from clients/test-server.ts. */
class StopalavaTest {
    @Serializable
    data class Todo(val id: Int, val title: String, val done: Boolean = false, val priority: Int = 0)

    companion object {
        private lateinit var server: Process
        private lateinit var info: JsonObject
        private const val PW = "correct horse battery staple"

        private val url get() = info["url"]!!.jsonPrimitive.content
        private val anonKey get() = info["anon_key"]!!.jsonPrimitive.content
        private val serviceKey get() = info["service_key"]!!.jsonPrimitive.content

        @BeforeAll
        @JvmStatic
        fun start() {
            server = ProcessBuilder("npx", "tsx", "clients/test-server.ts", "stopalava_test_kotlin")
                .directory(File("../.."))
                .redirectError(ProcessBuilder.Redirect.DISCARD)
                .start()
            info = json.parseToJsonElement(server.inputStream.bufferedReader().readLine()).jsonObject
        }

        @AfterAll
        @JvmStatic
        fun stop() {
            server.outputStream.close()
            if (!server.waitFor(30, java.util.concurrent.TimeUnit.SECONDS)) server.destroyForcibly()
        }

        fun email() = "kt-${Random.nextInt(Int.MAX_VALUE)}@example.com"
        fun outbox(kind: String) = json.parseToJsonElement(URI("${info["outbox"]!!.jsonPrimitive.content}/$kind").toURL().readText()).jsonArray
        fun get(u: String) = URI(u).toURL().readText()
    }

    @Test
    fun `sign up, sign in, errors and claims`() = runBlocking {
        val db = Stopalava(url, anonKey)
        val addr = email()
        val res = db.auth.signUp(email = addr, password = PW, data = mapOf("plan" to "free"))
        assertNotNull(res.session)
        db.auth.signOut()
        assertNull(db.auth.getSession())

        val s = db.auth.signInWithPassword(email = addr, password = PW)
        assertEquals(addr, s.user["email"]!!.jsonPrimitive.content)
        assertEquals("authenticated", s.claims["role"]!!.jsonPrimitive.content)
        assertEquals("free", db.auth.getUser()["user_metadata"]!!.jsonObject["plan"]!!.jsonPrimitive.content)

        val e = assertFailsWith<StopalavaException> { db.auth.signInWithPassword(email = addr, password = "wrong password 123") }
        assertEquals("invalid_credentials", e.code)
        assertEquals(400, e.status)
        assertNotNull(e.requestId)
        db.close()
    }

    @Test
    fun `phone code sign-in`() = runBlocking {
        val db = Stopalava(url, anonKey)
        val phone = "+1415555" + Random.nextInt(10000).toString().padStart(4, '0')
        db.auth.signInWithOtp(phone = phone)
        val sms = outbox("sms").last { it.jsonObject["to"]!!.jsonPrimitive.content == phone }.jsonObject
        val code = Regex("""\d{6}""").find(sms["body"]!!.jsonPrimitive.content)!!.value
        assertEquals(phone, db.auth.verifyOtp(type = "sms", phone = phone, token = code).user["phone"]!!.jsonPrimitive.content)
        db.close()
    }

    @Test
    fun `session storage, events and refresh`() = runBlocking {
        val storage = MemorySessionStorage()
        val db = Stopalava(url, anonKey, sessionStorage = storage)
        val events = mutableListOf<AuthEvent>()
        val collector = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined).launchCollect(db, events)
        db.auth.signUp(email = email(), password = PW)
        assertNotNull(storage.data["stopalava.session"])

        val db2 = Stopalava(url, anonKey, sessionStorage = storage)
        assertEquals(db.auth.currentSession!!.user["id"], db2.auth.getUser()["id"])

        val old = db.auth.currentSession!!.refreshToken
        db.auth.currentSession!!.expiresAt = System.currentTimeMillis() / 1000
        db.auth.getUser()
        assertNotEquals(old, db.auth.currentSession!!.refreshToken)

        db.auth.updateUser(data = mapOf("theme" to "dark"))
        db.auth.signOut()
        assertEquals(listOf(AuthEvent.SIGNED_IN, AuthEvent.TOKEN_REFRESHED, AuthEvent.USER_UPDATED, AuthEvent.SIGNED_OUT), events)
        assertNull(storage.data["stopalava.session"])
        collector.cancel()
        db.close()
        db2.close()
    }

    private fun kotlinx.coroutines.CoroutineScope.launchCollect(db: Stopalava, into: MutableList<AuthEvent>) =
        launch { db.auth.events.collect { into += it.event } }

    @Test
    fun `anonymous, OAuth URL and admin API`() = runBlocking {
        val db = Stopalava(url, anonKey)
        assertTrue(db.auth.signInAnonymously().claims["is_anonymous"]!!.jsonPrimitive.boolean)
        val u = db.auth.getOAuthSignInUrl("github", redirectTo = "myapp://callback")
        assertTrue("/auth/v1/authorize?provider=github" in u && "code_challenge=" in u)
        db.close()

        val admin = Stopalava(url, serviceKey)
        val user = admin.auth.admin.createUser(mapOf("email" to email(), "password" to PW))
        val id = user["id"]!!.jsonPrimitive.content
        admin.auth.admin.updateUserById(id, mapOf("app_metadata" to mapOf("role" to "editor")))
        assertEquals("editor", admin.auth.admin.getUserById(id)["app_metadata"]!!.jsonObject["role"]!!.jsonPrimitive.content)
        admin.auth.admin.deleteUser(id)
        assertEquals(404, assertFailsWith<StopalavaException> { admin.auth.admin.getUserById(id) }.status)
        admin.close()
    }

    @Test
    fun `queries, filters, count and typed rows`() = runBlocking {
        val db = Stopalava(url, anonKey)
        db.auth.signUp(email = email(), password = PW)
        val todos = db.from("todos")
        val rows = todos.insert(listOf(
            mapOf("title" to "Write docs", "priority" to 2, "tags" to listOf("work")),
            mapOf("title" to "Buy milk", "priority" to 1, "tags" to listOf("home", "shopping")),
            mapOf("title" to "Ship (v1), \"quoted\"", "priority" to 3),
        )).select("id,title").execute()
        assertEquals(3, (rows.data as JsonArray).size)

        val res = todos.select("*", count = true).gte("priority", 2).order("priority", ascending = false).execute()
        assertEquals(listOf(3, 2), res.decodeList<Todo>().map { it.priority })
        assertEquals(2, res.count)

        assertEquals("Write docs", todos.select().ilike("title", "%DOCS%").single().execute().decodeSingle<Todo>().title)
        assertEquals(2, (todos.select("id").isIn("title", listOf("Buy milk", "Ship (v1), \"quoted\"")).execute().data as JsonArray).size)
        assertEquals("Buy milk", todos.select().contains("tags", listOf("home")).single().execute().decodeSingle<Todo>().title)
        assertEquals(kotlinx.serialization.json.JsonNull, todos.select("id").eq("title", "nope").maybeSingle().execute().data)
        assertEquals(2, (todos.select("id").or("priority.eq.1,priority.eq.3").execute().data as JsonArray).size)
        assertEquals(2, (todos.select("id").not("priority", "eq", 1).execute().data as JsonArray).size)
        assertEquals(2, (todos.select("id").order("id").range(0, 1).execute().data as JsonArray).size)

        val updated = todos.update(mapOf("done" to true)).eq("priority", 1).select().execute().decodeList<Todo>()
        assertTrue(updated.single().done)
        todos.delete().eq("done", true).execute()
        assertEquals(2, todos.select("id").execute().decodeList<JsonObject>().size)
        assertEquals("not_single", assertFailsWith<StopalavaException> { todos.select("id").single().execute() }.code)
        assertEquals(5, db.rpc("add", mapOf("a" to 2, "b" to 3))!!.jsonPrimitive.int)
        db.close()
    }

    @Test
    fun storage() = runBlocking {
        val admin = Stopalava(url, serviceKey)
        admin.storage.createBucket("kt-files", public = true)
        val b = admin.storage.from("kt-files")
        b.upload("docs/hello world.txt", "hi there".toByteArray(), "text/plain")
        assertEquals("hi there", b.download("docs/hello world.txt").decodeToString())
        assertEquals(listOf("docs/hello world.txt"), b.list("docs/").map { it.jsonObject["name"]!!.jsonPrimitive.content })
        b.copy("docs/hello world.txt", "docs/copy.txt")
        b.move("docs/copy.txt", "archive/copy.txt")
        assertEquals("hi there", b.download("archive/copy.txt").decodeToString())
        assertEquals("hi there", get(b.createSignedUrl("docs/hello world.txt", 60)))
        assertEquals("hi there", get(b.getPublicUrl("docs/hello world.txt")))
        val up = b.createSignedUploadUrl("uploads/u.txt")
        b.uploadToSignedUrl("uploads/u.txt", up.token, "via signed url".toByteArray(), "text/plain")
        assertEquals("via signed url", b.download("uploads/u.txt").decodeToString())
        b.remove(listOf("docs/hello world.txt", "archive/copy.txt", "uploads/u.txt"))
        assertEquals(0, b.list().size)
        admin.storage.deleteBucket("kt-files")
        admin.close()
    }

    @Test
    fun `edge functions`() = runBlocking {
        if (info["functions"]!!.jsonPrimitive.boolean.not()) return@runBlocking
        val db = Stopalava(url, anonKey)
        db.auth.signInAnonymously()
        val out = db.functions.invokeJson("echo", mapOf("x" to 1)).jsonObject
        assertEquals("POST", out["method"]!!.jsonPrimitive.content)
        assertEquals(1, out["body"]!!.jsonObject["x"]!!.jsonPrimitive.int)
        assertTrue(out["auth"]!!.jsonPrimitive.boolean)
        val streamed = db.functions.stream("echo", mapOf("y" to 2)).toList().fold(ByteArray(0)) { a, c -> a + c }
        assertTrue("\"y\":2" in streamed.decodeToString())
        db.close()
    }

    @Test
    fun `realtime changes, broadcast and presence`() = runBlocking {
        val db = Stopalava(url, anonKey)
        db.auth.signUp(email = email(), password = PW)
        val change = CompletableDeferred<JsonObject>()
        val unsubscribe = db.realtime.subscribe("todos", event = "INSERT") { change.complete(it) }
        db.from("todos").insert(mapOf("title" to "live!")).execute()
        val c = withTimeout(10_000) { change.await() }
        assertEquals("INSERT", c["event"]!!.jsonPrimitive.content)
        assertEquals("live!", c["record"]!!.jsonObject["title"]!!.jsonPrimitive.content)
        unsubscribe()

        val heard = CompletableDeferred<JsonObject>()
        val synced = CompletableDeferred<Unit>()
        val room = db.channel("room:kotlin", broadcastSelf = true, broadcastAck = true)
        room.onBroadcast("hello") { heard.complete(it) }
        room.onPresence("sync") { if (room.presenceState().isNotEmpty()) synced.complete(Unit) }
        assertEquals(ChannelStatus.SUBSCRIBED, room.subscribe())
        assertTrue(room.track(mapOf("name" to "Ada")))
        withTimeout(10_000) { synced.await() }
        assertEquals("Ada", room.presenceState().values.first().first()["name"]!!.jsonPrimitive.content)
        assertTrue(room.send("hello", mapOf("text" to "hi")))
        assertEquals("hi", withTimeout(10_000) { heard.await() }["payload"]!!.jsonObject["text"]!!.jsonPrimitive.content)
        room.unsubscribe()
        db.close()
    }
}
