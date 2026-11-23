from __future__ import annotations

from typing import Any, Callable, Mapping, Sequence, Tuple, Union

import httpx

from .errors import StopalavaError

Params = Union[Mapping[str, str], Sequence[Tuple[str, str]], None]
_MISSING: Any = object()


def error_from(res: httpx.Response) -> StopalavaError:
    code, message = "http_error", res.reason_phrase or f"HTTP {res.status_code}"
    request_id = res.headers.get("x-request-id")
    try:
        body = res.json()
        if isinstance(body, dict):
            code = body.get("error") or code
            message = body.get("message") or message
            request_id = body.get("request_id") or request_id
    except ValueError:
        pass
    return StopalavaError(message, res.status_code, code, request_id)


class Http:
    """Shared HTTP plumbing: API key, user token, errors."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        headers: Mapping[str, str] | None = None,
        timeout: float = 30.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.extra_headers = dict(headers or {})
        self.client = httpx.Client(timeout=timeout, transport=transport, follow_redirects=False)
        #: Supplies the signed-in user's access token (set by the auth client).
        self.token_source: Callable[[], str | None] | None = None

    def send(
        self,
        method: str,
        path: str,
        *,
        json: Any = _MISSING,
        content: bytes | str | None = None,
        params: Params = None,
        headers: Mapping[str, str] | None = None,
        anonymous: bool = False,
        token: str | None = None,
        stream: bool = False,
    ) -> httpx.Response:
        """Send a request. Raises StopalavaError for network failures and error responses."""
        h = {"apikey": self.api_key, **self.extra_headers, **(headers or {})}
        bearer = token or (None if anonymous or self.token_source is None else self.token_source())
        if bearer:
            h["authorization"] = f"Bearer {bearer}"
        kwargs: dict[str, Any] = {"headers": h, "params": params}
        if json is not _MISSING:
            kwargs["json"] = json
        elif content is not None:
            kwargs["content"] = content
        try:
            req = self.client.build_request(method, f"{self.base_url}{path}", **kwargs)
            res = self.client.send(req, stream=stream)
        except httpx.HTTPError as e:
            raise StopalavaError(str(e) or "Network error", 0, "network_error") from e
        if res.status_code >= 400:
            if stream:
                res.read()
            raise error_from(res)
        return res

    def json(self, method: str, path: str, **kwargs: Any) -> Any:
        res = self.send(method, path, **kwargs)
        return res.json() if res.content else None

    def close(self) -> None:
        self.client.close()
