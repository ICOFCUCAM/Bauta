# Python todos

A command-line todo list with the Python client (`bauta`), Python 3.10 or later.

```bash
cd examples/python-todos
python -m venv .venv && .venv/bin/pip install -r requirements.txt   # or: pip install -e ../../clients/python
export BAUTA_URL=http://localhost:54321 BAUTA_ANON_KEY=...          # from `npx bauta keys`
.venv/bin/python todos.py signup ada@example.com
.venv/bin/python todos.py add "Write the report"
.venv/bin/python todos.py list
.venv/bin/python todos.py done 1
```

The session is saved in `~/.bauta-todos.json` (or `BAUTA_SESSION_FILE`), created readable only by you, so you stay signed in between runs. `todos.py logout` signs out and forgets it.

Tests (they start a Bauta server from this repository, so run `npm ci` in the root first): `pip install pytest && pytest`.
