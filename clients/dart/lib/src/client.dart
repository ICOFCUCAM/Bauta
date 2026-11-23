import 'package:http/http.dart' as http;

import 'auth.dart';
import 'functions.dart';
import 'http.dart';
import 'query.dart';
import 'realtime.dart';
import 'storage.dart';

/// The Stopalava client.
///
/// ```dart
/// final db = Stopalava('https://api.example.com', anonKey);
/// await db.auth.signInWithPassword(email: 'ada@example.com', password: '...');
/// final todos = await db.from('todos').select().eq('done', false);
/// ```
class Stopalava {
  Stopalava(
    String url,
    String key, {
    SessionStorage? sessionStorage,
    String storageKey = 'stopalava.session',
    bool autoRefreshToken = true,
    Map<String, String>? headers,
    http.Client? httpClient,
  }) : _http = HttpCore(url, key, headers: headers, client: httpClient) {
    if (url.isEmpty) throw ArgumentError('Stopalava URL is required');
    if (key.isEmpty) throw ArgumentError('Stopalava API key is required');
    auth = AuthClient(_http, storage: sessionStorage, storageKey: storageKey, autoRefreshToken: autoRefreshToken);
    _http.tokenSource = auth.accessToken;
    storage = StorageClient(_http);
    functions = FunctionsClient(_http);
    realtime = RealtimeClient(_http, auth);
  }

  final HttpCore _http;
  late final AuthClient auth;
  late final StorageClient storage;
  late final FunctionsClient functions;
  late final RealtimeClient realtime;

  /// A table or view to query: select(), insert(), upsert(), update() or delete().
  Table from(String table) => Table(_http, table);

  /// Call a SQL function with named arguments and return its result.
  Future<dynamic> rpc(String fn, [Map<String, dynamic>? params]) =>
      _http.requestJson('POST', '/rest/v1/rpc/$fn', json: params ?? <String, dynamic>{});

  /// Shorthand for realtime.channel().
  RealtimeChannel channel(String topic,
          {bool private = false, bool broadcastSelf = false, bool broadcastAck = false}) =>
      realtime.channel(topic, private: private, broadcastSelf: broadcastSelf, broadcastAck: broadcastAck);

  Future<void> dispose() async {
    await realtime.disconnect();
    await auth.dispose();
    _http.close();
  }
}
