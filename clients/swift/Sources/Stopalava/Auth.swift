import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif

public enum AuthEvent: String, Sendable {
    case signedIn = "SIGNED_IN"
    case signedOut = "SIGNED_OUT"
    case tokenRefreshed = "TOKEN_REFRESHED"
    case userUpdated = "USER_UPDATED"
    case passwordRecovery = "PASSWORD_RECOVERY"
    case mfaChallengeVerified = "MFA_CHALLENGE_VERIFIED"
}

public struct Session: Codable, Sendable {
    public var accessToken: String
    public var refreshToken: String
    public var expiresIn: Int
    /// Unix seconds.
    public var expiresAt: Int
    public var user: JSONValue
    public var tokenType: String

    enum CodingKeys: String, CodingKey {
        case accessToken = "access_token", refreshToken = "refresh_token", expiresIn = "expires_in"
        case expiresAt = "expires_at", user, tokenType = "token_type"
    }

    init(json: JSONValue) throws {
        guard let access = json["access_token"]?.stringValue, let refresh = json["refresh_token"]?.stringValue else {
            throw StopalavaError("Invalid session response", code: "invalid_response")
        }
        accessToken = access
        refreshToken = refresh
        expiresIn = json["expires_in"]?.intValue ?? 3600
        expiresAt = json["expires_at"]?.intValue ?? Int(Date().timeIntervalSince1970) + expiresIn
        user = json["user"] ?? .null
        tokenType = json["token_type"]?.stringValue ?? "bearer"
    }

    /// Refresh the access token when it has less than this many seconds left.
    static let refreshMargin = 30
    var isExpiring: Bool { expiresAt - Int(Date().timeIntervalSince1970) < Session.refreshMargin }

    /// The access token's claims (decoded, not verified: the server verifies them).
    public var claims: JSONValue {
        let parts = accessToken.split(separator: ".")
        guard parts.count > 1 else { return .null }
        var b64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64) else { return .null }
        return (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .null
    }
}

public struct AuthChange: Sendable {
    public let event: AuthEvent
    public let session: Session?
}

/// Where to keep the session between launches (e.g. the Keychain). Default: memory only.
public protocol SessionStorage: Sendable {
    func read(_ key: String) async -> String?
    func write(_ key: String, _ value: String) async
    func delete(_ key: String) async
}

public actor MemorySessionStorage: SessionStorage {
    public private(set) var data: [String: String] = [:]
    public init() {}
    public func read(_ key: String) async -> String? { data[key] }
    public func write(_ key: String, _ value: String) async { data[key] = value }
    public func delete(_ key: String) async { data[key] = nil }
}

private func base64url(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

private func randomBytes(_ n: Int) -> Data {
    var g = SystemRandomNumberGenerator()
    return Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &g) })
}

