from __future__ import annotations

import base64
import hashlib
import json
import secrets
import threading
import time
from dataclasses import asdict, dataclass, field
from typing import Any, Callable, Dict, List, Literal, Optional, Protocol
from urllib.parse import urlencode

from ._http import Http
from .errors import StopalavaError

AuthEvent = Literal[
    "SIGNED_IN",
    "SIGNED_OUT",
    "TOKEN_REFRESHED",
    "USER_UPDATED",
    "PASSWORD_RECOVERY",
    "MFA_CHALLENGE_VERIFIED",
]
User = Dict[str, Any]

#: Refresh the access token when it has less than this many seconds left.
REFRESH_MARGIN = 30


@dataclass
class Session:
    access_token: str
    refresh_token: str
    expires_in: int
    expires_at: int
    user: User = field(default_factory=dict)
    token_type: str = "bearer"

    @classmethod
    def from_json(cls, d: Dict[str, Any]) -> Session:
        return cls(
            access_token=d["access_token"],
            refresh_token=d["refresh_token"],
            expires_in=int(d.get("expires_in", 3600)),
            expires_at=int(d.get("expires_at") or time.time() + int(d.get("expires_in", 3600))),
            user=d.get("user") or {},
            token_type=d.get("token_type", "bearer"),
        )

    def claims(self) -> Dict[str, Any]:
        """The access token's claims (decoded, not verified: the server verifies them)."""
        payload = self.access_token.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


class SessionStorage(Protocol):
    """Where to keep the session between runs (e.g. a file or keyring). Default: memory only."""

    def get_item(self, key: str) -> Optional[str]: ...
    def set_item(self, key: str, value: str) -> None: ...
    def remove_item(self, key: str) -> None: ...


class MemoryStorage:
    def __init__(self) -> None:
        self.data: Dict[str, str] = {}

    def get_item(self, key: str) -> Optional[str]:
        return self.data.get(key)

    def set_item(self, key: str, value: str) -> None:
        self.data[key] = value

    def remove_item(self, key: str) -> None:
        self.data.pop(key, None)


