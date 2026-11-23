import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';

import 'errors.dart';
import 'http.dart';
import 'types.dart';

enum AuthEvent { signedIn, signedOut, tokenRefreshed, userUpdated, passwordRecovery, mfaChallengeVerified }

/// Refresh the access token when it has less than this left.
const _refreshMargin = Duration(seconds: 30);

class Session {
  Session({
    required this.accessToken,
    required this.refreshToken,
    required this.expiresIn,
    required this.expiresAt,
    this.user = const {},
    this.tokenType = 'bearer',
  });

  factory Session.fromJson(Json j) {
    final expiresIn = (j['expires_in'] as num?)?.toInt() ?? 3600;
    return Session(
      accessToken: j['access_token'] as String,
      refreshToken: j['refresh_token'] as String,
      expiresIn: expiresIn,
      expiresAt: (j['expires_at'] as num?)?.toInt() ?? DateTime.now().millisecondsSinceEpoch ~/ 1000 + expiresIn,
      user: (j['user'] as Json?) ?? const {},
      tokenType: (j['token_type'] as String?) ?? 'bearer',
    );
  }

  final String accessToken;
  final String refreshToken;
  final int expiresIn;

  /// Unix seconds.
  int expiresAt;
  Json user;
  final String tokenType;

  bool get isExpiring =>
      DateTime.fromMillisecondsSinceEpoch(expiresAt * 1000).difference(DateTime.now()) < _refreshMargin;

  /// The access token's claims (decoded, not verified: the server verifies them).
  Json get claims => jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(accessToken.split('.')[1])))) as Json;

  Json toJson() => {
        'access_token': accessToken,
        'refresh_token': refreshToken,
        'expires_in': expiresIn,
        'expires_at': expiresAt,
        'user': user,
        'token_type': tokenType,
      };
}

/// Where to keep the session between app launches (e.g. flutter_secure_storage). Default: memory only.
abstract class SessionStorage {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

class MemorySessionStorage implements SessionStorage {
  final Map<String, String> data = {};
  @override
  Future<String?> read(String key) async => data[key];
  @override
  Future<void> write(String key, String value) async => data[key] = value;
  @override
  Future<void> delete(String key) async => data.remove(key);
}

class AuthChange {
  AuthChange(this.event, this.session);
  final AuthEvent event;
  final Session? session;
}

String _b64url(List<int> b) => base64Url.encode(b).replaceAll('=', '');

/// Sign-up, sign-in and the user's session. Access tokens are refreshed automatically.
class AuthClient {
  AuthClient(this._http, {SessionStorage? storage, this.storageKey = 'stopalava.session', this.autoRefreshToken = true})
      : _storage = storage ?? MemorySessionStorage() {
    mfa = MfaApi._(_http, this);
    admin = AdminApi._(_http);
  }

  final HttpCore _http;
  final SessionStorage _storage;
  final String storageKey;
  final bool autoRefreshToken;
  final _changes = StreamController<AuthChange>.broadcast();
  Session? _session;
  Future<Session>? _refreshing;
  bool _restored = false;
  late final MfaApi mfa;
  late final AdminApi admin;

  /// Sign-in, sign-out, refresh and user-update events.
  Stream<AuthChange> get onAuthStateChange => _changes.stream;

  Future<void> _restore() async {
    if (_restored) return;
    _restored = true;
    final raw = await _storage.read(storageKey);
    if (raw == null) return;
    try {
      _session = Session.fromJson(jsonDecode(raw) as Json);
    } catch (_) {
      await _storage.delete(storageKey);
    }
  }

  /// The current access token, refreshed first if it is about to expire.
  Future<String?> accessToken() async {
    await _restore();
    final s = _session;
    if (s == null) return null;
    if (autoRefreshToken && s.isExpiring) {
      try {
        await refreshSession();
      } on StopalavaException catch (e) {
        if ([400, 401, 403].contains(e.status)) {
          await _setSession(null, AuthEvent.signedOut);
          return null;
        }
        rethrow;
      }
    }
    return _session?.accessToken;
  }

  Future<Session?> getSession() async {
    await accessToken();
    return _session;
  }

  /// The session as last known, without refreshing.
  Session? get currentSession => _session;

  /// Restore a session from tokens your app stored elsewhere (refreshes it).
  Future<Session> setSession(String refreshToken) async {
    _session = Session(accessToken: '', refreshToken: refreshToken, expiresIn: 0, expiresAt: 0);
    _restored = true;
    return refreshSession();
  }

  /// Exchange the refresh token for new tokens. Concurrent calls share one request.
  Future<Session> refreshSession() {
    return _refreshing ??= () async {
      try {
        await _restore();
        final s = _session;
        if (s == null) throw StopalavaException('Not signed in', status: 401, code: 'not_signed_in');
        final data = await _http.requestJson('POST', '/auth/v1/token',
            query: {'grant_type': 'refresh_token'}, json: {'refresh_token': s.refreshToken}, anonymous: true);
        return await _setSession(Session.fromJson(data as Json), AuthEvent.tokenRefreshed);
      } finally {
        _refreshing = null;
      }
    }();
  }

