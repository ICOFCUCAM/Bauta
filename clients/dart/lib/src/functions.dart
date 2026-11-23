import 'dart:convert';

import 'http.dart';

/// Calls Edge Functions at `/functions/v1/<name>`, with the signed-in user's token.
class FunctionsClient {
  FunctionsClient(this._http);
  final HttpCore _http;

  ({List<int>? bytes, Map<String, String> headers}) _prepare(
      Object? body, String method, Map<String, String>? headers) {
    final h = {...?headers};
    List<int>? bytes;
    if (body != null && method != 'GET') {
      if (body is List<int>) {
        bytes = body;
        h.putIfAbsent('content-type', () => 'application/octet-stream');
      } else if (body is String) {
        bytes = utf8.encode(body);
        h.putIfAbsent('content-type', () => 'text/plain');
      } else {
        bytes = utf8.encode(jsonEncode(body));
        h.putIfAbsent('content-type', () => 'application/json');
      }
    }
    return (bytes: bytes, headers: h);
  }

  /// Parsed JSON for JSON responses, a String for text, otherwise bytes.
  Future<dynamic> invoke(String name,
      {Object? body, String method = 'POST', Map<String, String>? headers, String path = ''}) async {
    final p = _prepare(body, method, headers);
    final res = await _http.request(method, '/functions/v1/${Uri.encodeComponent(name)}$path',
        bytes: p.bytes, headers: p.headers);
    final type = res.headers['content-type'] ?? '';
    if (type.contains('application/json')) return jsonDecode(utf8.decode(res.bodyBytes));
    if (type.startsWith('text/')) return utf8.decode(res.bodyBytes);
    return res.bodyBytes;
  }

  /// The response body as it streams in (e.g. Server-Sent Events or AI output).
  Stream<List<int>> stream(String name,
      {Object? body, String method = 'POST', Map<String, String>? headers, String path = ''}) async* {
    final p = _prepare(body, method, headers);
    final res =
        await _http.send(method, '/functions/v1/${Uri.encodeComponent(name)}$path', bytes: p.bytes, headers: p.headers);
    yield* res.stream;
  }
}
