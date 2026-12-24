// The Flutter screens of the todos starter. Everything that talks to Bauta is in
// packages/todos_core, which is tested against a real server.
//
//   flutter run --dart-define=BAUTA_URL=http://10.0.2.2:54321 --dart-define=BAUTA_ANON_KEY=...
//
// (10.0.2.2 is your computer from the Android emulator; use localhost on iOS, desktop or web.)
import 'dart:async';

import 'package:bauta/bauta.dart';
import 'package:flutter/material.dart';
import 'package:todos_core/todos_core.dart';

const url = String.fromEnvironment('BAUTA_URL', defaultValue: 'http://localhost:54321');
const anonKey = String.fromEnvironment('BAUTA_ANON_KEY');

void main() {
  if (anonKey.isEmpty) throw StateError('Pass --dart-define=BAUTA_ANON_KEY=... (`bauta keys` prints it).');
  runApp(TodosApp(repo: TodoRepository(Bauta(url, anonKey))));
}

class TodosApp extends StatelessWidget {
  const TodosApp({super.key, required this.repo});

  final TodoRepository repo;

  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'Todos on Bauta',
        theme: ThemeData(colorSchemeSeed: Colors.teal),
        home: StreamBuilder<AuthChange>(
          stream: repo.authChanges,
          builder: (context, _) => repo.signedIn ? TodosScreen(repo: repo) : SignInScreen(repo: repo),
        ),
      );
}

/// Shows a failed call as a snack bar instead of an unhandled error.
Future<void> attempt(BuildContext context, Future<void> Function() action) async {
  try {
    await action();
  } on BautaException catch (e) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
  }
}

class SignInScreen extends StatefulWidget {
  const SignInScreen({super.key, required this.repo});

  final TodoRepository repo;

  @override
  State<SignInScreen> createState() => _SignInScreenState();
}

class _SignInScreenState extends State<SignInScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Todos')),
        body: ListView(
          padding: const EdgeInsets.all(24),
          children: [
            TextField(
              controller: _email,
              decoration: const InputDecoration(labelText: 'Email'),
              keyboardType: TextInputType.emailAddress,
              autofillHints: const [AutofillHints.email],
            ),
            TextField(
              controller: _password,
              decoration: const InputDecoration(labelText: 'Password'),
              obscureText: true,
              autofillHints: const [AutofillHints.password],
            ),
            const SizedBox(height: 16),
            FilledButton(
              onPressed: () => attempt(context, () => widget.repo.signIn(_email.text.trim(), _password.text)),
              child: const Text('Sign in'),
            ),
            TextButton(
              onPressed: () => attempt(context, () => widget.repo.signUp(_email.text.trim(), _password.text)),
              child: const Text('Create an account'),
            ),
          ],
        ),
      );
}

class TodosScreen extends StatefulWidget {
  const TodosScreen({super.key, required this.repo});

  final TodoRepository repo;

  @override
  State<TodosScreen> createState() => _TodosScreenState();
}

class _TodosScreenState extends State<TodosScreen> {
  final _title = TextEditingController();
  late Future<List<Todo>> _todos = widget.repo.list();

  void _reload() => setState(() => _todos = widget.repo.list());

  @override
  void dispose() {
    _title.dispose();
    super.dispose();
  }

  Future<void> _add() => attempt(context, () async {
        final title = _title.text.trim();
        if (title.isEmpty) return;
        await widget.repo.add(title);
        _title.clear();
        _reload();
      });

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(
          title: Text(widget.repo.email ?? 'Todos'),
          actions: [
            IconButton(
              tooltip: 'Sign out',
              icon: const Icon(Icons.logout),
              onPressed: () => attempt(context, widget.repo.signOut),
            ),
          ],
        ),
        body: Column(
          children: [
            Padding(
              padding: const EdgeInsets.all(16),
              child: TextField(
                controller: _title,
                decoration: InputDecoration(
                  labelText: 'New todo',
                  suffixIcon: IconButton(tooltip: 'Add', icon: const Icon(Icons.add), onPressed: _add),
                ),
                onSubmitted: (_) => _add(),
              ),
            ),
            Expanded(
              child: FutureBuilder<List<Todo>>(
                future: _todos,
                builder: (context, snap) {
                  if (snap.hasError) return Center(child: Text('Could not load your todos: ${snap.error}'));
                  if (!snap.hasData) return const Center(child: CircularProgressIndicator());
                  final todos = snap.data!;
                  if (todos.isEmpty) return const Center(child: Text('Nothing to do yet.'));
                  return ListView(
                    children: [
                      for (final t in todos)
                        CheckboxListTile(
                          value: t.done,
                          title: Text(t.title),
                          onChanged: (v) => attempt(context, () async {
                            await widget.repo.setDone(t.id, v ?? false);
                            _reload();
                          }),
                          secondary: IconButton(
                            tooltip: 'Delete',
                            icon: const Icon(Icons.delete_outline),
                            onPressed: () => attempt(context, () async {
                              await widget.repo.remove(t.id);
                              _reload();
                            }),
                          ),
                        ),
                    ],
                  );
                },
              ),
            ),
          ],
        ),
      );
}
