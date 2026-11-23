from __future__ import annotations

import threading
from typing import Any, Dict, List

import pytest

from stopalava import StopalavaError


def test_crud_filters_and_count(user: Any) -> None:
    t = user.table("todos")
    rows = (
        t.insert(
            [
                {"title": "Write docs", "priority": 2, "tags": ["work"]},
                {"title": "Buy milk", "priority": 1, "tags": ["home", "shopping"]},
                {"title": 'Ship (v1), "quoted"', "priority": 3},
            ]
        )
        .select("id,title")
        .execute()
        .data
    )
    assert len(rows) == 3

    res = t.select("*", count="exact").gte("priority", 2).order("priority", desc=True).execute()
    assert [r["priority"] for r in res.data] == [3, 2]
    assert res.count == 2

    assert t.select("title").ilike("title", "%DOCS%").execute().data == [{"title": "Write docs"}]
    assert len(t.select("id").in_("title", ["Buy milk", 'Ship (v1), "quoted"']).execute().data) == 2
    assert t.select("title").contains("tags", ["home"]).single().execute().data["title"] == "Buy milk"
    assert t.select("id").eq("title", "nope").maybe_single().execute().data is None
    assert len(t.select("id").or_("priority.eq.1,priority.eq.3").execute().data) == 2
    assert len(t.select("id").not_("priority", "eq", 1).execute().data) == 2
    assert len(t.select("id").order("id").range(0, 1).execute().data) == 2

    updated = t.update({"done": True}).eq("priority", 1).select().execute().data
    assert updated[0]["done"] is True
    t.delete().eq("done", True).execute()
    assert len(t.select("id").execute().data) == 2

    with pytest.raises(StopalavaError) as e:
        t.select("id").single().execute()
    assert e.value.code == "not_single"


def test_rls_hides_other_users_rows(user: Any, client: Any, server: Dict[str, Any]) -> None:
    from stopalava import create_client

    user.table("todos").insert({"title": "private"}).execute()
    other = create_client(server["url"], server["anon_key"])
    other.auth.sign_in_anonymously()
    assert other.table("todos").select("*").eq("title", "private").execute().data == []
    other.close()


def test_rpc(client: Any) -> None:
    assert client.rpc("add", {"a": 2, "b": 3}) == 5


def test_storage(admin: Any) -> None:
    admin.storage.create_bucket("py-files", public=True)
    b = admin.storage.from_("py-files")
    b.upload("docs/hello world.txt", "hi there", content_type="text/plain")
    assert b.download("docs/hello world.txt") == b"hi there"
    assert [o["name"] for o in b.list("docs/")] == ["docs/hello world.txt"]
    assert b.info("docs/hello world.txt")["mime_type"] == "text/plain"

    b.copy("docs/hello world.txt", "docs/copy.txt")
    b.move("docs/copy.txt", "archive/copy.txt")
    assert b.download("archive/copy.txt") == b"hi there"

    import httpx

    signed = b.create_signed_url("docs/hello world.txt", 60)
    assert httpx.get(signed).content == b"hi there"
    assert httpx.get(b.get_public_url("docs/hello world.txt")).content == b"hi there"

    up = b.create_signed_upload_url("uploads/u.txt")
    b.upload_to_signed_url("uploads/u.txt", up["token"], b"via signed url", content_type="text/plain")
    assert b.download("uploads/u.txt") == b"via signed url"

    b.remove(["docs/hello world.txt", "archive/copy.txt", "uploads/u.txt"])
    assert b.list() == []
    admin.storage.delete_bucket("py-files")
    assert all(x["id"] != "py-files" for x in admin.storage.list_buckets())


def test_functions(user: Any, server: Dict[str, Any]) -> None:
    if not server["functions"]:
        pytest.skip("Deno not available")
    out = user.functions.invoke("echo", body={"x": 1})
    assert out == {"method": "POST", "body": {"x": 1}, "auth": True}
    chunks = b"".join(user.functions.stream("echo", body={"y": 2}))
    assert b'"y":2' in chunks


def test_realtime_changes_and_channels(user: Any, server: Dict[str, Any]) -> None:
    got: List[Dict[str, Any]] = []
    seen = threading.Event()

    def on_change(change: Dict[str, Any]) -> None:
        got.append(change)
        seen.set()

    unsubscribe = user.realtime.subscribe("todos", on_change, event="INSERT")
    user.table("todos").insert({"title": "live!"}).execute()
    assert seen.wait(10), "no change event"
    assert got[0]["event"] == "INSERT"
    assert got[0]["record"]["title"] == "live!"
    unsubscribe()

    messages: List[Any] = []
    synced = threading.Event()
    heard = threading.Event()
    room = user.channel("room:python", broadcast_self=True, broadcast_ack=True)
    room.on_broadcast("hello", lambda m: (messages.append(m["payload"]), heard.set()))
    room.on_presence("sync", lambda _: synced.set() if room.presence_state() else None)
    assert room.subscribe() == "SUBSCRIBED"
    assert room.track({"name": "Ada"}) == "ok"
    assert synced.wait(10)
    assert list(room.presence_state().values())[0][0]["name"] == "Ada"
    assert room.send("hello", {"text": "hi"}) == "ok"
    assert heard.wait(10)
    assert messages == [{"text": "hi"}]
    room.unsubscribe()
    user.realtime.disconnect()
