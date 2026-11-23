from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Dict, Generic, List, Literal, Optional, Tuple, TypeVar, Union

from ._http import Http
from .errors import StopalavaError

T = TypeVar("T")
FilterOp = Literal["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in", "cs", "cd", "fts", "wfts"]

_NEEDS_QUOTES = re.compile(r'[,()"\\\s]')


def _list_value(v: Any) -> str:
    s = _scalar(v)
    if _NEEDS_QUOTES.search(s):
        return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return s


def _scalar(v: Any) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    return str(v)


def _op_value(op: str, value: Any) -> str:
    if op == "in":
        return f"in.({','.join(_list_value(v) for v in value)})"
    if op in ("cs", "cd") and isinstance(value, (list, tuple)):
        return f"{op}.{{{','.join(_list_value(v) for v in value)}}}"
    if op in ("cs", "cd") and isinstance(value, dict):
        return f"{op}.{json.dumps(value, separators=(',', ':'))}"
    return f"{op}.{_scalar(value)}"


@dataclass
class APIResponse(Generic[T]):
    data: T
    #: Total rows matching the filters, when select(count="exact") was used.
    count: Optional[int]
    status: int


class QueryBuilder:
    """
    Chainable query on a table or view, run with .execute()::

        client.table("todos").select("id,title").eq("done", False).order("id").execute().data
    """

    def __init__(self, http: Http, table: str) -> None:
        self._http = http
        self._table = table
        self._params: List[Tuple[str, str]] = []
        self._mode: Literal["select", "insert", "upsert", "update", "delete"] = "select"
        self._body: Any = None
        self._prefer: List[str] = []
        self._returning = False
        self._single: Optional[Literal["single", "maybe"]] = None

    def _set(self, key: str, value: str) -> None:
        self._params = [(k, v) for k, v in self._params if k != key] + [(key, value)]

    # ------------------------------------------------------------------ operations

    def select(self, columns: str = "*", *, count: Optional[Literal["exact"]] = None) -> QueryBuilder:
        """Rows to return. After insert/update/upsert/delete, returns the affected rows."""
        if self._mode == "select":
            self._set("select", columns)
        else:
            self._returning = True
            if columns != "*":
                self._set("select", columns)
        if count:
            self._prefer.append(f"count={count}")
        return self

    def insert(self, values: Union[Dict[str, Any], List[Dict[str, Any]]]) -> QueryBuilder:
        self._mode, self._body = "insert", values
        return self

    def upsert(
        self,
        values: Union[Dict[str, Any], List[Dict[str, Any]]],
        *,
        on_conflict: Optional[str] = None,
        ignore_duplicates: bool = False,
    ) -> QueryBuilder:
        self._mode, self._body = "upsert", values
        if on_conflict:
            self._set("on_conflict", on_conflict)
        self._prefer.append(f"resolution={'ignore' if ignore_duplicates else 'merge'}-duplicates")
        return self

    def update(self, values: Dict[str, Any]) -> QueryBuilder:
        self._mode, self._body = "update", values
        return self

    def delete(self) -> QueryBuilder:
        self._mode = "delete"
        return self

    # ------------------------------------------------------------------ filters

    def filter(self, column: str, op: FilterOp, value: Any) -> QueryBuilder:
        self._params.append((column, _op_value(op, value)))
        return self

    def eq(self, column: str, value: Any) -> QueryBuilder:
        return self.filter(column, "eq", value)

    def neq(self, column: str, value: Any) -> QueryBuilder:
        return self.filter(column, "neq", value)

    def gt(self, column: str, value: Any) -> QueryBuilder:
        return self.filter(column, "gt", value)

    def gte(self, column: str, value: Any) -> QueryBuilder:
        return self.filter(column, "gte", value)

    def lt(self, column: str, value: Any) -> QueryBuilder:
        return self.filter(column, "lt", value)

    def lte(self, column: str, value: Any) -> QueryBuilder:
        return self.filter(column, "lte", value)

    def like(self, column: str, pattern: str) -> QueryBuilder:
        """SQL LIKE; % (or *) is the wildcard."""
        return self.filter(column, "like", pattern.replace("%", "*"))

    def ilike(self, column: str, pattern: str) -> QueryBuilder:
        return self.filter(column, "ilike", pattern.replace("%", "*"))

    def is_(self, column: str, value: Optional[bool]) -> QueryBuilder:
        return self.filter(column, "is", value)

    def in_(self, column: str, values: List[Any]) -> QueryBuilder:
        return self.filter(column, "in", values)

    def contains(self, column: str, value: Union[List[Any], Dict[str, Any]]) -> QueryBuilder:
        return self.filter(column, "cs", value)

    def contained_by(self, column: str, value: Union[List[Any], Dict[str, Any]]) -> QueryBuilder:
        return self.filter(column, "cd", value)

    def text_search(self, column: str, query: str, *, type: Literal["plain", "websearch"] = "plain") -> QueryBuilder:
        return self.filter(column, "wfts" if type == "websearch" else "fts", query)

    def not_(self, column: str, op: FilterOp, value: Any) -> QueryBuilder:
        self._params.append((column, f"not.{_op_value(op, value)}"))
        return self

    def or_(self, expression: str) -> QueryBuilder:
        """Raw OR expression, e.g. ``.or_("status.eq.active,priority.gt.3")``."""
        self._params.append(("or", f"({expression})"))
        return self

    # ------------------------------------------------------------------ modifiers

    def order(self, column: str, *, desc: bool = False, nulls_first: Optional[bool] = None) -> QueryBuilder:
        part = f"{column}.{'desc' if desc else 'asc'}"
        if nulls_first is not None:
            part += ".nullsfirst" if nulls_first else ".nullslast"
        existing = next((v for k, v in self._params if k == "order"), None)
        self._set("order", f"{existing},{part}" if existing else part)
        return self

    def limit(self, n: int) -> QueryBuilder:
        self._set("limit", str(n))
        return self

    def range(self, start: int, end: int) -> QueryBuilder:
        """Inclusive row range: range(0, 9) is the first ten rows."""
        self._set("offset", str(start))
        self._set("limit", str(end - start + 1))
        return self

    def single(self) -> QueryBuilder:
        """Return exactly one row (a dict); error if zero or several match."""
        self._single = "single"
        return self

    def maybe_single(self) -> QueryBuilder:
        """Return one row, or None if none match."""
        self._single = "maybe"
        return self

    # ------------------------------------------------------------------ execution

    def execute(self) -> APIResponse[Any]:
        method = {"select": "GET", "insert": "POST", "upsert": "POST", "update": "PATCH", "delete": "DELETE"}[
            self._mode
        ]
        prefer = list(self._prefer)
        if self._mode != "select":
            prefer.append(f"return={'representation' if self._returning else 'minimal'}")
        headers = {"prefer": ",".join(prefer)} if prefer else {}
        kwargs: Dict[str, Any] = {"params": self._params, "headers": headers}
        if self._body is not None:
            kwargs["json"] = self._body
        res = self._http.send(method, f"/rest/v1/{self._table}", **kwargs)

        count = None
        total = res.headers.get("content-range", "").split("/")[-1]
        if total and total != "*" and total.isdigit():
            count = int(total)
        data: Any = res.json() if res.content else None
        if self._single and isinstance(data, list):
            if len(data) > 1 or (not data and self._single == "single"):
                raise StopalavaError(f"Expected one row, got {len(data)}", 406, "not_single")
            data = data[0] if data else None
        return APIResponse(data=data, count=count, status=res.status_code)


class Table:
    """
    A table or view. Each operation starts a new query, so a Table can be kept
    and reused: ``todos = db.table("todos"); todos.select().execute(); todos.insert(...).execute()``.
    """

    def __init__(self, http: Http, name: str) -> None:
        self._http = http
        self.name = name

    def _new(self) -> QueryBuilder:
        return QueryBuilder(self._http, self.name)

    def select(self, columns: str = "*", *, count: Optional[Literal["exact"]] = None) -> QueryBuilder:
        return self._new().select(columns, count=count)

    def insert(self, values: Union[Dict[str, Any], List[Dict[str, Any]]]) -> QueryBuilder:
        return self._new().insert(values)

    def upsert(
        self,
        values: Union[Dict[str, Any], List[Dict[str, Any]]],
        *,
        on_conflict: Optional[str] = None,
        ignore_duplicates: bool = False,
    ) -> QueryBuilder:
        return self._new().upsert(values, on_conflict=on_conflict, ignore_duplicates=ignore_duplicates)

    def update(self, values: Dict[str, Any]) -> QueryBuilder:
        return self._new().update(values)

    def delete(self) -> QueryBuilder:
        return self._new().delete()
