"""A command-line todo list on Bauta.

    export BAUTA_URL=http://localhost:54321 BAUTA_ANON_KEY=...   # `bauta keys` prints the anon key
    python todos.py signup ada@example.com      # asks for a password
    python todos.py add "Write the report"
    python todos.py list
    python todos.py done 1
    python todos.py remove 1
    python todos.py logout

The session is kept in a file only you can read (BAUTA_SESSION_FILE, default ~/.bauta-todos.json),
so you stay signed in between runs; row level security means you only ever see your own todos.
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from bauta import BautaError, Client, create_client


class FileStorage:
    """Keeps the session in a JSON file created with permissions 0600."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def _read(self) -> dict[str, str]:
        try:
            data = json.loads(self.path.read_text())
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def get_item(self, key: str) -> str | None:
        return self._read().get(key)

    def set_item(self, key: str, value: str) -> None:
        data = self._read()
        data[key] = value
        self._write(data)

    def remove_item(self, key: str) -> None:
        data = self._read()
        if data.pop(key, None) is not None:
            self._write(data)

    def _write(self, data: dict[str, str]) -> None:
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(data, f)


def connect(session_file: Path) -> Client:
    url, key = os.environ.get("BAUTA_URL"), os.environ.get("BAUTA_ANON_KEY")
    if not url or not key:
        raise SystemExit("Set BAUTA_URL and BAUTA_ANON_KEY (`bauta keys` prints the local anon key).")
    return create_client(url, key, session_storage=FileStorage(session_file))


def list_todos(db: Client) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = db.table("todos").select("id,title,done").order("id").execute().data
    return rows


def add_todo(db: Client, title: str) -> dict[str, Any]:
    # user_id defaults to auth.uid(); the policy refuses rows for anyone else.
    row: dict[str, Any] = db.table("todos").insert({"title": title}).select("id,title,done").single().execute().data
    return row


def finish_todo(db: Client, todo_id: int) -> bool:
    return bool(db.table("todos").update({"done": True}).eq("id", todo_id).select("id").execute().data)


def remove_todo(db: Client, todo_id: int) -> bool:
    return bool(db.table("todos").delete().eq("id", todo_id).select("id").execute().data)


def main(argv: Sequence[str] | None = None, password: str | None = None) -> int:
    p = argparse.ArgumentParser(prog="todos", description="A todo list on Bauta.")
    p.add_argument("--session-file", type=Path, default=os.environ.get("BAUTA_SESSION_FILE", "~/.bauta-todos.json"))
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("signup", "login"):
        sub.add_parser(name).add_argument("email")
    sub.add_parser("logout")
    sub.add_parser("list")
    sub.add_parser("add").add_argument("title")
    for name in ("done", "remove"):
        sub.add_parser(name).add_argument("id", type=int)
    args = p.parse_args(argv)

    with connect(Path(args.session_file).expanduser()) as db:
        try:
            if args.cmd in ("signup", "login"):
                pw = password if password is not None else getpass.getpass("Password: ")
                if args.cmd == "signup":
                    db.auth.sign_up(email=args.email, password=pw)
                else:
                    db.auth.sign_in_with_password(email=args.email, password=pw)
                print(f"Signed in as {args.email}")
                return 0
            if db.auth.get_session() is None:
                print("Not signed in: run `todos.py login <email>` first.", file=sys.stderr)
                return 1
            if args.cmd == "logout":
                db.auth.sign_out()
                print("Signed out")
            elif args.cmd == "list":
                for t in list_todos(db):
                    print(f"{t['id']:>4}  [{'x' if t['done'] else ' '}] {t['title']}")
            elif args.cmd == "add":
                t = add_todo(db, args.title)
                print(f"Added {t['id']}: {t['title']}")
            elif args.cmd in ("done", "remove"):
                ok = finish_todo(db, args.id) if args.cmd == "done" else remove_todo(db, args.id)
                if not ok:
                    print(f"No todo {args.id}", file=sys.stderr)
                    return 1
                print(f"{'Finished' if args.cmd == 'done' else 'Removed'} {args.id}")
        except BautaError as e:
            print(f"Error: {e}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
