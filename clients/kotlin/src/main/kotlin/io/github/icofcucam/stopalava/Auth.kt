package io.github.icofcucam.stopalava

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerialName
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

public enum class AuthEvent { SIGNED_IN, SIGNED_OUT, TOKEN_REFRESHED, USER_UPDATED, PASSWORD_RECOVERY, MFA_CHALLENGE_VERIFIED }

@Serializable
public data class Session(
    @SerialName("access_token") val accessToken: String,
    @SerialName("refresh_token") val refreshToken: String,
    @SerialName("expires_in") val expiresIn: Long = 3600,
    /** Unix seconds. */
    @SerialName("expires_at") var expiresAt: Long = 0,
    val user: JsonObject = JsonObject(emptyMap()),
    @SerialName("token_type") val tokenType: String = "bearer",
) {
    internal val isExpiring: Boolean get() = expiresAt - System.currentTimeMillis() / 1000 < REFRESH_MARGIN_SEC

    /** The access token's claims (decoded, not verified: the server verifies them). */
    val claims: JsonObject
        get() = json.parseToJsonElement(Base64.getUrlDecoder().decode(accessToken.split('.')[1]).decodeToString()).jsonObject

    internal companion object {
        /** Refresh the access token when it has less than this left. */
        const val REFRESH_MARGIN_SEC = 30

        fun from(e: JsonElement?): Session {
            val o = e!!.jsonObject
            val expiresIn = o["expires_in"]?.jsonPrimitive?.long ?: 3600
            return Session(
                accessToken = o["access_token"]!!.jsonPrimitive.content,
                refreshToken = o["refresh_token"]!!.jsonPrimitive.content,
                expiresIn = expiresIn,
                expiresAt = o["expires_at"]?.jsonPrimitive?.long ?: (System.currentTimeMillis() / 1000 + expiresIn),
                user = o["user"]?.jsonObject ?: JsonObject(emptyMap()),
            )
        }
    }
}

public data class AuthChange(val event: AuthEvent, val session: Session?)

/** Where to keep the session between app launches (e.g. EncryptedSharedPreferences). Default: memory only. */
public interface SessionStorage {
    public suspend fun read(key: String): String?
    public suspend fun write(key: String, value: String)
    public suspend fun delete(key: String)
}

public class MemorySessionStorage : SessionStorage {
    public val data: MutableMap<String, String> = java.util.concurrent.ConcurrentHashMap()
    override suspend fun read(key: String): String? = data[key]
    override suspend fun write(key: String, value: String) { data[key] = value }
    override suspend fun delete(key: String) { data.remove(key) }
}

/** Build a JSON object, leaving out nulls. */
internal fun obj(vararg pairs: Pair<String, Any?>): JsonObject = buildJsonObject {
    for ((k, v) in pairs) if (v != null) put(k, toJson(v))
}

internal fun toJson(v: Any?): JsonElement = when (v) {
    null -> JsonNull
    is JsonElement -> v
    is String -> JsonPrimitive(v)
    is Number -> JsonPrimitive(v)
    is Boolean -> JsonPrimitive(v)
    is Map<*, *> -> JsonObject(v.entries.associate { (k, x) -> k.toString() to toJson(x) })
    is Iterable<*> -> JsonArray(v.map { toJson(it) })
    is Array<*> -> JsonArray(v.map { toJson(it) })
    else -> JsonPrimitive(v.toString())
}