  Future<Session> _setSession(Session? s, AuthEvent event) async {
    _session = s;
    _restored = true;
    if (s == null) {
      await _storage.delete(storageKey);
    } else {
      await _storage.write(storageKey, jsonEncode(s.toJson()));
    }
    _changes.add(AuthChange(event, s));
    return s ?? Session(accessToken: '', refreshToken: '', expiresIn: 0, expiresAt: 0);
  }

  Future<Session> _grant(String grant, Json body) async {
    final data =
        await _http.requestJson('POST', '/auth/v1/token', query: {'grant_type': grant}, json: body, anonymous: true);
    return _setSession(Session.fromJson(data as Json), AuthEvent.signedIn);
  }

  Json _clean(Json m) => {
        for (final e in m.entries)
          if (e.value != null) e.key: e.value,
      };

  // ------------------------------------------------------------------ sign up / sign in

  /// Create an account. The returned session is null until the email or phone is confirmed.
  Future<({Json user, Session? session})> signUp(
      {String? email, String? phone, required String password, Json? data, String? redirectTo}) async {
    final res = await _http.requestJson('POST', '/auth/v1/signup',
        json: _clean({'email': email, 'phone': phone, 'password': password, 'data': data, 'redirect_to': redirectTo}),
        anonymous: true) as Json;
    if (res.containsKey('access_token')) {
      final s = await _setSession(Session.fromJson(res), AuthEvent.signedIn);
      return (user: res['user'] as Json, session: s);
    }
    return (user: res['user'] as Json, session: null);
  }

  Future<Session> signInWithPassword({String? email, String? phone, required String password}) =>
      _grant('password', _clean({'email': email, 'phone': phone, 'password': password}));

  Future<Session> signInAnonymously({Json? data}) async {
    final res = await _http.requestJson('POST', '/auth/v1/signup', json: _clean({'data': data}), anonymous: true);
    return _setSession(Session.fromJson(res as Json), AuthEvent.signedIn);
  }

  /// Email a magic link and code, or text a code to a phone. Finish with [verifyOtp].
  Future<void> signInWithOtp(
      {String? email, String? phone, bool shouldCreateUser = true, String? redirectTo, Json? data}) async {
    await _http.request('POST', '/auth/v1/otp',
        json: _clean({
          'email': email,
          'phone': phone,
          'create_user': shouldCreateUser,
          'redirect_to': redirectTo,
          'data': data,
        }),
        anonymous: true);
  }

  /// [type]: email, signup, magiclink, recovery, invite, email_change, sms or phone_change.
  Future<Session> verifyOtp(
      {required String type, String? token, String? email, String? phone, String? tokenHash}) async {
    final res = await _http.requestJson('POST', '/auth/v1/verify',
        json: _clean({'type': type, 'token': token, 'email': email, 'phone': phone, 'token_hash': tokenHash}),
        anonymous: true);
    return _setSession(
        Session.fromJson(res as Json), type == 'recovery' ? AuthEvent.passwordRecovery : AuthEvent.signedIn);
  }

  /// Sign in with an ID token from a provider's own SDK (Sign in with Apple, Google Sign-In...).
  /// If you passed a hashed nonce to the provider, pass the raw [nonce] here. Each token works once.
  Future<Session> signInWithIdToken({required String provider, required String idToken, String? nonce}) =>
      _grant('id_token', _clean({'provider': provider, 'id_token': idToken, 'nonce': nonce}));

  /// The URL that starts an OAuth sign-in (PKCE). Open it in a browser; the provider redirects to
  /// [redirectTo] with `?code=`, which you pass to [exchangeCodeForSession].
  Future<Uri> getOAuthSignInUrl({required String provider, String? redirectTo, String? scopes}) async {
    final rnd = Random.secure();
    final verifier = _b64url(List<int>.generate(32, (_) => rnd.nextInt(256)));
    await _storage.write('$storageKey.code_verifier', verifier);
    return _http.uri('/auth/v1/authorize', {
      'provider': provider,
      'code_challenge': _b64url(sha256.convert(utf8.encode(verifier)).bytes),
      'code_challenge_method': 's256',
      if (redirectTo != null) 'redirect_to': redirectTo,
      if (scopes != null) 'scopes': scopes,
    });
  }

  Future<Session> exchangeCodeForSession(String authCode) async {
    final verifier = await _storage.read('$storageKey.code_verifier');
    if (verifier == null) {
      throw StopalavaException('No PKCE code verifier: call getOAuthSignInUrl first',
          status: 400, code: 'pkce_missing');
    }
    final s = await _grant('pkce', {'auth_code': authCode, 'code_verifier': verifier});
    await _storage.delete('$storageKey.code_verifier');
    return s;
  }

  Future<void> resetPasswordForEmail(String email, {String? redirectTo}) async {
    await _http.request('POST', '/auth/v1/recover',
        json: _clean({'email': email, 'redirect_to': redirectTo}), anonymous: true);
  }

  /// [type]: signup, email_change, sms or phone_change.
  Future<void> resend({required String type, String? email, String? phone}) async {
    await _http.request('POST', '/auth/v1/resend',
        json: _clean({'type': type, 'email': email, 'phone': phone}), anonymous: true);
  }

