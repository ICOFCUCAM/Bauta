# stopalava (Python)

The Python client for [Stopalava](https://github.com/ICOFCUCAM/stopalava): database queries, auth, storage, realtime and Edge Functions.

Not yet on PyPI. Install it from the repository:

```bash
pip install "stopalava @ git+https://github.com/ICOFCUCAM/stopalava#subdirectory=clients/python"
```

Python 3.10+. Dependencies: `httpx` and `websockets`.

## Quick start

```python
from stopalava import create_client

db = create_client("https://api.example.com", ANON_KEY)

db.auth.sign_in_with_password(email="ada@example.com", password="correct horse battery staple")

db.table("todos").insert({"title": "Write docs"}).execute()
todos = db.table("todos").select("id,title,done").eq("done", False).order("id", desc=True).limit(10).execute().data
```

Errors raise `StopalavaError` with `.status`, `.code` (e.g. `invalid_credentials`) and `.request_id`.

## Database

```python
res = (
    db.table("todos")
    .select("*", count="exact")
    .in_("priority", [1, 2])
    .ilike("title", "%docs%")
    .range(0, 19)
    .execute()
)
res.data, res.count

db.table("todos").update({"done": True}).eq("id", 1).select().execute()  # returns the updated rows
db.table("todos").upsert([{"id": 1, "title": "A"}], on_conflict="id").execute()
db.table("todos").delete().eq("id", 1).execute()
db.table("todos").select("*").eq("id", 1).single().execute().data  # one dict

db.rpc("add", {"a": 1, "b": 2})  # 3
```

Filters: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `is_`, `in_`, `contains`, `contained_by`, `text_search`, `not_`, `or_`, `filter`. Row-level security applies to everything.

## Auth

```python
db.auth.sign_up(email="ada@example.com", password="...")
db.auth.sign_in_with_otp(phone="+14155550123")              # texts a code
db.auth.verify_otp(phone="+14155550123", token="123456", type="sms")
db.auth.sign_in_with_id_token(provider="apple", token=id_token, nonce=raw_nonce)

oauth = db.auth.sign_in_with_oauth(provider="github", redirect_to="https://app.example.com/callback")
# send the browser to oauth["url"]; on the callback page:
db.auth.exchange_code_for_session(code)

db.auth.get_user()
db.auth.update_user(data={"theme": "dark"})
db.auth.on_auth_state_change(lambda event, session: print(event))
db.auth.sign_out()
```

Access tokens are refreshed automatically when they're about to expire. By default the session lives in memory; pass `session_storage=` (any object with `get_item`, `set_item` and `remove_item`) to keep it between runs.

MFA: `db.auth.mfa.enroll()`, `challenge_and_verify(factor_id=..., code=...)`, `list_factors()`, `unenroll()`.
Admin (service key, server-side only): `db.auth.admin.list_users()`, `create_user(...)`, `update_user_by_id(...)`, `delete_user(...)`, `invite_user_by_email(...)`, `generate_link(...)`.

## Storage

```python
avatars = db.storage.from_("avatars")
avatars.upload("ada/me.png", open("me.png", "rb"), upsert=True)
avatars.download("ada/me.png", transform={"width": 200, "height": 200, "format": "webp"})
avatars.create_signed_url("ada/me.png", 3600)
avatars.get_public_url("ada/me.png")
avatars.list("ada/")
avatars.remove(["ada/me.png"])
```

## Edge Functions

```python
db.functions.invoke("hello", body={"name": "Ada"})

for chunk in db.functions.stream("chat", body={"prompt": "Hi"}):  # streamed output
    print(chunk.decode(), end="")
```

## Realtime

```python
def on_change(change):
    print(change["event"], change.get("record"))

unsubscribe = db.realtime.subscribe("todos", on_change, event="INSERT")

room = db.channel("room:lobby", broadcast_self=True)
room.on_broadcast("message", lambda m: print(m["payload"]))
room.on_presence("sync", lambda _: print(room.presence_state()))
room.subscribe()
room.send("message", {"text": "hello"})
room.track({"name": "Ada"})
```

Realtime runs on a background thread and reconnects by itself; callbacks are called on that thread.

## Development

```bash
python -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/pytest     # starts a real Stopalava server (needs Node and PostgreSQL, like the main test suite)
.venv/bin/mypy && .venv/bin/ruff check src tests
```