private fun b64url(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

/** Sign-up, sign-in and the user's session. Access tokens are refreshed automatically. */
public class AuthClient internal constructor(
    private val http: Http,
    private val storage: SessionStorage,
    private val storageKey: String,
    private val autoRefreshToken: Boolean,
) {
    private val lock = Mutex()
    private var session: Session? = null
    private var restored = false
    private val _events = MutableSharedFlow<AuthChange>(extraBufferCapacity = 64)

    /** Sign-in, sign-out, refresh and user-update events. */
    public val events: SharedFlow<AuthChange> get() = _events

    public val mfa: MfaApi = MfaApi(http, this)
    public val admin: AdminApi = AdminApi(http)

    /** The session as last known, without refreshing. */
    public val currentSession: Session? get() = session

    private suspend fun restore() {
        if (restored) return
        restored = true
        val raw = storage.read(storageKey) ?: return
        session = try { json.decodeFromString(Session.serializer(), raw) } catch (_: Exception) { storage.delete(storageKey); null }
    }

    /** The current access token, refreshed first if it is about to expire. */
    public suspend fun accessToken(): String? {
        lock.withLock {
            restore()
            val s = session ?: return null
            if (autoRefreshToken && s.isExpiring) {
                try {
                    refreshLocked()
                } catch (e: StopalavaException) {
                    if (e.status in setOf(400, 401, 403)) {
                        setSession(null, AuthEvent.SIGNED_OUT)
                        return null
                    }
                    throw e
                }
            }
            return session?.accessToken
        }
    }

    public suspend fun getSession(): Session? {
        accessToken()
        return session
    }

    /** Exchange the refresh token for new tokens. */
    public suspend fun refreshSession(): Session = lock.withLock { refreshLocked() }

    /** Restore a session from a refresh token your app stored elsewhere. */
    public suspend fun setSession(refreshToken: String): Session = lock.withLock {
        restored = true
        session = Session(accessToken = "", refreshToken = refreshToken)
        refreshLocked()
    }

    private suspend fun refreshLocked(): Session {
        restore()
        val s = session ?: throw StopalavaException("Not signed in", 401, "not_signed_in")
        val data = http.requestJson("POST", "/auth/v1/token", obj("refresh_token" to s.refreshToken),
            query = listOf("grant_type" to "refresh_token"), anonymous = true)
        return setSession(Session.from(data), AuthEvent.TOKEN_REFRESHED)!!
    }

    internal suspend fun setSession(s: Session?, event: AuthEvent): Session? {
        session = s
        restored = true
        if (s == null) storage.delete(storageKey) else storage.write(storageKey, json.encodeToString(Session.serializer(), s))
        _events.tryEmit(AuthChange(event, s))
        return s
    }

    private suspend fun grant(grant: String, body: JsonObject): Session {
        val data = http.requestJson("POST", "/auth/v1/token", body, query = listOf("grant_type" to grant), anonymous = true)
        return setSession(Session.from(data), AuthEvent.SIGNED_IN)!!
    }

    // ------------------------------------------------------------------ sign up / sign in

    public data class SignUpResult(val user: JsonObject, val session: Session?)

    /** Create an account. The session is null until the email or phone is confirmed. */
    public suspend fun signUp(
        email: String? = null,
        phone: String? = null,
        password: String,
        data: Map<String, Any?>? = null,
        redirectTo: String? = null,
    ): SignUpResult {
        val res = http.requestJson("POST", "/auth/v1/signup",
            obj("email" to email, "phone" to phone, "password" to password, "data" to data, "redirect_to" to redirectTo),
            anonymous = true)!!.jsonObject
        val user = res["user"]!!.jsonObject
        return if ("access_token" in res) SignUpResult(user, setSession(Session.from(res), AuthEvent.SIGNED_IN)) else SignUpResult(user, null)
    }

    public suspend fun signInWithPassword(email: String? = null, phone: String? = null, password: String): Session =
        grant("password", obj("email" to email, "phone" to phone, "password" to password))

    public suspend fun signInAnonymously(data: Map<String, Any?>? = null): Session {
        val res = http.requestJson("POST", "/auth/v1/signup", obj("data" to data), anonymous = true)
        return setSession(Session.from(res), AuthEvent.SIGNED_IN)!!
    }

    /** Email a magic link and code, or text a code to a phone. Finish with [verifyOtp]. */
    public suspend fun signInWithOtp(
        email: String? = null,
        phone: String? = null,
        shouldCreateUser: Boolean = true,
        redirectTo: String? = null,
        data: Map<String, Any?>? = null,
    ) {
        http.request("POST", "/auth/v1/otp",
            obj("email" to email, "phone" to phone, "create_user" to shouldCreateUser, "redirect_to" to redirectTo, "data" to data),
            anonymous = true)
    }

    /** [type]: email, signup, magiclink, recovery, invite, email_change, sms or phone_change. */
    public suspend fun verifyOtp(type: String, token: String? = null, email: String? = null, phone: String? = null, tokenHash: String? = null): Session {
        val res = http.requestJson("POST", "/auth/v1/verify",
            obj("type" to type, "token" to token, "email" to email, "phone" to phone, "token_hash" to tokenHash), anonymous = true)
        return setSession(Session.from(res), if (type == "recovery") AuthEvent.PASSWORD_RECOVERY else AuthEvent.SIGNED_IN)!!
    }

    /**
     * Sign in with an ID token from a provider's own SDK (Google Sign-In / Credential Manager, Sign in with Apple...).
     * If you passed a hashed nonce to the provider, pass the raw [nonce] here. Each token works once.
     */
    public suspend fun signInWithIdToken(provider: String, idToken: String, nonce: String? = null): Session =
        grant("id_token", obj("provider" to provider, "id_token" to idToken, "nonce" to nonce))

    /**
     * The URL that starts an OAuth sign-in (PKCE). Open it in a Custom Tab; the provider redirects
     * to [redirectTo] with `?code=`, which you pass to [exchangeCodeForSession].
     */
    public suspend fun getOAuthSignInUrl(provider: String, redirectTo: String? = null, scopes: String? = null): String {
        val verifier = b64url(ByteArray(32).also { SecureRandom().nextBytes(it) })
        storage.write("$storageKey.code_verifier", verifier)
        val challenge = b64url(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()))
        val q = mutableListOf("provider" to provider, "code_challenge" to challenge, "code_challenge_method" to "s256")
        if (redirectTo != null) q += "redirect_to" to redirectTo
        if (scopes != null) q += "scopes" to scopes
        return http.url("/auth/v1/authorize", q).toString()
    }

    public suspend fun exchangeCodeForSession(authCode: String): Session {
        val verifier = storage.read("$storageKey.code_verifier")
            ?: throw StopalavaException("No PKCE code verifier: call getOAuthSignInUrl first", 400, "pkce_missing")
        val s = grant("pkce", obj("auth_code" to authCode, "code_verifier" to verifier))
        storage.delete("$storageKey.code_verifier")
        return s
    }

    public suspend fun resetPasswordForEmail(email: String, redirectTo: String? = null) {
        http.request("POST", "/auth/v1/recover", obj("email" to email, "redirect_to" to redirectTo), anonymous = true)
    }

    /** [type]: signup, email_change, sms or phone_change. */
    public suspend fun resend(type: String, email: String? = null, phone: String? = null) {
        http.request("POST", "/auth/v1/resend", obj("type" to type, "email" to email, "phone" to phone), anonymous = true)
    }

    // ------------------------------------------------------------------ the signed-in user

    public suspend fun getUser(): JsonObject = http.requestJson("GET", "/auth/v1/user")!!.jsonObject

    /** Change email (confirmed at the new address), phone (confirmed by SMS), password or metadata. */
    public suspend fun updateUser(email: String? = null, phone: String? = null, password: String? = null, data: Map<String, Any?>? = null): JsonObject {
        val user = http.requestJson("PUT", "/auth/v1/user",
            obj("email" to email, "phone" to phone, "password" to password, "data" to data))!!.jsonObject
        lock.withLock { session?.let { setSession(it.copy(user = user), AuthEvent.USER_UPDATED) } }
        return user
    }

    public suspend fun listSessions(): JsonArray = http.requestJson("GET", "/auth/v1/sessions")!!.jsonArray

    public suspend fun revokeSession(id: String) {
        http.request("DELETE", "/auth/v1/sessions/$id")
    }

    public suspend fun unlinkIdentity(identityId: String) {
        http.request("DELETE", "/auth/v1/user/identities/$identityId")
    }

    /** [scope]: local (this session), global (every session) or others. */
    public suspend fun signOut(scope: String = "local") {
        lock.withLock { restore() }
        val token = session?.accessToken?.takeIf { it.isNotEmpty() }
        try {
            if (token != null) http.request("POST", "/auth/v1/logout", query = listOf("scope" to scope), token = token)
        } catch (e: StopalavaException) {
            if (e.status != 401 && e.status != 403) throw e
        } finally {
            if (scope != "others") lock.withLock { setSession(null, AuthEvent.SIGNED_OUT) }
        }
    }
}

