import 'dart:async';
import 'dart:convert';

import 'errors.dart';
import 'http.dart';

final _needsQuotes = RegExp(r'[,()"\\\s]');

String _scalar(Object? v) => v == null ? 'null' : '$v';

String _listValue(Object? v) {
  final s = _scalar(v);
  return _needsQuotes.hasMatch(s) ? '"${s.replaceAll(r'\', r'\\').replaceAll('"', r'\"')}"' : s;
}

String _opValue(String op, Object? value) {
  if (op == 'in') return 'in.(${(value as List<Object?>).map(_listValue).join(',')})';
  if ((op == 'cs' || op == 'cd') && value is List) return '$op.{${value.map(_listValue).join(',')}}';
  if ((op == 'cs' || op == 'cd') && value is Map) return '$op.${jsonEncode(value)}';
  return '$op.${_scalar(value)}';
}

class QueryResponse {
  QueryResponse(this.data, this.count, this.status);

  /// Rows (a list), one row (a map) with single(), or null.
  final dynamic data;

  /// Total rows matching the filters, when select(count: true) was used.
  final int? count;
  final int status;
}

enum _Mode { select, insert, upsert, update, delete }

/// A query on a table or view. Await it for the rows, or call [execute] for the count and status too.
///
/// ```dart
/// final todos = await db.from('todos').select('id,title').eq('done', false).order('id');
/// ```
class QueryBuilder implements Future<dynamic> {
  QueryBuilder._(this._http, this._table);

  final HttpCore _http;
  final String _table;
  final List<MapEntry<String, String>> _params = [];
  _Mode _mode = _Mode.select;
  Object? _body;
  final List<String> _prefer = [];
  bool _returning = false;
  String? _single;

  void _set(String key, String value) {
    _params.removeWhere((e) => e.key == key);
    _params.add(MapEntry(key, value));
  }

  /// Columns to return. After insert/update/upsert/delete, returns the affected rows.
  QueryBuilder select([String columns = '*', bool count = false]) {
    if (_mode == _Mode.select) {
      _set('select', columns);
    } else {
      _returning = true;
      if (columns != '*') _set('select', columns);
    }
    if (count) _prefer.add('count=exact');
    return this;
  }

  QueryBuilder _write(_Mode mode, Object? body) {
    _mode = mode;
    _body = body;
    return this;
  }

  // ------------------------------------------------------------------ filters

  QueryBuilder filter(String column, String op, Object? value) {
    _params.add(MapEntry(column, _opValue(op, value)));
    return this;
  }

  QueryBuilder eq(String column, Object? value) => filter(column, 'eq', value);
  QueryBuilder neq(String column, Object? value) => filter(column, 'neq', value);
  QueryBuilder gt(String column, Object value) => filter(column, 'gt', value);
  QueryBuilder gte(String column, Object value) => filter(column, 'gte', value);
  QueryBuilder lt(String column, Object value) => filter(column, 'lt', value);
  QueryBuilder lte(String column, Object value) => filter(column, 'lte', value);

  /// SQL LIKE; % (or *) is the wildcard.
  QueryBuilder like(String column, String pattern) => filter(column, 'like', pattern.replaceAll('%', '*'));
  QueryBuilder ilike(String column, String pattern) => filter(column, 'ilike', pattern.replaceAll('%', '*'));
  QueryBuilder isFilter(String column, bool? value) => filter(column, 'is', value);
  QueryBuilder inFilter(String column, List<Object?> values) => filter(column, 'in', values);
  QueryBuilder contains(String column, Object value) => filter(column, 'cs', value);
  QueryBuilder containedBy(String column, Object value) => filter(column, 'cd', value);
  QueryBuilder textSearch(String column, String query, {bool websearch = false}) =>
      filter(column, websearch ? 'wfts' : 'fts', query);

  QueryBuilder not(String column, String op, Object? value) {
    _params.add(MapEntry(column, 'not.${_opValue(op, value)}'));
    return this;
  }

  /// Raw OR expression, e.g. `.or('status.eq.active,priority.gt.3')`.
  QueryBuilder or(String expression) {
    _params.add(MapEntry('or', '($expression)'));
    return this;
  }

