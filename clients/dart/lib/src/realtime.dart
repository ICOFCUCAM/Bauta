import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:web_socket_channel/web_socket_channel.dart';

import 'auth.dart';
import 'http.dart';

typedef ChangeCallback = void Function(Map<String, dynamic> change);
typedef MessageCallback = void Function(Map<String, dynamic> message);

enum RealtimeStatus { connecting, open, closed }

enum ChannelStatus { subscribed, channelError, closed }

class _Sub {
  _Sub(this.id, this.table, this.event, this.filter, this.callback);
  final String id;
  final String table;
  final String event;
  final Map<String, String>? filter;
  final ChangeCallback callback;

  Map<String, dynamic> message() => {
        'type': 'subscribe',
        'id': id,
        'table': table,
        'events': [event],
        'filter': filter
      };
}

/// One WebSocket for database change feeds and Broadcast/Presence channels.
///
/// It connects on first use, reconnects with exponential backoff (using a fresh
/// access token), and re-subscribes everything.
class RealtimeClient {
  RealtimeClient(this._http, this._auth);

  final HttpCore _http;
  final AuthClient _auth;
  WebSocketChannel? _ws;
  StreamSubscription<dynamic>? _listener;
  Completer<void>? _connecting;
  final Map<String, _Sub> _subs = {};
  final Map<String, RealtimeChannel> _channels = {};
  final Map<String, Completer<Map<String, dynamic>>> _pending = {};
  int _seq = 0;
  int _attempt = 0;
  Timer? _reconnect;
  bool _closedByUser = false;
  RealtimeStatus status = RealtimeStatus.closed;

  String _nextId() => 'd${++_seq}';

  /// Call [callback] for row changes the user may see (RLS applies). [filter] uses REST
  /// syntax, e.g. `{'room': 'eq.general'}`. Returns a function that unsubscribes.
  Future<Future<void> Function()> subscribe(String table, ChangeCallback callback,
      {String event = '*', Map<String, String>? filter}) async {
    final sub = _Sub(_nextId(), table, event, filter, callback);
    _subs[sub.id] = sub;
    final reply = await request(sub.message());
    if (reply['type'] == 'error') {
      _subs.remove(sub.id);
      throw StateError('Realtime subscribe failed: ${reply['message']}');
    }
    return () async {
      _subs.remove(sub.id);
      send({'type': 'unsubscribe', 'id': sub.id});
      await _maybeDisconnect();
    };
  }

  /// A Broadcast/Presence channel. Call [RealtimeChannel.subscribe] to join it.
  RealtimeChannel channel(String topic,
      {bool private = false, bool broadcastSelf = false, bool broadcastAck = false, String? presenceKey}) {
    return _channels.putIfAbsent(
        topic,
        () => RealtimeChannel._(this, topic, {
              'private': private,
              'broadcast': {'self': broadcastSelf, 'ack': broadcastAck},
              'presence': {if (presenceKey != null) 'key': presenceKey},
            }));
  }

  Future<void> disconnect() async {
    _closedByUser = true;
    _reconnect?.cancel();
    await _listener?.cancel();
    _listener = null;
    await _ws?.sink.close(1000);
    _ws = null;
    status = RealtimeStatus.closed;
  }

  // ------------------------------------------------------------------ internals

  void send(Map<String, dynamic> msg) {
    if (status == RealtimeStatus.open) _ws?.sink.add(jsonEncode(msg));
  }

  /// Send a message and wait for the reply carrying the same id.
  Future<Map<String, dynamic>> request(Map<String, dynamic> msg,
      {Duration timeout = const Duration(seconds: 10)}) async {
    await _ensureConnected();
    final id = (msg['id'] as String?) ?? _nextId();
    final done = Completer<Map<String, dynamic>>();
    _pending[id] = done;
    send({...msg, 'id': id});
    return done.future.timeout(timeout, onTimeout: () {
      _pending.remove(id);
      return {'type': 'error', 'id': id, 'message': 'timeout'};
    });
  }