/** Multi-factor authentication with authenticator apps (TOTP). */
public class MfaApi internal constructor(private val http: Http, private val auth: AuthClient) {
    /** Returns {id, totp: {secret, uri}}: show the uri as a QR code, then verify a code. */
    public suspend fun enroll(friendlyName: String? = null, issuer: String? = null): JsonObject =
        http.requestJson("POST", "/auth/v1/factors", obj("factor_type" to "totp", "friendly_name" to friendlyName, "issuer" to issuer))!!.jsonObject

    public suspend fun challenge(factorId: String): JsonObject =
        http.requestJson("POST", "/auth/v1/factors/$factorId/challenge", JsonObject(emptyMap()))!!.jsonObject

    public suspend fun verify(factorId: String, challengeId: String, code: String): Session {
        val res = http.requestJson("POST", "/auth/v1/factors/$factorId/verify", obj("challenge_id" to challengeId, "code" to code))
        return auth.setSession(Session.from(res), AuthEvent.MFA_CHALLENGE_VERIFIED)!!
    }

    public suspend fun challengeAndVerify(factorId: String, code: String): Session =
        verify(factorId, challenge(factorId)["id"]!!.jsonPrimitive.content, code)

    public suspend fun unenroll(factorId: String) {
        http.request("DELETE", "/auth/v1/factors/$factorId")
    }