  // ------------------------------------------------------------------ modifiers

  QueryBuilder order(String column, {bool ascending = true, bool? nullsFirst}) {
    var part = '$column.${ascending ? 'asc' : 'desc'}';
    if (nullsFirst != null) part += nullsFirst ? '.nullsfirst' : '.nullslast';
    final existing = _params.where((e) => e.key == 'order').map((e) => e.value).firstOrNull;
    _set('order', existing == null ? part : '$existing,$part');
    return this;
  }

  QueryBuilder limit(int n) {
    _set('limit', '$n');
    return this;
  }

  /// Inclusive row range: range(0, 9) is the first ten rows.
  QueryBuilder range(int from, int to) {
    _set('offset', '$from');
    _set('limit', '${to - from + 1}');
    return this;
  }

  /// Return exactly one row (a map); throws if zero or several match.
  QueryBuilder single() {
    _single = 'single';
    return this;
  }

  /// Return one row, or null if none match.
  QueryBuilder maybeSingle() {
    _single = 'maybe';
    return this;
  }

  // ------------------------------------------------------------------ execution

  Future<QueryResponse> execute() async {
    final method = const {
      _Mode.select: 'GET',
      _Mode.insert: 'POST',
      _Mode.upsert: 'POST',
      _Mode.update: 'PATCH',
      _Mode.delete: 'DELETE',
    }[_mode]!;
    final prefer = [..._prefer, if (_mode != _Mode.select) 'return=${_returning ? 'representation' : 'minimal'}'];
    final res = await _http.request(method, '/rest/v1/$_table',
        query: _params, json: _body, headers: {if (prefer.isNotEmpty) 'prefer': prefer.join(',')});
    int? count;
    final total = (res.headers['content-range'] ?? '').split('/').last;
    if (total.isNotEmpty && total != '*') count = int.tryParse(total);
    dynamic data = res.body.isEmpty ? null : jsonDecode(utf8.decode(res.bodyBytes));
    if (_single != null && data is List) {
      if (data.length > 1 || (data.isEmpty && _single == 'single')) {
        throw StopalavaException('Expected one row, got ${data.length}', status: 406, code: 'not_single');
      }
      data = data.isEmpty ? null : data.first;
    }
    return QueryResponse(data, count, res.statusCode);
  }

  Future<dynamic> _run() => execute().then((r) => r.data);

  // Future<dynamic> implementation: `await query` runs it.
  @override
  Stream<dynamic> asStream() => _run().asStream();
  @override
  Future<dynamic> catchError(Function onError, {bool Function(Object error)? test}) =>
      _run().catchError(onError, test: test);
  @override
  Future<R> then<R>(FutureOr<R> Function(dynamic value) onValue, {Function? onError}) =>
      _run().then(onValue, onError: onError);
  @override
  Future<dynamic> timeout(Duration timeLimit, {FutureOr<dynamic> Function()? onTimeout}) =>
      _run().timeout(timeLimit, onTimeout: onTimeout);
  @override
  Future<dynamic> whenComplete(FutureOr<void> Function() action) => _run().whenComplete(action);
}

/// A table or view. Each operation starts a new query, so a Table can be kept and reused.
class Table {
  Table(this._http, this.name);
  final HttpCore _http;
  final String name;

  QueryBuilder select([String columns = '*', bool count = false]) => QueryBuilder._(_http, name).select(columns, count);
  QueryBuilder insert(Object values) => QueryBuilder._(_http, name)._write(_Mode.insert, values);
  QueryBuilder upsert(Object values, {String? onConflict, bool ignoreDuplicates = false}) {
    final q = QueryBuilder._(_http, name)._write(_Mode.upsert, values);
    if (onConflict != null) q._set('on_conflict', onConflict);
    q._prefer.add('resolution=${ignoreDuplicates ? 'ignore' : 'merge'}-duplicates');
    return q;
  }

  QueryBuilder update(Map<String, dynamic> values) => QueryBuilder._(_http, name)._write(_Mode.update, values);
  QueryBuilder delete() => QueryBuilder._(_http, name)._write(_Mode.delete, null);
}