  // ------------------------------------------------------------------ the signed-in user

  Future<Json> getUser() async => await _http.requestJson('GET', '/auth/v1/user') as Json;

  /// Change email (confirmed at the new address), phone (confirmed by SMS), password or metadata.
  Future<Json> updateUser({String? email, String? phone, String? password, Json? data}) async {
    final user = await _http.requestJson('PUT', '/auth/v1/user',
        json: _clean({'email': email, 'phone': phone, 'password': password, 'data': data})) as Json;
    final s = _session;
    if (s != null) {
      s.user = user;
      await _setSession(s, AuthEvent.userUpdated);
    }
    return user;
  }

  Future<List<dynamic>> listSessions() async => await _http.requestJson('GET', '/auth/v1/sessions') as List<dynamic>;

  Future<void> revokeSession(String id) async => _http.request('DELETE', '/auth/v1/sessions/$id');

  Future<void> unlinkIdentity(String identityId) async =>
      _http.request('DELETE', '/auth/v1/user/identities/$identityId');

  /// [scope]: local (this session), global (every session) or others.
  Future<void> signOut({String scope = 'local'}) async {
    await _restore();
    final token = _session?.accessToken;
    try {
      if (token != null && token.isNotEmpty) {
        await _http.request('POST', '/auth/v1/logout', query: {'scope': scope}, token: token);
      }
    } on StopalavaException catch (e) {
      if (e.status != 401 && e.status != 403) rethrow;
    } finally {
      if (scope != 'others') await _setSession(null, AuthEvent.signedOut);
    }
  }

  Future<void> dispose() => _changes.close();
}

/// Multi-factor authentication with authenticator apps (TOTP).
class MfaApi {
  MfaApi._(this._http, this._auth);
  final HttpCore _http;
  final AuthClient _auth;

  /// Returns {id, totp: {secret, uri}}: show the uri as a QR code, then verify a code.
  Future<Json> enroll({String? friendlyName, String? issuer}) async =>
      await _http.requestJson('POST', '/auth/v1/factors',
          json: _auth._clean({'factor_type': 'totp', 'friendly_name': friendlyName, 'issuer': issuer})) as Json;

  Future<Json> challenge(String factorId) async =>
      await _http.requestJson('POST', '/auth/v1/factors/$factorId/challenge', json: <String, dynamic>{}) as Json;

  Future<Session> verify({required String factorId, required String challengeId, required String code}) async {
    final res = await _http
        .requestJson('POST', '/auth/v1/factors/$factorId/verify', json: {'challenge_id': challengeId, 'code': code});
    return _auth._setSession(Session.fromJson(res as Json), AuthEvent.mfaChallengeVerified);
  }

  Future<Session> challengeAndVerify({required String factorId, required String code}) async {
    final c = await challenge(factorId);
    return verify(factorId: factorId, challengeId: c['id'] as String, code: code);
  }

  Future<void> unenroll(String factorId) async => _http.request('DELETE', '/auth/v1/factors/$factorId');

  Future<List<dynamic>> listFactors() async => await _http.requestJson('GET', '/auth/v1/factors') as List<dynamic>;

  Future<Json> getAuthenticatorAssuranceLevel() async => await _http.requestJson('GET', '/auth/v1/factors/aal') as Json;
}

/// User administration. Needs a client created with the service_role key (server-side only).
class AdminApi {
  AdminApi._(this._http);
  final HttpCore _http;

  Future<List<dynamic>> listUsers({int page = 1, int perPage = 50}) async =>
      (await _http.requestJson('GET', '/auth/v1/admin/users', query: {'page': '$page', 'per_page': '$perPage'})
          as Json)['users'] as List<dynamic>;

  Future<Json> getUserById(String id) async => await _http.requestJson('GET', '/auth/v1/admin/users/$id') as Json;

  /// email or phone, and optionally password, email_confirm, phone_confirm, user_metadata, app_metadata.
  Future<Json> createUser(Json attributes) async =>
      await _http.requestJson('POST', '/auth/v1/admin/users', json: attributes) as Json;

  /// user_metadata, app_metadata, email_confirm, phone, phone_confirm, or ban_duration (seconds or "none").
  Future<Json> updateUserById(String id, Json attributes) async =>
      await _http.requestJson('PUT', '/auth/v1/admin/users/$id', json: attributes) as Json;

  Future<void> deleteUser(String id) async => _http.request('DELETE', '/auth/v1/admin/users/$id');

  Future<Json> inviteUserByEmail(String email, {Json? data, String? redirectTo}) async =>
      await _http.requestJson('POST', '/auth/v1/invite',
              json: {'email': email, if (data != null) 'data': data, if (redirectTo != null) 'redirect_to': redirectTo})
          as Json;

  Future<Json> generateLink(
          {required String type, required String email, String? newEmail, String? redirectTo}) async =>
      await _http.requestJson('POST', '/auth/v1/admin/generate_link', json: {
        'type': type,
        'email': email,
        if (newEmail != null) 'new_email': newEmail,
        if (redirectTo != null) 'redirect_to': redirectTo,
      }) as Json;
}