/// Sign-up, sign-in and the user's session. Access tokens are refreshed automatically.
public actor AuthClient {
    private let http: Http
    private let storage: SessionStorage
    private let storageKey: String
    private let autoRefreshToken: Bool
    private var session: Session?
    private var restored = false
    private var refreshing: Task<Session, Error>?
    private var listeners: [UUID: AsyncStream<AuthChange>.Continuation] = [:]

    public nonisolated let mfa: MfaApi
    public nonisolated let admin: AdminApi

    init(http: Http, storage: SessionStorage, storageKey: String, autoRefreshToken: Bool) {
        self.http = http
        self.storage = storage
        self.storageKey = storageKey
        self.autoRefreshToken = autoRefreshToken
        mfa = MfaApi(http: http)
        admin = AdminApi(http: http)
        mfa.auth = self
    }

    /// Sign-in, sign-out, refresh and user-update events.
    public func onAuthStateChange() -> AsyncStream<AuthChange> {
        let id = UUID()
        return AsyncStream { continuation in
            listeners[id] = continuation
            continuation.onTermination = { [weak self] _ in Task { await self?.removeListener(id) } }
        }
    }

    private func removeListener(_ id: UUID) { listeners[id] = nil }

    private func restore() async {
        if restored { return }
        restored = true
        guard let raw = await storage.read(storageKey), let data = raw.data(using: .utf8) else { return }
        if let s = try? JSONDecoder().decode(Session.self, from: data) { session = s } else { await storage.delete(storageKey) }
    }

    /// The session as last known, without refreshing.
    public var currentSession: Session? { session }

    /// The current access token, refreshed first if it is about to expire.
    public func accessToken() async throws -> String? {
        await restore()
        guard let s = session else { return nil }
        if autoRefreshToken && s.isExpiring {
            do {
                _ = try await refreshSession()
            } catch let e as StopalavaError where [400, 401, 403].contains(e.status) {
                await setSession(nil, .signedOut)
                return nil
            }
        }
        return session?.accessToken
    }

    public func getSession() async throws -> Session? {
        _ = try await accessToken()
        return session
    }

    /// Exchange the refresh token for new tokens. Concurrent calls share one request.
    @discardableResult
    public func refreshSession() async throws -> Session {
        if let running = refreshing { return try await running.value }
        let task = Task { () throws -> Session in
            await self.restore()
            guard let s = self.session else { throw StopalavaError("Not signed in", status: 401, code: "not_signed_in") }
            let data = try await self.http.json("POST", "/auth/v1/token", body: ["refresh_token": .string(s.refreshToken)],
                                                query: [("grant_type", "refresh_token")], anonymous: true)
            return try await self.setSession(Session(json: data), .tokenRefreshed)!
        }
        refreshing = task
        defer { refreshing = nil }
        return try await task.value
    }

    /// Restore a session from a refresh token your app stored elsewhere.
    @discardableResult
    public func setSession(refreshToken: String) async throws -> Session {
        restored = true
        session = try Session(json: ["access_token": "", "refresh_token": .string(refreshToken), "expires_at": 0])
        return try await refreshSession()
    }

    /// Test hook: pretend the access token is about to expire.
    public func expireAccessToken() { session?.expiresAt = Int(Date().timeIntervalSince1970) }

    @discardableResult
    func setSession(_ s: Session?, _ event: AuthEvent) async -> Session? {
        session = s
        restored = true
        if let s, let data = try? JSONEncoder().encode(s) {
            await storage.write(storageKey, String(decoding: data, as: UTF8.self))
        } else {
            await storage.delete(storageKey)
        }
        for c in listeners.values { c.yield(AuthChange(event: event, session: s)) }
        return s
    }

    private func grant(_ grant: String, _ body: JSONValue) async throws -> Session {
        let data = try await http.json("POST", "/auth/v1/token", body: body, query: [("grant_type", grant)], anonymous: true)
        return await setSession(try Session(json: data), .signedIn)!
    }

    // MARK: Sign up / sign in

    /// Create an account. The session is nil until the email or phone is confirmed.
    public func signUp(email: String? = nil, phone: String? = nil, password: String, data: JSONValue? = nil,
                       redirectTo: String? = nil) async throws -> (user: JSONValue, session: Session?) {
        let res = try await http.json("POST", "/auth/v1/signup", body: object([
            ("email", str(email)), ("phone", str(phone)), ("password", .string(password)), ("data", data), ("redirect_to", str(redirectTo)),
        ]), anonymous: true)
        if res["access_token"] != nil { return (res["user"] ?? .null, await setSession(try Session(json: res), .signedIn)) }
        return (res["user"] ?? .null, nil)
    }

    @discardableResult
    public func signInWithPassword(email: String? = nil, phone: String? = nil, password: String) async throws -> Session {
        try await grant("password", object([("email", str(email)), ("phone", str(phone)), ("password", .string(password))]))
    }

    @discardableResult
    public func signInAnonymously(data: JSONValue? = nil) async throws -> Session {
        let res = try await http.json("POST", "/auth/v1/signup", body: object([("data", data)]), anonymous: true)
        return await setSession(try Session(json: res), .signedIn)!
    }

    /// Email a magic link and code, or text a code to a phone. Finish with `verifyOtp`.
    public func signInWithOtp(email: String? = nil, phone: String? = nil, shouldCreateUser: Bool = true,
                              redirectTo: String? = nil, data: JSONValue? = nil) async throws {
        _ = try await http.json("POST", "/auth/v1/otp", body: object([
            ("email", str(email)), ("phone", str(phone)), ("create_user", .bool(shouldCreateUser)),
            ("redirect_to", str(redirectTo)), ("data", data),
        ]), anonymous: true)
    }

    /// `type`: email, signup, magiclink, recovery, invite, email_change, sms or phone_change.
    @discardableResult
    public func verifyOtp(type: String, token: String? = nil, email: String? = nil, phone: String? = nil,
                          tokenHash: String? = nil) async throws -> Session {
        let res = try await http.json("POST", "/auth/v1/verify", body: object([
            ("type", .string(type)), ("token", str(token)), ("email", str(email)), ("phone", str(phone)), ("token_hash", str(tokenHash)),
        ]), anonymous: true)
        return await setSession(try Session(json: res), type == "recovery" ? .passwordRecovery : .signedIn)!
    }

    /// Sign in with an ID token from a provider's own SDK, e.g. Sign in with Apple
    /// (`ASAuthorizationAppleIDCredential.identityToken`). If you passed a hashed nonce to the
    /// provider, pass the raw `nonce` here. Each token works once.
    @discardableResult
    public func signInWithIdToken(provider: String, idToken: String, nonce: String? = nil) async throws -> Session {
        try await grant("id_token", object([("provider", .string(provider)), ("id_token", .string(idToken)), ("nonce", str(nonce))]))
    }

    /// The URL that starts an OAuth sign-in (PKCE). Open it with `ASWebAuthenticationSession`;
    /// the provider redirects to `redirectTo` with `?code=`, which you pass to `exchangeCodeForSession`.
    public func getOAuthSignInURL(provider: String, redirectTo: String? = nil, scopes: String? = nil) async -> URL {
        let verifier = base64url(randomBytes(32))
        await storage.write("\(storageKey).code_verifier", verifier)
        var q = [("provider", provider), ("code_challenge", Self.s256(verifier)), ("code_challenge_method", "s256")]
        if let redirectTo { q.append(("redirect_to", redirectTo)) }
        if let scopes { q.append(("scopes", scopes)) }
        return http.url("/auth/v1/authorize", query: q)
    }

    static func s256(_ v: String) -> String {
        #if canImport(CryptoKit)
        return base64url(Data(SHA256.hash(data: Data(v.utf8))))
        #else
        return base64url(sha256(Data(v.utf8)))
        #endif
    }

    @discardableResult
    public func exchangeCodeForSession(_ authCode: String) async throws -> Session {
        guard let verifier = await storage.read("\(storageKey).code_verifier") else {
            throw StopalavaError("No PKCE code verifier: call getOAuthSignInURL first", status: 400, code: "pkce_missing")
        }
        let s = try await grant("pkce", ["auth_code": .string(authCode), "code_verifier": .string(verifier)])
        await storage.delete("\(storageKey).code_verifier")
        return s
    }

    public func resetPasswordForEmail(_ email: String, redirectTo: String? = nil) async throws {
        _ = try await http.json("POST", "/auth/v1/recover", body: object([("email", .string(email)), ("redirect_to", str(redirectTo))]), anonymous: true)
    }

    /// `type`: signup, email_change, sms or phone_change.
    public func resend(type: String, email: String? = nil, phone: String? = nil) async throws {
        _ = try await http.json("POST", "/auth/v1/resend", body: object([("type", .string(type)), ("email", str(email)), ("phone", str(phone))]), anonymous: true)
    }

    // MARK: The signed-in user

    public func getUser() async throws -> JSONValue { try await http.json("GET", "/auth/v1/user") }

    /// Change email (confirmed at the new address), phone (confirmed by SMS), password or metadata.
    @discardableResult
    public func updateUser(email: String? = nil, phone: String? = nil, password: String? = nil, data: JSONValue? = nil) async throws -> JSONValue {
        let user = try await http.json("PUT", "/auth/v1/user", body: object([
            ("email", str(email)), ("phone", str(phone)), ("password", str(password)), ("data", data),
        ]))
        if var s = session {
            s.user = user
            await setSession(s, .userUpdated)
        }
        return user
    }

    public func listSessions() async throws -> JSONValue { try await http.json("GET", "/auth/v1/sessions") }

    public func revokeSession(_ id: String) async throws { _ = try await http.json("DELETE", "/auth/v1/sessions/\(id)") }

    public func unlinkIdentity(_ identityId: String) async throws { _ = try await http.json("DELETE", "/auth/v1/user/identities/\(identityId)") }

    /// `scope`: local (this session), global (every session) or others.
    public func signOut(scope: String = "local") async throws {
        await restore()
        if let token = session?.accessToken, !token.isEmpty {
            do {
                _ = try await http.json("POST", "/auth/v1/logout", query: [("scope", scope)], token: token)
            } catch let e as StopalavaError where e.status == 401 || e.status == 403 {
                // already signed out on the server
            } catch {
                if scope != "others" { await setSession(nil, .signedOut) }
                throw error
            }
        }
        if scope != "others" { await setSession(nil, .signedOut) }
    }
}