def _b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class AuthClient:
    """Sign-up, sign-in and the user's session. Access tokens are refreshed automatically."""

    def __init__(
        self,
        http: Http,
        *,
        storage: SessionStorage | None = None,
        storage_key: str = "stopalava.session",
        auto_refresh_token: bool = True,
    ) -> None:
        self._http = http
        self._storage: SessionStorage = storage or MemoryStorage()
        self._key = storage_key
        self._auto_refresh = auto_refresh_token
        self._lock = threading.RLock()
        self._listeners: List[Callable[[AuthEvent, Optional[Session]], None]] = []
        self._session: Session | None = None
        raw = self._storage.get_item(self._key)
        if raw:
            try:
                self._session = Session(**json.loads(raw))
            except (ValueError, TypeError):
                self._storage.remove_item(self._key)
        self.mfa = MfaApi(http, self)
        self.admin = AdminApi(http)

    # ------------------------------------------------------------------ session

    def access_token(self) -> str | None:
        """The current access token, refreshed first if it is about to expire."""
        with self._lock:
            s = self._session
            if s is None:
                return None
            if self._auto_refresh and s.expires_at - time.time() < REFRESH_MARGIN:
                try:
                    self.refresh_session()
                except StopalavaError as e:
                    if e.status in (400, 401, 403):  # the session is gone: sign out locally
                        self._set_session(None, "SIGNED_OUT")
                        return None
                    raise
            return self._session.access_token if self._session else None

    def get_session(self) -> Session | None:
        self.access_token()
        return self._session

    def set_session(self, access_token: str, refresh_token: str) -> Session:
        """Restore a session (e.g. tokens your app stored elsewhere). Refreshes it to get a fresh access token."""
        s = Session(access_token, refresh_token, 0, 0)
        self._set_session(s, "SIGNED_IN", notify=False)
        return self.refresh_session()

    def refresh_session(self) -> Session:
        with self._lock:
            if self._session is None:
                raise StopalavaError("Not signed in", 401, "not_signed_in")
            data = self._http.json(
                "POST",
                "/auth/v1/token",
                params={"grant_type": "refresh_token"},
                json={"refresh_token": self._session.refresh_token},
                anonymous=True,
            )
            return self._set_session(Session.from_json(data), "TOKEN_REFRESHED")

    def on_auth_state_change(self, listener: Callable[[AuthEvent, Optional[Session]], None]) -> Callable[[], None]:
        """
        Call `listener(event, session)` on sign-in, sign-out, refresh and user updates.
        Returns an unsubscribe function.
        """
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def _set_session(self, s: Session | None, event: AuthEvent, notify: bool = True) -> Any:
        with self._lock:
            self._session = s
            if s is None:
                self._storage.remove_item(self._key)
            else:
                self._storage.set_item(self._key, json.dumps(asdict(s)))
        if notify:
            for listener in list(self._listeners):
                listener(event, s)
        return s

    def _grant(self, grant: str, body: Dict[str, Any], event: AuthEvent = "SIGNED_IN") -> Session:
        data = self._http.json("POST", "/auth/v1/token", params={"grant_type": grant}, json=body, anonymous=True)
        return self._set_session(Session.from_json(data), event)

    # ------------------------------------------------------------------ sign up / sign in

    def sign_up(
        self,
        *,
        email: str | None = None,
        phone: str | None = None,
        password: str,
        data: Dict[str, Any] | None = None,
        redirect_to: str | None = None,
    ) -> Dict[str, Any]:
        """Create an account. Returns {"user", "session"}; session is None until the email or phone is confirmed."""
        body = {"email": email, "phone": phone, "password": password, "data": data, "redirect_to": redirect_to}
        res = self._http.json(
            "POST", "/auth/v1/signup", json={k: v for k, v in body.items() if v is not None}, anonymous=True
        )
        if "access_token" in res:
            session = self._set_session(Session.from_json(res), "SIGNED_IN")
            return {"user": res["user"], "session": session}
        return {"user": res["user"], "session": None}

    def sign_in_with_password(self, *, password: str, email: str | None = None, phone: str | None = None) -> Session:
        body: Dict[str, Any] = {"password": password}
        body.update({"email": email} if email is not None else {"phone": phone})
        return self._grant("password", body)

    def sign_in_anonymously(self, data: Dict[str, Any] | None = None) -> Session:
        res = self._http.json("POST", "/auth/v1/signup", json={"data": data} if data else {}, anonymous=True)
        return self._set_session(Session.from_json(res), "SIGNED_IN")

    def sign_in_with_otp(
        self,
        *,
        email: str | None = None,
        phone: str | None = None,
        should_create_user: bool = True,
        redirect_to: str | None = None,
        data: Dict[str, Any] | None = None,
    ) -> None:
        """Email a magic link and code, or text a code to a phone. Finish with verify_otp()."""
        body: Dict[str, Any] = {"create_user": should_create_user}
        if email is not None:
            body["email"] = email
        if phone is not None:
            body["phone"] = phone
        if redirect_to:
            body["redirect_to"] = redirect_to
        if data:
            body["data"] = data
        self._http.send("POST", "/auth/v1/otp", json=body, anonymous=True)

    def verify_otp(
        self,
        *,
        type: Literal["email", "signup", "magiclink", "recovery", "invite", "email_change", "sms", "phone_change"],
        token: str | None = None,
        email: str | None = None,
        phone: str | None = None,
        token_hash: str | None = None,
    ) -> Session:
        body = {"type": type, "token": token, "email": email, "phone": phone, "token_hash": token_hash}
        res = self._http.json(
            "POST", "/auth/v1/verify", json={k: v for k, v in body.items() if v is not None}, anonymous=True
        )
        return self._set_session(Session.from_json(res), "PASSWORD_RECOVERY" if type == "recovery" else "SIGNED_IN")

    def sign_in_with_id_token(self, *, provider: str, token: str, nonce: str | None = None) -> Session:
        """Sign in with an ID token from a provider's own SDK (Apple, Google, ...). Each token works once."""
        body = {"provider": provider, "id_token": token}
        if nonce is not None:
            body["nonce"] = nonce
        return self._grant("id_token", body)

    def sign_in_with_oauth(
        self, *, provider: str, redirect_to: str | None = None, scopes: str | None = None
    ) -> Dict[str, str]:
        """
        Start an OAuth sign-in (PKCE). Send the user's browser to the returned "url";
        the provider redirects back to `redirect_to` with ?code=..., which you pass
        to exchange_code_for_session(). The verifier is kept in the session storage.
        """
        verifier = _b64url(secrets.token_bytes(32))
        challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
        self._storage.set_item(f"{self._key}.code_verifier", verifier)
        q = {"provider": provider, "code_challenge": challenge, "code_challenge_method": "s256"}
        if redirect_to:
            q["redirect_to"] = redirect_to
        if scopes:
            q["scopes"] = scopes
        return {
            "provider": provider,
            "url": f"{self._http.base_url}/auth/v1/authorize?{urlencode(q)}",
            "code_verifier": verifier,
        }

    def exchange_code_for_session(self, auth_code: str, code_verifier: str | None = None) -> Session:
        verifier = code_verifier or self._storage.get_item(f"{self._key}.code_verifier")
        if not verifier:
            raise StopalavaError("No PKCE code verifier: call sign_in_with_oauth first", 400, "pkce_missing")
        session = self._grant("pkce", {"auth_code": auth_code, "code_verifier": verifier})
        self._storage.remove_item(f"{self._key}.code_verifier")
        return session

    def reset_password_for_email(self, email: str, redirect_to: str | None = None) -> None:
        body = {"email": email, **({"redirect_to": redirect_to} if redirect_to else {})}
        self._http.send("POST", "/auth/v1/recover", json=body, anonymous=True)

    def resend(
        self,
        *,
        type: Literal["signup", "email_change", "sms", "phone_change"],
        email: str | None = None,
        phone: str | None = None,
    ) -> None:
        body = {"type": type, **({"email": email} if email else {}), **({"phone": phone} if phone else {})}
        self._http.send("POST", "/auth/v1/resend", json=body, anonymous=True)

    # ------------------------------------------------------------------ the signed-in user

    def get_user(self) -> User:
        return self._http.json("GET", "/auth/v1/user")

    def update_user(
        self,
        *,
        email: str | None = None,
        phone: str | None = None,
        password: str | None = None,
        data: Dict[str, Any] | None = None,
    ) -> User:
        """Change email (confirmed at the new address), phone (confirmed by SMS), password or metadata."""
        body = {"email": email, "phone": phone, "password": password, "data": data}
        user = self._http.json("PUT", "/auth/v1/user", json={k: v for k, v in body.items() if v is not None})
        with self._lock:
            if self._session:
                self._session.user = user
                self._set_session(self._session, "USER_UPDATED")
        return user

    def list_sessions(self) -> List[Dict[str, Any]]:
        return self._http.json("GET", "/auth/v1/sessions")

    def revoke_session(self, session_id: str) -> None:
        self._http.send("DELETE", f"/auth/v1/sessions/{session_id}")

    def unlink_identity(self, identity_id: str) -> None:
        self._http.send("DELETE", f"/auth/v1/user/identities/{identity_id}")

    def sign_out(self, scope: Literal["local", "global", "others"] = "local") -> None:
        """Sign out this session ("local"), every session ("global") or every other one ("others")."""
        token = self._session.access_token if self._session else None
        try:
            if token:
                self._http.send("POST", "/auth/v1/logout", params={"scope": scope}, token=token)
        except StopalavaError as e:
            if e.status not in (401, 403):
                raise
        finally:
            if scope != "others":
                self._set_session(None, "SIGNED_OUT")