  Future<void> _ensureConnected() async {
    _closedByUser = false;
    if (status == RealtimeStatus.open) return;
    if (_connecting == null) unawaited(_connect());
    return _connecting!.future.timeout(const Duration(seconds: 10),
        onTimeout: () => throw StateError('Could not connect to Stopalava Realtime'));
  }

  Future<void> _connect() async {
    _connecting ??= Completer<void>();
    status = RealtimeStatus.connecting;
    final params = {'apikey': _http.apiKey};
    final token = await _auth.accessToken();
    if (token != null) params['access_token'] = token;
    final uri =
        _http.uri('/realtime/v1/websocket', params).replace(scheme: _http.baseUrl.startsWith('https') ? 'wss' : 'ws');
    try {
      final ws = WebSocketChannel.connect(uri);
      await ws.ready;
      _ws = ws;
      _attempt = 0;
      status = RealtimeStatus.open;
      _listener = ws.stream.listen(_dispatch, onDone: () => _onClosed(ws), onError: (_) => _onClosed(ws));
      final c = _connecting;
      _connecting = null;
      c?.complete();
      for (final sub in _subs.values) {
        send(sub.message());
      }
      for (final ch in _channels.values) {
        unawaited(ch._rejoin());
      }
    } catch (_) {
      _scheduleReconnect();
    }
  }

  void _onClosed(WebSocketChannel ws) {
    if (!identical(_ws, ws)) return;
    _ws = null;
    status = RealtimeStatus.closed;
    for (final ch in _channels.values) {
      ch._markDisconnected();
    }
    if (_closedByUser || (_subs.isEmpty && _channels.isEmpty)) return;
    _scheduleReconnect();
  }

  void _scheduleReconnect() {
    status = RealtimeStatus.closed;
    if (_closedByUser) {
      final c = _connecting;
      _connecting = null;
      c?.completeError(StateError('Realtime disconnected'));
      return;
    }
    final delay = Duration(milliseconds: min(30000, 500 * pow(2, _attempt++).toInt()));
    _reconnect = Timer(delay, () => unawaited(_connect()));
  }

  void _dispatch(dynamic raw) {
    Map<String, dynamic> msg;
    try {
      msg = jsonDecode(raw as String) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    final id = msg['id'];
    if (id is String) _pending.remove(id)?.complete(msg);
    if (msg['type'] == 'change') {
      _subs[id]?.callback({
        for (final e in msg.entries)
          if (e.key != 'type' && e.key != 'id') e.key: e.value,
      });
    } else if (_channels.containsKey(msg['topic'])) {
      _channels[msg['topic']]!._handle(msg);
    }
  }

  Future<void> _removeChannel(String topic) async {
    _channels.remove(topic);
    await _maybeDisconnect();
  }

  Future<void> _maybeDisconnect() async {
    if (_subs.isEmpty && _channels.isEmpty) await disconnect();
  }
}

/// Broadcast messages and shared presence state between clients.
class RealtimeChannel {
  RealtimeChannel._(this._rt, this.topic, this._config);

  final RealtimeClient _rt;
  final String topic;
  final Map<String, dynamic> _config;
  final List<(String, MessageCallback)> _broadcast = [];
  final List<(String, MessageCallback)> _presence = [];
  Map<String, List<Map<String, dynamic>>> _state = {};
  Map<String, dynamic>? _tracked;
  void Function(ChannelStatus status, String? error)? _statusCallback;
  bool _joined = false;
  bool _wanted = false;

  /// [event] '*' receives every event. The callback gets {event, payload}.
  RealtimeChannel onBroadcast(String event, MessageCallback callback) {
    _broadcast.add((event, callback));
    return this;
  }

  /// [event]: sync, join or leave.
  RealtimeChannel onPresence(String event, MessageCallback callback) {
    _presence.add((event, callback));
    return this;
  }

