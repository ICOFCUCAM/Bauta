# stopalava (Dart & Flutter)

The Dart client for [Stopalava](https://github.com/ICOFCUCAM/stopalava): database queries, auth, storage, realtime and Edge Functions. Pure Dart, so it works in Flutter apps (iOS, Android, web, desktop) and on the server.

Not yet on pub.dev. Depend on it from the repository:

```yaml
dependencies:
  stopalava:
    git:
      url: https://github.com/ICOFCUCAM/stopalava
      path: clients/dart
```

## Quick start

```dart
import 'package:stopalava/stopalava.dart';

final db = Stopalava('https://api.example.com', anonKey);

await db.auth.signInWithPassword(email: 'ada@example.com', password: 'correct horse battery staple');

await db.from('todos').insert({'title': 'Write docs'});
final todos = await db.from('todos').select('id,title,done').eq('done', false).order('id', ascending: false).limit(10);
```

Errors throw `StopalavaException` with `status`, `code` (e.g. `invalid_credentials`) and `requestId`.

## Database

Await a query for its rows, or call `.execute()` for the row count and status too:

```dart
final res = await db.from('todos').select('*', true).inFilter('priority', [1, 2]).range(0, 19).execute();
res.data; res.count;

await db.from('todos').update({'done': true}).eq('id', 1).select(); // the updated rows
await db.from('todos').upsert({'id': 1, 'title': 'A'}, onConflict: 'id');
await db.from('todos').delete().eq('id', 1);
final todo = await db.from('todos').select().eq('id', 1).single(); // one map

await db.rpc('add', {'a': 1, 'b': 2}); // 3
```

Filters: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `isFilter`, `inFilter`, `contains`, `containedBy`, `textSearch`, `not`, `or`, `filter`. Row-level security applies to everything.

## Auth

```dart
await db.auth.signUp(email: 'ada@example.com', password: '...');
await db.auth.signInWithOtp(phone: '+14155550123');          // texts a code
await db.auth.verifyOtp(phone: '+14155550123', token: '123456', type: 'sms');

// Native Sign in with Apple / Google Sign-In: pass the ID token from the platform SDK.
await db.auth.signInWithIdToken(provider: 'apple', idToken: credential.identityToken!, nonce: rawNonce);

// Browser-based OAuth (PKCE): open the URL, then handle the deep link back.
final url = await db.auth.getOAuthSignInUrl(provider: 'github', redirectTo: 'myapp://login-callback');
await db.auth.exchangeCodeForSession(codeFromDeepLink);

db.auth.onAuthStateChange.listen((change) => print(change.event));
await db.auth.signOut();
```

Access tokens are refreshed automatically before they expire. Sessions live in memory by default; implement `SessionStorage` (`read`, `write`, `delete`) with e.g. `flutter_secure_storage` to keep users signed in between launches:

```dart
final db = Stopalava(url, anonKey, sessionStorage: SecureSessionStorage());
```

MFA: `db.auth.mfa.enroll()`, `challengeAndVerify(factorId:, code:)`, `listFactors()`, `unenroll()`.
Admin (service key, server-side only): `db.auth.admin.listUsers()`, `createUser(...)`, `updateUserById(...)`, `deleteUser(...)`.

## Storage

```dart
final avatars = db.storage.from('avatars');
await avatars.upload('ada/me.png', bytes, contentType: 'image/png', upsert: true);
final thumb = await avatars.download('ada/me.png',
    transform: const TransformOptions(width: 200, height: 200, format: 'webp'));
final link = await avatars.createSignedUrl('ada/me.png', 3600);
final url = avatars.getPublicUrl('ada/me.png');
```

## Edge Functions

```dart
final reply = await db.functions.invoke('hello', body: {'name': 'Ada'});

await for (final chunk in db.functions.stream('chat', body: {'prompt': 'Hi'})) {
  stdout.add(chunk); // streamed output
}
```

## Realtime

```dart
final unsubscribe = await db.realtime.subscribe('todos', (change) {
  print('${change['event']} ${change['record']}');
}, event: 'INSERT');

final room = db.channel('room:lobby', broadcastSelf: true)
  ..onBroadcast('message', (m) => print(m['payload']))
  ..onPresence('sync', (_) => print(room.presenceState()));
await room.subscribe();
await room.send('message', {'text': 'hello'});
await room.track({'name': 'Ada'});
```

The connection reconnects by itself and re-subscribes everything.

## Development

```bash
dart pub get
dart analyze && dart format --set-exit-if-changed -l 120 lib test
dart test   # starts a real Stopalava server (needs Node and PostgreSQL, like the main test suite)
```