/// Multi-factor authentication with authenticator apps (TOTP).
public final class MfaApi: @unchecked Sendable {
    private let http: Http
    weak var auth: AuthClient?
    init(http: Http) { self.http = http }

    /// Returns {id, totp: {secret, uri}}: show the uri as a QR code, then verify a code.
    public func enroll(friendlyName: String? = nil, issuer: String? = nil) async throws -> JSONValue {
        try await http.json("POST", "/auth/v1/factors", body: object([("factor_type", "totp"), ("friendly_name", str(friendlyName)), ("issuer", str(issuer))]))
    }

    public func challenge(factorId: String) async throws -> JSONValue {
        try await http.json("POST", "/auth/v1/factors/\(factorId)/challenge", body: [:])
    }

    @discardableResult
    public func verify(factorId: String, challengeId: String, code: String) async throws -> Session {
        let res = try await http.json("POST", "/auth/v1/factors/\(factorId)/verify", body: ["challenge_id": .string(challengeId), "code": .string(code)])
        let s = try Session(json: res)
        await auth?.setSession(s, .mfaChallengeVerified)
        return s
    }

    @discardableResult
    public func challengeAndVerify(factorId: String, code: String) async throws -> Session {
        let c = try await challenge(factorId: factorId)
        return try await verify(factorId: factorId, challengeId: c["id"]?.stringValue ?? "", code: code)
    }

