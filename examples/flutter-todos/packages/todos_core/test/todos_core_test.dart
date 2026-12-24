// Runs the starter's data layer against a real Bauta server (clients/test-server.ts), as two users.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:bauta/bauta.dart';
import 'package:test/test.dart';
import 'package:todos_core/todos_core.dart';

late Process server;
late Map<String, dynamic> info;
const pw = 'correct horse battery staple';
final rnd = Random();
String email(String who) => '$who-${rnd.nextInt(1 << 32)}@example.com';
TodoRepository repo() => TodoRepository(Bauta(info['url'] as String, info['anon_key'] as String));

void main() {
  setUpAll(() async {
    server = await Process.start(
      'npx',
      ['tsx', 'clients/test-server.ts', 'bauta_test_example_flutter'],
      workingDirectory: '../../../..',
    );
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

  test('sign up, add, finish, list and remove; another user sees none of it', () async {
    final ada = repo();
    final events = <AuthEvent>[];
    final sub = ada.authChanges.listen((c) => events.add(c.event));
    expect(ada.signedIn, isFalse);
    final addr = email('ada');
    await ada.signUp(addr, pw);
    expect(ada.signedIn, isTrue);
    expect(ada.email, addr);

    final todo = await ada.add('Write the report');
    expect(todo.done, isFalse);
    expect(await ada.setDone(todo.id, true), isTrue);
    final listed = await ada.list();
    expect(listed.map((t) => (t.id, t.title, t.done)), [(todo.id, 'Write the report', true)]);

    final bo = repo();
    await bo.signUp(email('bo'), pw);
    expect(await bo.list(), isEmpty);
    expect(await bo.setDone(todo.id, false), isFalse);
    expect(await bo.remove(todo.id), isFalse);

    expect(await ada.remove(todo.id), isTrue);
    expect(await ada.list(), isEmpty);
    await ada.signOut();
    expect(ada.signedIn, isFalse);
    await Future<void>.delayed(Duration.zero);
    expect(events, containsAllInOrder([AuthEvent.signedIn, AuthEvent.signedOut]));
    await sub.cancel();
    await ada.db.dispose();
    await bo.db.dispose();
  });

  test('a wrong password is refused', () async {
    final r = repo();
    final addr = email('cy');
    await r.signUp(addr, pw);
    await r.signOut();
    await expectLater(r.signIn(addr, 'wrong password here'), throwsA(isA<BautaException>()));
    expect(r.signedIn, isFalse);
    await r.db.dispose();
  });
}
