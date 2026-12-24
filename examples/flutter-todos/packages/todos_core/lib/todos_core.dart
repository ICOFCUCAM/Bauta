/// The todos starter's data layer: who is signed in, and their todos. Row level security on the
/// table means every query only ever sees the signed-in user's own rows.
library;

import 'package:bauta/bauta.dart';

class Todo {
  const Todo({required this.id, required this.title, required this.done});

  factory Todo.fromJson(Map<String, dynamic> json) =>
      Todo(id: json['id'] as int, title: json['title'] as String, done: json['done'] as bool);

  final int id;
  final String title;
  final bool done;
}

class TodoRepository {
  TodoRepository(this.db);

  final Bauta db;

  /// Emits whenever the user signs in, signs out or the session is refreshed.
  Stream<AuthChange> get authChanges => db.auth.onAuthStateChange;

  bool get signedIn => db.auth.currentSession != null;
  String? get email => db.auth.currentSession?.user['email'] as String?;

  Future<void> signUp(String email, String password) => db.auth.signUp(email: email, password: password);

  Future<void> signIn(String email, String password) => db.auth.signInWithPassword(email: email, password: password);

  Future<void> signOut() => db.auth.signOut();

  Future<List<Todo>> list() async {
    final rows = (await db.from('todos').select('id,title,done').order('id').execute()).data as List<dynamic>;
    return [for (final r in rows) Todo.fromJson(r as Map<String, dynamic>)];
  }

  /// user_id defaults to auth.uid(); the policy refuses rows for anyone else.
  Future<Todo> add(String title) async {
    final row = (await db.from('todos').insert({'title': title}).select('id,title,done').single().execute()).data;
    return Todo.fromJson(row as Map<String, dynamic>);
  }

  /// False when there is no such todo for this user.
  Future<bool> setDone(int id, bool done) async =>
      ((await db.from('todos').update({'done': done}).eq('id', id).select('id').execute()).data as List<dynamic>)
          .isNotEmpty;

  /// False when there is no such todo for this user.
  Future<bool> remove(int id) async =>
      ((await db.from('todos').delete().eq('id', id).select('id').execute()).data as List<dynamic>).isNotEmpty;
}
