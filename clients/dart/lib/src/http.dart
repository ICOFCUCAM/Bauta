import 'dart:convert';

import 'package:http/http.dart' as http;

import 'errors.dart';

/// Shared HTTP plumbing: API key, user token, errors.
class HttpCore {
  HttpCore(String baseUrl, this.apiKey, {Map<String, String>? headers, http.Client? client})
      : baseUrl = baseUrl.replaceAll(RegExp(r'/+$'), ''),
        extraHeaders = {...?headers},
        client = client ?? http.Client();

  final String baseUrl;
  final String apiKey;
  final Map<String, String> extraHeaders;
  final http.Client client;

  /// Supplies the signed-in user's access token (set by the auth client).
  Future<String?> Function()? tokenSource;

  Uri uri(String path, [Object? query]) {
    final u = Uri.parse('$baseUrl$path');
    if (query == null) return u;
    // Repeated keys (several filters on one column) need a raw query string.
    if (query is List<MapEntry<String, String>>) {
      if (query.isEmpty) return u;
      final qs = query.map((e) => '${Uri.encodeQueryComponent(e.key)}=${Uri.encodeQueryComponent(e.value)}').join('&');
      return Uri.parse('$baseUrl$path?$qs');
    }
    return u.replace(queryParameters: query as Map<String, String>);
  }

  /// Send a request. Throws [StopalavaException] for network failures and error responses.
  Future<http.StreamedResponse> send(
    String method,
    String path, {
    Object? json,
    List<int>? bytes,
    Object? query,
    Map<String, String>? headers,
    bool anonymous = false,
    String? token,
  }) async {
    final req = http.Request(method, uri(path, query));
    req.headers.addAll({'apikey': apiKey, ...extraHeaders, ...?headers});
    final bearer = token ?? (anonymous ? null : await tokenSource?.call());
    if (bearer != null) req.headers['authorization'] = 'Bearer $bearer';
    if (json != null) {
      req.headers['content-type'] = 'application/json';
      req.body = jsonEncode(json);
    } else if (bytes != null) {
      req.bodyBytes = bytes;
    }
    http.StreamedResponse res;
    try {
      res = await client.send(req);
    } catch (e) {
      throw StopalavaException('$e', code: 'network_error');
    }
    if (res.statusCode >= 400) throw errorFrom(await http.Response.fromStream(res));
    return res;
  }

  Future<http.Response> request(
    String method,
    String path, {
    Object? json,
    List<int>? bytes,
    Object? query,
    Map<String, String>? headers,
    bool anonymous = false,
    String? token,
  }) async =>
      http.Response.fromStream(await send(method, path,
          json: json, bytes: bytes, query: query, headers: headers, anonymous: anonymous, token: token));

  Future<dynamic> requestJson(
    String method,
    String path, {
    Object? json,
    Object? query,
    Map<String, String>? headers,
    bool anonymous = false,
    String? token,
  }) async {
    final res =
        await request(method, path, json: json, query: query, headers: headers, anonymous: anonymous, token: token);
    return res.body.isEmpty ? null : jsonDecode(utf8.decode(res.bodyBytes));
  }

  static StopalavaException errorFrom(http.Response res) {
    var code = 'http_error';
    var message = res.reasonPhrase ?? 'HTTP ${res.statusCode}';
    var requestId = res.headers['x-request-id'];
    try {
      final body = jsonDecode(utf8.decode(res.bodyBytes));
      if (body is Map) {
        code = (body['error'] as String?) ?? code;
        message = (body['message'] as String?) ?? message;
        requestId = (body['request_id'] as String?) ?? requestId;
      }
    } catch (_) {
      // not JSON
    }
    return StopalavaException(message, status: res.statusCode, code: code, requestId: requestId);
  }

  void close() => client.close();
}