    public func unenroll(factorId: String) async throws { _ = try await http.json("DELETE", "/auth/v1/factors/\(factorId)") }
    public func listFactors() async throws -> JSONValue { try await http.json("GET", "/auth/v1/factors") }
    public func getAuthenticatorAssuranceLevel() async throws -> JSONValue { try await http.json("GET", "/auth/v1/factors/aal") }
}

/// User administration. Needs a client created with the service_role key (server-side only).
public final class AdminApi: Sendable {
    private let http: Http
    init(http: Http) { self.http = http }

    public func listUsers(page: Int = 1, perPage: Int = 50) async throws -> [JSONValue] {
        try await http.json("GET", "/auth/v1/admin/users", query: [("page", "\(page)"), ("per_page", "\(perPage)")])["users"]?.arrayValue ?? []
    }
    public func getUserById(_ id: String) async throws -> JSONValue { try await http.json("GET", "/auth/v1/admin/users/\(id)") }
    /// email or phone, and optionally password, email_confirm, phone_confirm, user_metadata, app_metadata.
    public func createUser(_ attributes: JSONValue) async throws -> JSONValue { try await http.json("POST", "/auth/v1/admin/users", body: attributes) }
    /// user_metadata, app_metadata, email_confirm, phone, phone_confirm, or ban_duration (seconds or "none").
    public func updateUserById(_ id: String, _ attributes: JSONValue) async throws -> JSONValue {
        try await http.json("PUT", "/auth/v1/admin/users/\(id)", body: attributes)
    }
    public func deleteUser(_ id: String) async throws { _ = try await http.json("DELETE", "/auth/v1/admin/users/\(id)") }
    public func inviteUserByEmail(_ email: String, data: JSONValue? = nil, redirectTo: String? = nil) async throws -> JSONValue {
        try await http.json("POST", "/auth/v1/invite", body: object([("email", .string(email)), ("data", data), ("redirect_to", str(redirectTo))]))
    }
    public func generateLink(type: String, email: String, newEmail: String? = nil, redirectTo: String? = nil) async throws -> JSONValue {
        try await http.json("POST", "/auth/v1/admin/generate_link", body: object([
            ("type", .string(type)), ("email", .string(email)), ("new_email", str(newEmail)), ("redirect_to", str(redirectTo)),
        ]))
    }
}