class MfaApi:
    """Multi-factor authentication with authenticator apps (TOTP)."""

    def __init__(self, http: Http, auth: AuthClient) -> None:
        self._http = http
        self._auth = auth

    def enroll(self, *, friendly_name: str | None = None, issuer: str | None = None) -> Dict[str, Any]:
        """Returns {"id", "totp": {"secret", "uri"}}: show the uri as a QR code, then verify a code."""
        body = {"factor_type": "totp", "friendly_name": friendly_name, "issuer": issuer}
        return self._http.json("POST", "/auth/v1/factors", json={k: v for k, v in body.items() if v is not None})

    def challenge(self, factor_id: str) -> Dict[str, Any]:
        return self._http.json("POST", f"/auth/v1/factors/{factor_id}/challenge", json={})

    def verify(self, *, factor_id: str, challenge_id: str, code: str) -> Session:
        res = self._http.json(
            "POST", f"/auth/v1/factors/{factor_id}/verify", json={"challenge_id": challenge_id, "code": code}
        )
        return self._auth._set_session(Session.from_json(res), "MFA_CHALLENGE_VERIFIED")

    def challenge_and_verify(self, *, factor_id: str, code: str) -> Session:
        challenge = self.challenge(factor_id)
        return self.verify(factor_id=factor_id, challenge_id=challenge["id"], code=code)

    def unenroll(self, factor_id: str) -> None:
        self._http.send("DELETE", f"/auth/v1/factors/{factor_id}")

    def list_factors(self) -> List[Dict[str, Any]]:
        return self._http.json("GET", "/auth/v1/factors")

    def get_authenticator_assurance_level(self) -> Dict[str, Any]:
        return self._http.json("GET", "/auth/v1/factors/aal")


