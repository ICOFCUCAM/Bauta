/// An error returned by the Stopalava API (or a network failure, with status 0).
class StopalavaException implements Exception {
  StopalavaException(this.message, {this.status = 0, this.code = 'http_error', this.requestId});

  final String message;

  /// HTTP status, or 0 for network failures.
  final int status;

  /// Machine-readable code, e.g. `invalid_credentials`.
  final String code;

  /// Server request id: include it when reporting problems.
  final String? requestId;

  @override
  String toString() => 'StopalavaException($status $code): $message';
}
