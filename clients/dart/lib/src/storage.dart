import 'dart:convert';
import 'dart:typed_data';

import 'http.dart';
import 'types.dart';

String _path(String p) => p.split('/').map(Uri.encodeComponent).join('/');

/// On-the-fly image transformation (JPEG, PNG, GIF, WebP, AVIF sources).
class TransformOptions {
  const TransformOptions({this.width, this.height, this.resize, this.quality, this.format});

  /// 1–2500
  final int? width;

  /// 1–2500
  final int? height;

  /// cover (default), contain or fill
  final String? resize;

  /// 20–100
  final int? quality;

  /// origin (default), webp, avif, jpeg or png
  final String? format;

  Map<String, String> toQuery() => {
        if (width != null) 'width': '$width',
        if (height != null) 'height': '$height',
        if (resize != null) 'resize': resize!,
        if (quality != null) 'quality': '$quality',
        if (format != null) 'format': format!,
      };
}

/// Buckets and files. Access is checked by RLS policies on storage.objects.
class StorageClient {
  StorageClient(this._http);
  final HttpCore _http;

  BucketClient from(String bucket) => BucketClient(_http, bucket);

  Future<List<dynamic>> listBuckets() async => await _http.requestJson('GET', '/storage/v1/bucket') as List<dynamic>;

  Future<void> createBucket(String id,
      {bool public = false, int? fileSizeLimit, List<String>? allowedMimeTypes}) async {
    await _http.request('POST', '/storage/v1/bucket', json: {
      'id': id,
      'public': public,
      'file_size_limit': fileSizeLimit,
      'allowed_mime_types': allowedMimeTypes,
    });
  }

  Future<void> updateBucket(String id,
      {bool public = false, int? fileSizeLimit, List<String>? allowedMimeTypes}) async {
    await _http.request('PUT', '/storage/v1/bucket/${Uri.encodeComponent(id)}', json: {
      'public': public,
      'file_size_limit': fileSizeLimit,
      'allowed_mime_types': allowedMimeTypes,
    });
  }

  /// Delete an empty bucket.
  Future<void> deleteBucket(String id) async =>
      _http.request('DELETE', '/storage/v1/bucket/${Uri.encodeComponent(id)}');
}

class BucketClient {
  BucketClient(this._http, this.bucket);
  final HttpCore _http;
  final String bucket;

  String _url(String path, [String kind = '']) =>
      '/storage/v1/object/$kind${Uri.encodeComponent(bucket)}/${_path(path)}';
  String _render(String path, String access) =>
      '/storage/v1/render/image/$access/${Uri.encodeComponent(bucket)}/${_path(path)}';

  Map<String, String> _headers(String? contentType, bool upsert, String? cacheControl) => {
        'content-type': contentType ?? 'application/octet-stream',
        if (upsert) 'x-upsert': 'true',
        if (cacheControl != null) 'cache-control': cacheControl,
      };

  /// Upload bytes (or a string). Set [contentType] for anything other than raw bytes.
  Future<Json> upload(String path, Object body,
      {String? contentType, bool upsert = false, String? cacheControl}) async {
    final res = await _http.request('POST', _url(path),
        bytes: body is String ? utf8.encode(body) : body as List<int>,
        headers: _headers(contentType ?? (body is String ? 'text/plain' : null), upsert, cacheControl));
    return jsonDecode(res.body) as Json;
  }

  /// The file's bytes. With [transform], a resized or converted image.
  Future<Uint8List> download(String path, {TransformOptions? transform}) async {
    if (transform != null) {
      return (await _http.request('GET', _render(path, 'authenticated'), query: transform.toQuery())).bodyBytes;
    }
    return (await _http.request('GET', _url(path))).bodyBytes;
  }

  Future<Json> info(String path) async => await _http.requestJson('GET', _url(path, 'info/')) as Json;

  Future<void> remove(List<String> paths) async {
    for (final p in paths) {
      await _http.request('DELETE', _url(p));
    }
  }

  Future<List<dynamic>> list({String prefix = '', int? limit, int? offset}) async =>
      await _http.requestJson('POST', '/storage/v1/object/list/${Uri.encodeComponent(bucket)}', json: {
        'prefix': prefix,
        if (limit != null) 'limit': limit,
        if (offset != null) 'offset': offset,
      }) as List<dynamic>;

  Future<Json> move(String fromPath, String toPath, {String? destinationBucket}) async =>
      await _http.requestJson('POST', '/storage/v1/object/move', json: {
        'bucketId': bucket,
        'sourceKey': fromPath,
        'destinationKey': toPath,
        if (destinationBucket != null) 'destinationBucket': destinationBucket,
      }) as Json;

  Future<Json> copy(String fromPath, String toPath, {String? destinationBucket}) async =>
      await _http.requestJson('POST', '/storage/v1/object/copy', json: {
        'bucketId': bucket,
        'sourceKey': fromPath,
        'destinationKey': toPath,
        if (destinationBucket != null) 'destinationBucket': destinationBucket,
      }) as Json;

  /// A time-limited link. With [transform], the image size is locked by the signature.
  Future<String> createSignedUrl(String path, int expiresIn, {TransformOptions? transform}) async {
    final r = await _http.requestJson('POST', _url(path, 'sign/'),
        json: {'expiresIn': expiresIn, if (transform != null) 'transform': transform.toQuery()}) as Json;
    return '${_http.baseUrl}${r['signedURL']}';
  }

  /// A URL (valid 2 hours) that lets whoever holds it upload this one object.
  Future<({String signedUrl, String token, String path})> createSignedUploadUrl(String path,
      {bool upsert = false}) async {
    final r =
        await _http.requestJson('POST', _url(path, 'upload/sign/'), headers: {if (upsert) 'x-upsert': 'true'}) as Json;
    return (signedUrl: '${_http.baseUrl}${r['url']}', token: r['token'] as String, path: r['path'] as String);
  }

  Future<Json> uploadToSignedUrl(String path, String token, Object body,
      {String? contentType, String? cacheControl}) async {
    final res = await _http.request('PUT', _url(path, 'upload/sign/'),
        bytes: body is String ? utf8.encode(body) : body as List<int>,
        query: {'token': token},
        headers: _headers(contentType ?? (body is String ? 'text/plain' : null), false, cacheControl),
        anonymous: true);
    return jsonDecode(res.body) as Json;
  }

  /// URL of a file in a public bucket (no request is made).
  String getPublicUrl(String path, {TransformOptions? transform, Object? download}) {
    if (transform != null) {
      return _http.uri(_render(path, 'public'), transform.toQuery()).toString();
    }
    final base = '${_http.baseUrl}${_url(path, 'public/')}';
    if (download == null || download == false) return base;
    return '$base?download=${Uri.encodeQueryComponent(download == true ? '' : '$download')}';
  }
}
