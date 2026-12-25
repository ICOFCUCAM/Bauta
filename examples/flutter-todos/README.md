# Flutter todos

A Flutter todo list with the Dart client (`bauta`).

- `packages/todos_core`: the data layer (sign-in, the session, todos) in plain Dart. Its tests run against a real Bauta server in CI, without Flutter.
- `lib/main.dart`: the screens, a sign-in screen and the list, built on `todos_core`.

```bash
cd examples/flutter-todos
flutter create --platforms=android,ios,web .   # once: adds the platform folders
flutter run --dart-define=BAUTA_URL=http://localhost:54321 --dart-define=BAUTA_ANON_KEY=...
```

On the Android emulator use `http://10.0.2.2:54321`: that is your computer from inside the emulator.

Tests for the data layer (they start a Bauta server from this repository, so run `npm ci` in the root first):

```bash
cd packages/todos_core && dart pub get && dart test
```

CI does not build the Flutter screens themselves: that needs the Flutter SDK in CI.