    public suspend fun listFactors(): JsonArray = http.requestJson("GET", "/auth/v1/factors")!!.jsonArray

    public suspend fun getAuthenticatorAssuranceLevel(): JsonObject = http.requestJson("GET", "/auth/v1/factors/aal")!!.jsonObject
}

/** User administration. Needs a client created with the service_role key (server-side only). */
public class AdminApi internal constructor(private val http: Http) {
    public suspend fun listUsers(page: Int = 1, perPage: Int = 50): JsonArray =
        http.requestJson("GET", "/auth/v1/admin/users", query = listOf("page" to "$page", "per_page" to "$perPage"))!!
            .jsonObject["users"]!!.jsonArray

    public suspend fun getUserById(id: String): JsonObject = http.requestJson("GET", "/auth/v1/admin/users/$id")!!.jsonObject

    /** email or phone, and optionally password, email_confirm, phone_confirm, user_metadata, app_metadata. */
    public suspend fun createUser(attributes: Map<String, Any?>): JsonObject =
        http.requestJson("POST", "/auth/v1/admin/users", toJson(attributes))!!.jsonObject

    /** user_metadata, app_metadata, email_confirm, phone, phone_confirm, or ban_duration (seconds or "none"). */
    public suspend fun updateUserById(id: String, attributes: Map<String, Any?>): JsonObject =
        http.requestJson("PUT", "/auth/v1/admin/users/$id", toJson(attributes))!!.jsonObject

    public suspend fun deleteUser(id: String) {
        http.request("DELETE", "/auth/v1/admin/users/$id")
    }

    public suspend fun inviteUserByEmail(email: String, data: Map<String, Any?>? = null, redirectTo: String? = null): JsonObject =
        http.requestJson("POST", "/auth/v1/invite", obj("email" to email, "data" to data, "redirect_to" to redirectTo))!!.jsonObject

    public suspend fun generateLink(type: String, email: String, newEmail: String? = null, redirectTo: String? = null): JsonObject =
        http.requestJson("POST", "/auth/v1/admin/generate_link",
            obj("type" to type, "email" to email, "new_email" to newEmail, "redirect_to" to redirectTo))!!.jsonObject
}

