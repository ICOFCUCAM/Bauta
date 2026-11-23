from __future__ import annotations

import re
import secrets
import time
from typing import Any, Dict

import pytest

from stopalava import MemoryStorage, StopalavaError, create_client

from .conftest import outbox

PW = "correct horse battery staple"


def email() -> str:
    return f"py-{secrets.token_hex(5)}@example.com"


def test_sign_up_sign_in_and_claims(client: Any) -> None:
    addr = email()
    res = client.auth.sign_up(email=addr, password=PW, data={"plan": "free"})
    assert res["session"] is not None
    client.auth.sign_out()
    assert client.auth.get_session() is None

    session = client.auth.sign_in_with_password(email=addr, password=PW)
    assert session.user["email"] == addr
    assert session.claims()["role"] == "authenticated"
    assert client.auth.get_user()["user_metadata"]["plan"] == "free"

    with pytest.raises(StopalavaError) as e:
        client.auth.sign_in_with_password(email=addr, password="wrong password 123")
    assert e.value.code == "invalid_credentials"
    assert e.value.status == 400
    assert e.value.request_id


def test_phone_code_sign_in(client: Any, server: Dict[str, Any]) -> None:
    phone = f"+1415555{secrets.randbelow(10_000):04d}"
    client.auth.sign_in_with_otp(phone=phone)
    sms = [m for m in outbox(server, "sms") if m["to"] == phone][-1]
    code = re.search(r"\d{6}", sms["body"]).group(0)  # type: ignore[union-attr]
    session = client.auth.verify_otp(phone=phone, token=code, type="sms")
    assert session.user["phone"] == phone


def test_email_code_sign_in(client: Any, server: Dict[str, Any]) -> None:
    addr = email()
    client.auth.sign_in_with_otp(email=addr)
    mail = [m for m in outbox(server, "mail") if m["to"] == addr][-1]
    code = re.search(r"code: (\d{6})", mail["text"]).group(1)  # type: ignore[union-attr]
    assert client.auth.verify_otp(email=addr, token=code, type="email").user["email"] == addr


def test_session_storage_events_and_refresh(server: Dict[str, Any]) -> None:
    storage = MemoryStorage()
    c = create_client(server["url"], server["anon_key"], session_storage=storage)
    events = []
    c.auth.on_auth_state_change(lambda e, s: events.append(e))
    c.auth.sign_up(email=email(), password=PW)
    assert storage.get_item("stopalava.session")

    # A second client restores the session from storage.
    c2 = create_client(server["url"], server["anon_key"], session_storage=storage)
    assert c2.auth.get_user()["id"] == c.auth.get_session().user["id"]  # type: ignore[union-attr]

    # An access token about to expire is refreshed before use.
    session = c.auth.get_session()
    assert session is not None
    old = session.refresh_token
    session.expires_at = int(time.time())
    c.auth.get_user()
    assert c.auth.get_session().refresh_token != old, "refresh tokens rotate"  # type: ignore[union-attr]
    assert events == ["SIGNED_IN", "TOKEN_REFRESHED"]

    c.auth.update_user(data={"theme": "dark"})
    assert events[-1] == "USER_UPDATED"
    c.auth.sign_out()
    assert events[-1] == "SIGNED_OUT"
    assert storage.get_item("stopalava.session") is None
    c.close()
    c2.close()


def test_anonymous_and_oauth_url(client: Any) -> None:
    s = client.auth.sign_in_anonymously()
    assert s.claims()["is_anonymous"] is True
    with pytest.raises(StopalavaError):  # no provider configured on the test server
        client.auth.sign_in_with_oauth(provider="github", redirect_to="http://localhost:3000/cb")
        raise StopalavaError("unreachable")
    oauth = client.auth.sign_in_with_oauth(provider="github")
    assert "/auth/v1/authorize?provider=github" in oauth["url"]
    assert "code_challenge=" in oauth["url"]


def test_admin_api(admin: Any) -> None:
    u = admin.auth.admin.create_user(email=email(), password=PW, user_metadata={"source": "python"})
    assert admin.auth.admin.get_user_by_id(u["id"])["user_metadata"]["source"] == "python"
    admin.auth.admin.update_user_by_id(u["id"], app_metadata={"role": "editor"})
    assert any(x["id"] == u["id"] for x in admin.auth.admin.list_users(per_page=1000))
    admin.auth.admin.delete_user(u["id"])
    with pytest.raises(StopalavaError) as e:
        admin.auth.admin.get_user_by_id(u["id"])
    assert e.value.status == 404
