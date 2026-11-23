from __future__ import annotations


class StopalavaError(Exception):
    """An error returned by the Stopalava API (or a network failure, with status 0)."""

    def __init__(
        self,
        message: str,
        status: int = 0,
        code: str = "http_error",
        request_id: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        #: HTTP status, or 0 for network failures.
        self.status = status
        #: Machine-readable code, e.g. ``invalid_credentials``.
        self.code = code
        #: Server request id: include it when reporting problems.
        self.request_id = request_id

    def __repr__(self) -> str:
        return f"StopalavaError({self.message!r}, status={self.status}, code={self.code!r})"