  /// Join the channel. Returns subscribed, or channelError (e.g. denied by RLS on a private channel).
  Future<ChannelStatus> subscribe([void Function(ChannelStatus status, String? error)? callback]) {
    _statusCallback = callback;
    _wanted = true;
    return _rejoin();
  }

  Future<ChannelStatus> _rejoin() async {
    if (!_wanted) return ChannelStatus.closed;
    final reply = await _rt.request({'type': 'join', 'topic': topic, 'config': _config});
    if (reply['type'] != 'joined') {
      _statusCallback?.call(ChannelStatus.channelError, reply['message'] as String?);
      return ChannelStatus.channelError;
    }
    _joined = true;
    if (_tracked != null) await track(_tracked!);
    _statusCallback?.call(ChannelStatus.subscribed, null);
    return ChannelStatus.subscribed;
  }

  void _markDisconnected() {
    if (_joined) _statusCallback?.call(ChannelStatus.closed, null);
    _joined = false;
    _state = {};
  }

  /// Broadcast to everyone on the channel (acknowledged when created with broadcastAck).
  Future<bool> send(String event, [Object? payload]) async {
    if (!_joined) return false;
    final msg = {'type': 'broadcast', 'topic': topic, 'event': event, 'payload': payload ?? <String, dynamic>{}};
    if ((_config['broadcast'] as Map)['ack'] == true) return (await _rt.request(msg))['type'] == 'ack';
    _rt.send(msg);
    return true;
  }

  /// Share this client's presence state with the channel.
  Future<bool> track(Map<String, dynamic> state) async {
    _tracked = state;
    if (!_joined) return true;
    return (await _rt.request({'type': 'presence', 'topic': topic, 'event': 'track', 'payload': state}))['type'] ==
        'ack';
  }

  Future<bool> untrack() async {
    _tracked = null;
    if (!_joined) return true;
    return (await _rt.request({'type': 'presence', 'topic': topic, 'event': 'untrack'}))['type'] == 'ack';
  }

  Map<String, List<Map<String, dynamic>>> presenceState() => {
        for (final e in _state.entries) e.key: [...e.value]
      };

  Future<void> unsubscribe() async {
    _wanted = false;
    if (_joined) await _rt.request({'type': 'leave', 'topic': topic});
    _joined = false;
    _statusCallback?.call(ChannelStatus.closed, null);
    await _rt._removeChannel(topic);
  }

  void _handle(Map<String, dynamic> msg) {
    switch (msg['type']) {
      case 'broadcast':
        for (final (event, cb) in _broadcast) {
          if (event == '*' || event == msg['event']) cb({'event': msg['event'], 'payload': msg['payload']});
        }
      case 'presence_state':
        _state = _metas(msg['state']);
        _emitPresence('sync', {});
      case 'presence_diff':
        _metas(msg['leaves']).forEach((key, metas) {
          final refs = metas.map((m) => m['presence_ref']).toSet();
          final kept = (_state[key] ?? []).where((m) => !refs.contains(m['presence_ref'])).toList();
          kept.isEmpty ? _state.remove(key) : _state[key] = kept;
          _emitPresence('leave', {'key': key, 'leftPresences': metas});
        });
        _metas(msg['joins']).forEach((key, metas) {
          final refs = metas.map((m) => m['presence_ref']).toSet();
          _state[key] = [...(_state[key] ?? []).where((m) => !refs.contains(m['presence_ref'])), ...metas];
          _emitPresence('join', {'key': key, 'newPresences': metas});
        });
        _emitPresence('sync', {});
    }
  }

  static Map<String, List<Map<String, dynamic>>> _metas(Object? raw) => {
        for (final e in ((raw as Map<String, dynamic>?) ?? const {}).entries)
          e.key: [for (final m in e.value as List<dynamic>) m as Map<String, dynamic>],
      };

  void _emitPresence(String event, Map<String, dynamic> payload) {
    for (final (e, cb) in _presence) {
      if (e == event) cb(payload);
    }
  }
}
