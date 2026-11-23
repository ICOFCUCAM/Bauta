from __future__ import annotations

import json
from typing import Any, Dict, Iterator, Literal, Optional
from urllib.parse import quote

from ._http import Http

Method = Literal["POST", "GET", "PUT", "PATCH", "DELETE"]


class FunctionsClient:
    """Calls Edge Functions at /functions/v1/<name>, with the signed-in user's token."""

    def __init__(self, http: Http) -> None:
        self._http = http

    def _prepare(self, body: Any, method: str, headers: Optional[Dict[str, str]]) -> Dict[str, Any]:
        h = dict(headers or {})
        content: Optional[bytes] = None
        if body is not None and method != "GET":
            if isinstance(body, bytes):
                content = body
                h.setdefault("content-type", "application/octet-stream")
            elif isinstance(body, str):
                content = body.encode()
                h.setdefault("content-type", "text/plain")
            else:
                content = json.dumps(body).encode()
                h.setdefault("content-type", "application/json")
        return {"content": content, "headers": h}

    def invoke(
        self,
        name: str,
        *,
        body: Any = None,
        method: Method = "POST",
        headers: Optional[Dict[str, str]] = None,
        path: str = "",
    ) -> Any:
        """Parsed JSON for JSON responses, str for text, otherwise bytes."""
        res = self._http.send(
            method, f"/functions/v1/{quote(name, safe='')}{path}", **self._prepare(body, method, headers)
        )
        kind = res.headers.get("content-type", "")
        if "application/json" in kind:
            return res.json()
        if kind.startswith("text/"):
            return res.text
        return res.content

    def stream(
        self,
        name: str,
        *,
        body: Any = None,
        method: Method = "POST",
        headers: Optional[Dict[str, str]] = None,
        path: str = "",
    ) -> Iterator[bytes]:
        """Yield the response body chunk by chunk as the function streams it (e.g. Server-Sent Events)."""
        res = self._http.send(
            method, f"/functions/v1/{quote(name, safe='')}{path}", stream=True, **self._prepare(body, method, headers)
        )
        try:
            yield from res.iter_bytes()
        finally:
            res.close()
