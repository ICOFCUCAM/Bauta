"""Runs the starter against a real Bauta server (clients/test-server.ts), as two users."""

from __future__ import annotations

import json
import os
import secrets
import stat
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import todos

ROOT = Path(__file__).resolve().parents[3]
PASSWORD = "correct horse battery staple"


@pytest.fixture(scope="module")
def server() -> Iterator[dict[str, Any]]:
    proc = subprocess.Popen(
        ["npx", "tsx", "clients/test-server.ts", "bauta_test_example_python"],
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None and proc.stdin is not None
    line = proc.stdout.readline()
    if not line:
        proc.kill()
        raise RuntimeError("the Bauta test server did not start")
    info: dict[str, Any] = json.loads(line)
    os.environ["BAUTA_URL"], os.environ["BAUTA_ANON_KEY"] = info["url"], info["anon_key"]
    yield info
    proc.stdin.close()
    proc.wait(timeout=30)


def run(session: Path, *args: str, capsys: pytest.CaptureFixture[str]) -> tuple[int, str]:
    code = todos.main(["--session-file", str(session), *args], password=PASSWORD)
    out = capsys.readouterr()
    return code, out.out + out.err


def test_the_cli_from_sign_up_to_remove(
    server: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ada, bo = tmp_path / "ada.json", tmp_path / "bo.json"
    assert run(ada, "list", capsys=capsys) == (1, "Not signed in: run `todos.py login <email>` first.\n")

    email = f"ada-{secrets.token_hex(4)}@example.com"
    assert run(ada, "signup", email, capsys=capsys) == (0, f"Signed in as {email}\n")
    # The session survives between runs, in a file only its owner can read.
    assert stat.S_IMODE(ada.stat().st_mode) == 0o600
    code, out = run(ada, "add", "Write the report", capsys=capsys)
    assert code == 0 and out.startswith("Added ")
    todo_id = out.split()[1].rstrip(":")
    assert run(ada, "done", todo_id, capsys=capsys) == (0, f"Finished {todo_id}\n")
    assert run(ada, "list", capsys=capsys)[1] == f"{int(todo_id):>4}  [x] Write the report\n"

    # Another user sees none of it and cannot change it (row level security).
    run(bo, "signup", f"bo-{secrets.token_hex(4)}@example.com", capsys=capsys)
    assert run(bo, "list", capsys=capsys) == (0, "")
    assert run(bo, "remove", todo_id, capsys=capsys) == (1, f"No todo {todo_id}\n")

    assert run(ada, "remove", todo_id, capsys=capsys) == (0, f"Removed {todo_id}\n")
    assert run(ada, "logout", capsys=capsys) == (0, "Signed out\n")
    assert run(ada, "list", capsys=capsys)[0] == 1


def test_a_wrong_password_is_an_error(
    server: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    email = f"cy-{secrets.token_hex(4)}@example.com"
    run(tmp_path / "a.json", "signup", email, capsys=capsys)
    code = todos.main(["--session-file", str(tmp_path / "b.json"), "login", email], password="wrong password here")
    assert code == 1
    assert capsys.readouterr().err.startswith("Error: ")
