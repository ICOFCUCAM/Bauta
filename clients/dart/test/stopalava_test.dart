// Runs against a real Stopalava server started from clients/test-server.ts.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:http/http.dart' as http;
import 'package:stopalava/stopalava.dart';
import 'package:test/test.dart';

late Process server;
late Map<String, dynamic> info;
const pw = 'correct horse battery staple';
final rnd = Random();
String email() => 'dart-${rnd.nextInt(1 << 32)}@example.com';
Stopalava anonClient() => Stopalava(info['url'] as String, info['anon_key'] as String);

Future<List<dynamic>> outbox(String kind) async =>
    jsonDecode((await http.get(Uri.parse('${info['outbox']}/$kind'))).body) as List<dynamic>;

void main() {
  setUpAll(() async {
    server =
        await Process.start('npx', ['tsx', 'clients/test-server.ts', 'stopalava_test_dart'], workingDirectory: '../..');
    unawaited(server.stderr.drain<void>());
    final line = await server.stdout.transform(utf8.decoder).transform(const LineSplitter()).first;
    info = jsonDecode(line) as Map<String, dynamic>;
  });

  tearDownAll(() async {
    await server.stdin.close();
    await server.exitCode.timeout(const Duration(seconds: 30), onTimeout: () {
      server.kill();
      return 0;
    });
  });

  group('auth', () {
    test('sign up, sign in, errors, claims', () async {
      final db = anonClient();
      final addr = email();
      final res = await db.auth.signUp(email: addr, password: pw, data: {'plan': 'free'});
      expect(res.session, isNotNull);
      await db.auth.signOut();
      expect(await db.auth.getSession(), isNull);

      final s = await db.auth.signInWithPassword(email: addr, password: pw);
      expect(s.user['email'], addr);
      expect(s.claims['role'], 'authenticated');
      expect((await db.auth.getUser())['user_metadata'], {'plan': 'free'});

      await expectLater(
        db.auth.signInWithPassword(email: addr, password: 'wrong password 123'),
        throwsA(isA<StopalavaException>()
            .having((e) => e.code, 'code', 'invalid_credentials')
            .having((e) => e.status, 'status', 400)),
      );
      await db.dispose();
    });

    test('phone code sign-in', () async {
      final db = anonClient();
      final phone = '+1415555${rnd.nextInt(10000).toString().padLeft(4, '0')}';
      await db.auth.signInWithOtp(phone: phone);
      final sms = (await outbox('sms')).lastWhere((m) => m['to'] == phone);
      final code = RegExp(r'\d{6}').firstMatch(sms['body'] as String)!.group(0)!;
      final s = await db.auth.verifyOtp(phone: phone, token: code, type: 'sms');
      expect(s.user['phone'], phone);
      await db.dispose();
    });

    test('session storage, auth events and refresh', () async {
      final storage = MemorySessionStorage();
      final db = Stopalava(info['url'] as String, info['anon_key'] as String, sessionStorage: storage);
      final events = <AuthEvent>[];
      final sub = db.auth.onAuthStateChange.listen((c) => events.add(c.event));
      await db.auth.signUp(email: email(), password: pw);
      expect(storage.data['stopalava.session'], isNotNull);

      // Another client restores the session from storage.
      final db2 = Stopalava(info['url'] as String, info['anon_key'] as String, sessionStorage: storage);
      expect((await db2.auth.getUser())['id'], db.auth.currentSession!.user['id']);

      // A token about to expire is refreshed before use; concurrent calls share one refresh.
      final old = db.auth.currentSession!.refreshToken;
      db.auth.currentSession!.expiresAt = DateTime.now().millisecondsSinceEpoch ~/ 1000;
      await Future.wait([db.auth.getUser(), db.auth.getUser(), db.auth.getUser()]);
      expect(db.auth.currentSession!.refreshToken, isNot(old));

      await db.auth.updateUser(data: {'theme': 'dark'});
      await db.auth.signOut();
      await Future<void>.delayed(Duration.zero);
      expect(events, [AuthEvent.signedIn, AuthEvent.tokenRefreshed, AuthEvent.userUpdated, AuthEvent.signedOut]);
      expect(storage.data['stopalava.session'], isNull);
      await sub.cancel();
      await db.dispose();
      await db2.dispose();
    });

    test('anonymous, OAuth URL and admin API', () async {
      final db = anonClient();
      expect((await db.auth.signInAnonymously()).claims['is_anonymous'], true);
      final url = await db.auth.getOAuthSignInUrl(provider: 'github', redirectTo: 'myapp://callback');
      expect(url.path, '/auth/v1/authorize');
      expect(url.queryParameters['code_challenge'], isNotEmpty);
      await db.dispose();

      final admin = Stopalava(info['url'] as String, info['service_key'] as String);
      final u = await admin.auth.admin.createUser({'email': email(), 'password': pw});
      await admin.auth.admin.updateUserById(u['id'] as String, {
        'app_metadata': {'role': 'editor'}
      });
      expect((await admin.auth.admin.getUserById(u['id'] as String))['app_metadata']['role'], 'editor');
      await admin.auth.admin.deleteUser(u['id'] as String);
      await expectLater(admin.auth.admin.getUserById(u['id'] as String),
          throwsA(isA<StopalavaException>().having((e) => e.status, 'status', 404)));
      await admin.dispose();
    });
  });

  group('data', () {
    late Stopalava db;
    setUp(() async {
      db = anonClient();
      await db.auth.signUp(email: email(), password: pw);
    });
    tearDown(() => db.dispose());

    test('queries, filters, count, single', () async {
      final todos = db.from('todos');
      final rows = await todos.insert([
        {
          'title': 'Write docs',
          'priority': 2,
          'tags': ['work']
        },
        {
          'title': 'Buy milk',
          'priority': 1,
          'tags': ['home', 'shopping']
        },
        {'title': 'Ship (v1), "quoted"', 'priority': 3},
      ]).select('id,title');
      expect(rows, hasLength(3));

      final res = await todos.select('*', true).gte('priority', 2).order('priority', ascending: false).execute();
      expect((res.data as List).map((r) => r['priority']), [3, 2]);
      expect(res.count, 2);

      expect(await todos.select('title').ilike('title', '%DOCS%'), [
        {'title': 'Write docs'}
      ]);
      expect(await todos.select('id').inFilter('title', ['Buy milk', 'Ship (v1), "quoted"']), hasLength(2));
      expect((await todos.select('title').contains('tags', ['home']).single())['title'], 'Buy milk');
      expect(await todos.select('id').eq('title', 'nope').maybeSingle(), isNull);
      expect(await todos.select('id').or('priority.eq.1,priority.eq.3'), hasLength(2));
      expect(await todos.select('id').not('priority', 'eq', 1), hasLength(2));
      expect(await todos.select('id').order('id').range(0, 1), hasLength(2));

      final updated = await todos.update({'done': true}).eq('priority', 1).select();
      expect(updated[0]['done'], true);
      await todos.delete().eq('done', true);
      expect(await todos.select('id'), hasLength(2));

      await expectLater(
          todos.select('id').single(), throwsA(isA<StopalavaException>().having((e) => e.code, 'code', 'not_single')));
      expect(await db.rpc('add', {'a': 2, 'b': 3}), 5);
    });

    test('storage', () async {
      final admin = Stopalava(info['url'] as String, info['service_key'] as String);
      await admin.storage.createBucket('dart-files', public: true);
      final b = admin.storage.from('dart-files');
      await b.upload('docs/hello world.txt', 'hi there', contentType: 'text/plain');
      expect(utf8.decode(await b.download('docs/hello world.txt')), 'hi there');
      expect((await b.list(prefix: 'docs/')).map((o) => o['name']), ['docs/hello world.txt']);
      await b.copy('docs/hello world.txt', 'docs/copy.txt');
      await b.move('docs/copy.txt', 'archive/copy.txt');
      expect(utf8.decode(await b.download('archive/copy.txt')), 'hi there');
      expect((await http.get(Uri.parse(await b.createSignedUrl('docs/hello world.txt', 60)))).body, 'hi there');
      expect((await http.get(Uri.parse(b.getPublicUrl('docs/hello world.txt')))).body, 'hi there');
      final up = await b.createSignedUploadUrl('uploads/u.txt');
      await b.uploadToSignedUrl('uploads/u.txt', up.token, 'via signed url');
      expect(utf8.decode(await b.download('uploads/u.txt')), 'via signed url');
      await b.remove(['docs/hello world.txt', 'archive/copy.txt', 'uploads/u.txt']);
      expect(await b.list(), isEmpty);
      await admin.storage.deleteBucket('dart-files');
      await admin.dispose();
    });

    test('edge functions', () async {
      if (info['functions'] != true) return markTestSkipped('Deno not available');
      expect(await db.functions.invoke('echo', body: {'x': 1}), {
        'method': 'POST',
        'body': {'x': 1},
        'auth': true
      });
      final streamed = await db.functions.stream('echo', body: {'y': 2}).expand((c) => c).toList();
      expect(utf8.decode(streamed), contains('"y":2'));
    });

    test('realtime changes, broadcast and presence', () async {
      final change = Completer<Map<String, dynamic>>();
      final unsubscribe = await db.realtime.subscribe('todos', (c) {
        if (!change.isCompleted) change.complete(c);
      }, event: 'INSERT');
      await db.from('todos').insert({'title': 'live!'});
      final c = await change.future.timeout(const Duration(seconds: 10));
      expect(c['event'], 'INSERT');
      expect(c['record']['title'], 'live!');
      await unsubscribe();

      final heard = Completer<Object?>();
      final synced = Completer<void>();
      final room = db.channel('room:dart', broadcastSelf: true, broadcastAck: true)
        ..onBroadcast('hello', (m) {
          if (!heard.isCompleted) heard.complete(m['payload']);
        });
      room.onPresence('sync', (_) {
        if (room.presenceState().isNotEmpty && !synced.isCompleted) synced.complete();
      });
      expect(await room.subscribe(), ChannelStatus.subscribed);
      expect(await room.track({'name': 'Ada'}), isTrue);
      await synced.future.timeout(const Duration(seconds: 10));
      expect(room.presenceState().values.first.first['name'], 'Ada');
      expect(await room.send('hello', {'text': 'hi'}), isTrue);
      expect(await heard.future.timeout(const Duration(seconds: 10)), {'text': 'hi'});
      await room.unsubscribe();
    });
  });
}