class AdminApi:
    """User administration. Needs a client created with the service_role key (server-side only)."""

    def __init__(self, http: Http) -> None:
        self._http = http

    def list_users(self, *, page: int = 1, per_page: int = 50) -> List[User]:
        return self._http.json("GET", "/auth/v1/admin/users", params={"page": str(page), "per_page": str(per_page)})[
            "users"
        ]

    def get_user_by_id(self, user_id: str) -> User:
        return self._http.json("GET", f"/auth/v1/admin/users/{user_id}")

    def create_user(self, **attributes: Any) -> User:
        """email or phone, and optionally password, email_confirm, phone_confirm, user_metadata, app_metadata."""
        return self._http.json("POST", "/auth/v1/admin/users", json=attributes)

    def update_user_by_id(self, user_id: str, **attributes: Any) -> User:
        """user_metadata, app_metadata, email_confirm, phone, phone_confirm, or ban_duration (seconds or "none")."""
        return self._http.json("PUT", f"/auth/v1/admin/users/{user_id}", json=attributes)

    def delete_user(self, user_id: str) -> None:
        self._http.send("DELETE", f"/auth/v1/admin/users/{user_id}")

    def invite_user_by_email(
        self, email: str, *, data: Dict[str, Any] | None = None, redirect_to: str | None = None
    ) -> User:
        body = {"email": email, "data": data, "redirect_to": redirect_to}
        return self._http.json("POST", "/auth/v1/invite", json={k: v for k, v in body.items() if v is not None})

    def generate_link(
        self, *, type: str, email: str, new_email: str | None = None, redirect_to: str | None = None
    ) -> Dict[str, Any]:
        body = {"type": type, "email": email, "new_email": new_email, "redirect_to": redirect_to}
        return self._http.json(
            "POST", "/auth/v1/admin/generate_link", json={k: v for k, v in body.items() if v is not None}
        )
