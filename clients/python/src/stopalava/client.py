from __future__ import annotations

from typing import Any, Dict, Mapping, Optional

import httpx

from ._http import Http
from .auth import AuthClient, SessionStorage
from .functions import FunctionsClient
from .query import Table
from .realtime import RealtimeChannel, RealtimeClient
from .storage import StorageClient


class Client:
    """
    The Stopalava client::

        db = create_client("https://api.example.com", ANON_KEY)
        db.auth.sign_in_with_password(email="ada@example.com", password="...")
        todos = db.table("todos").select("*").eq("done", False).execute().data

    Thread-safe. Use it as a context manager, or call close(), to release connections.
    """

    def __init__(
        self,
        url: str,
        key: str,
        *,
        session_storage: Optional[SessionStorage] = None,
        storage_key: str = "stopalava.session",
        auto_refresh_token: bool = True,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 30.0,
        transport: Optional[httpx.BaseTransport] = None,
    ) -> None:
        if not url:
            raise ValueError("Stopalava URL is required")
        if not key:
            raise ValueError("Stopalava API key is required")
        self._http = Http(url, key, headers=headers, timeout=timeout, transport=transport)
        self.auth = AuthClient(
            self._http, storage=session_storage, storage_key=storage_key, auto_refresh_token=auto_refresh_token
        )
        self._http.token_source = self.auth.access_token
        self.storage = StorageClient(self._http)
        self.functions = FunctionsClient(self._http)
        self.realtime = RealtimeClient(self._http, self.auth)

    def table(self, name: str) -> Table:
        """A table or view to query: .select(), .insert(), .upsert(), .update() or .delete()."""
        return Table(self._http, name)

    from_ = table

    def rpc(self, fn: str, params: Optional[Dict[str, Any]] = None) -> Any:
        """Call a SQL function with named arguments and return its result."""
        return self._http.json("POST", f"/rest/v1/rpc/{fn}", json=params or {})

    def channel(self, topic: str, **options: Any) -> RealtimeChannel:
        """Shorthand for realtime.channel()."""
        return self.realtime.channel(topic, **options)

    def close(self) -> None:
        self.realtime.disconnect()
        self._http.close()

    def __enter__(self) -> Client:
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


def create_client(url: str, key: str, **options: Any) -> Client:
    return Client(url, key, **options)
