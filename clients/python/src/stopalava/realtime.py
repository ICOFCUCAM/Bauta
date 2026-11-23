from __future__ import annotations

import contextlib
import itertools
import json
import logging
import threading
from typing import Any, Callable, Dict, List, Literal, Optional, Tuple
from urllib.parse import urlencode

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import ClientConnection, connect

from ._http import Http
from .auth import AuthClient

log = logging.getLogger("stopalava.realtime")

ChangeEvent = Dict[str, Any]
ChannelStatus = Literal["SUBSCRIBED", "CHANNEL_ERROR", "CLOSED"]


class RealtimeClient:
    """
    One WebSocket for database change feeds and Broadcast/Presence channels.

    It connects on first use, runs in a background thread, reconnects with
    exponential backoff (using a fresh access token), and re-subscribes
    everything. Callbacks run on that background thread.
    """

    def __init__(self, http: Http, auth: AuthClient) -> None:
        self._http = http
        self._auth = auth
        self._ws: Optional[ClientConnection] = None
        self._lock = threading.RLock()
        self._ids = itertools.count(1)
        self._subs: Dict[str, Dict[str, Any]] = {}
        self._channels: Dict[str, RealtimeChannel] = {}
        self._pending: Dict[str, Dict[str, Any]] = {}
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._open = threading.Event()
        self.status: Literal["connecting", "open", "closed"] = "closed"

    # ------------------------------------------------------------------ public API

    def subscribe(
        self,
        table: str,
        callback: Callable[[ChangeEvent], None],
        *,
        event: Literal["INSERT", "UPDATE", "DELETE", "*"] = "*",
        filter: Optional[Dict[str, str]] = None,
        timeout: float = 10.0,
    ) -> Callable[[], None]:
        """
        Call `callback` for row changes the user may see (RLS applies). `filter`
        uses REST syntax, e.g. {"room": "eq.general"}. Returns an unsubscribe function.
        """
        sub_id = self._next_id()
        sub: Dict[str, Any] = {"id": sub_id, "table": table, "events": [event], "filter": filter, "callback": callback}
        with self._lock:
            self._subs[sub_id] = sub
        reply = self.request(self._subscribe_msg(sub), timeout)
        if reply.get("type") == "error":
            with self._lock:
                self._subs.pop(sub_id, None)
            raise RuntimeError(f"Realtime subscribe failed: {reply.get('message')}")

        def unsubscribe() -> None:
            with self._lock:
                self._subs.pop(sub_id, None)
            self.send({"type": "unsubscribe", "id": sub_id})
            self._maybe_disconnect()

        return unsubscribe

    def channel(
        self,
        topic: str,
        *,
        private: bool = False,
        broadcast_self: bool = False,
        broadcast_ack: bool = False,
        presence_key: Optional[str] = None,
    ) -> RealtimeChannel:
        """A Broadcast/Presence channel. Call .subscribe() to join it."""
        with self._lock:
            if topic not in self._channels:
                config = {
                    "private": private,
                    "broadcast": {"self": broadcast_self, "ack": broadcast_ack},
                    "presence": {"key": presence_key} if presence_key else {},
                }
                self._channels[topic] = RealtimeChannel(self, topic, config)
            return self._channels[topic]

    def disconnect(self) -> None:
        self._stop.set()
        ws = self._ws
        if ws is not None:
            with contextlib.suppress(Exception):  # closing is best effort
                ws.close()
        if self._thread and self._thread is not threading.current_thread():
            self._thread.join(timeout=5)
        self._thread = None
        self.status = "closed"

    # ------------------------------------------------------------------ internals

    def _next_id(self) -> str:
        return f"p{next(self._ids)}"

    @staticmethod
    def _subscribe_msg(sub: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "type": "subscribe",
            "id": sub["id"],
            "table": sub["table"],
            "events": sub["events"],
            "filter": sub["filter"],
        }

    def send(self, msg: Dict[str, Any]) -> None:
        ws = self._ws
        if ws is not None and self._open.is_set():
            with contextlib.suppress(ConnectionClosed):
                ws.send(json.dumps(msg))

    def request(self, msg: Dict[str, Any], timeout: float = 10.0) -> Dict[str, Any]:
        """Send a message and wait for the reply carrying the same id."""
        self._ensure_connected(timeout)
        msg_id = msg.setdefault("id", self._next_id())
        slot: Dict[str, Any] = {"event": threading.Event(), "reply": None}
        with self._lock:
            self._pending[msg_id] = slot
        self.send(msg)
        if not slot["event"].wait(timeout):
            with self._lock:
                self._pending.pop(msg_id, None)
            return {"type": "error", "id": msg_id, "message": "timeout"}
        reply: Dict[str, Any] = slot["reply"]
        return reply

    def _ensure_connected(self, timeout: float) -> None:
        with self._lock:
            if self._thread is None or not self._thread.is_alive():
                self._stop.clear()
                self._thread = threading.Thread(target=self._run, name="stopalava-realtime", daemon=True)
                self._thread.start()
        if not self._open.wait(timeout):
            raise TimeoutError("Could not connect to Stopalava Realtime")

    def _maybe_disconnect(self) -> None:
        with self._lock:
            idle = not self._subs and not self._channels
        if idle:
            self.disconnect()

    def _url(self) -> str:
        params = {"apikey": self._http.api_key}
        token = self._auth.access_token()
        if token:
            params["access_token"] = token
        return f"{self._http.base_url.replace('http', 'ws', 1)}/realtime/v1/websocket?{urlencode(params)}"

    def _run(self) -> None:
        attempt = 0
        while not self._stop.is_set():
            self.status = "connecting"
            try:
                with connect(self._url(), open_timeout=10, max_size=2**20) as ws:
                    self._ws = ws
                    attempt = 0
                    self.status = "open"
                    self._open.set()
                    # Re-subscribe after a reconnect (on another thread: it waits for replies read here).
                    threading.Thread(target=self._restore, daemon=True).start()
                    for raw in ws:
                        self._dispatch(raw)
            except ConnectionClosed:
                pass
            except Exception as e:  # noqa: BLE001 - keep reconnecting whatever happened
                log.debug("realtime connection failed: %s", e)
            finally:
                self._open.clear()
                self._ws = None
                self.status = "closed"
                for ch in list(self._channels.values()):
                    ch._mark_disconnected()
            if self._stop.is_set():
                return
            delay = min(30.0, 0.5 * 2**attempt)
            attempt += 1
            self._stop.wait(delay)

    def _restore(self) -> None:
        with self._lock:
            subs = list(self._subs.values())
            channels = list(self._channels.values())
        for sub in subs:
            self.send(self._subscribe_msg(sub))
        for ch in channels:
            ch._rejoin()

    def _dispatch(self, raw: Any) -> None:
        try:
            msg = json.loads(raw)
        except ValueError:
            return
        msg_id = msg.get("id")
        if msg_id is not None:
            with self._lock:
                slot = self._pending.pop(msg_id, None)
            if slot is not None:
                slot["reply"] = msg
                slot["event"].set()
        try:
            if msg.get("type") == "change":
                sub = self._subs.get(msg_id)
                if sub:
                    sub["callback"]({k: v for k, v in msg.items() if k not in ("type", "id")})
            elif msg.get("topic") in self._channels:
                self._channels[msg["topic"]]._handle(msg)
        except Exception:  # noqa: BLE001 - a failing callback must not kill the connection
            log.exception("realtime callback failed")

    def _remove_channel(self, topic: str) -> None:
        with self._lock:
            self._channels.pop(topic, None)
        self._maybe_disconnect()


class RealtimeChannel:
    """Broadcast messages and shared presence state between clients."""

    def __init__(self, rt: RealtimeClient, topic: str, config: Dict[str, Any]) -> None:
        self._rt = rt
        self.topic = topic
        self._config = config
        self._broadcast: List[Tuple[str, Callable[[Dict[str, Any]], None]]] = []
        self._presence: List[Tuple[str, Callable[[Dict[str, Any]], None]]] = []
        self._state: Dict[str, List[Dict[str, Any]]] = {}
        self._tracked: Optional[Dict[str, Any]] = None
        self._status_cb: Optional[Callable[[ChannelStatus, Optional[str]], None]] = None
        self._joined = False
        self._wanted = False

    def on_broadcast(self, event: str, callback: Callable[[Dict[str, Any]], None]) -> RealtimeChannel:
        """`event` "*" receives every event. The callback gets {"event", "payload"}."""
        self._broadcast.append((event, callback))
        return self

    def on_presence(
        self, event: Literal["sync", "join", "leave"], callback: Callable[[Dict[str, Any]], None]
    ) -> RealtimeChannel:
        self._presence.append((event, callback))
        return self

    def subscribe(
        self, callback: Optional[Callable[[ChannelStatus, Optional[str]], None]] = None, timeout: float = 10.0
    ) -> ChannelStatus:
        """Join the channel. Returns "SUBSCRIBED" or "CHANNEL_ERROR" (e.g. denied by RLS on a private channel)."""
        self._status_cb = callback
        self._wanted = True
        return self._rejoin(timeout)

    def _rejoin(self, timeout: float = 10.0) -> ChannelStatus:
        if not self._wanted:
            return "CLOSED"
        reply = self._rt.request({"type": "join", "topic": self.topic, "config": self._config}, timeout)
        if reply.get("type") != "joined":
            self._emit_status("CHANNEL_ERROR", reply.get("message", "join failed"))
            return "CHANNEL_ERROR"
        self._joined = True
        if self._tracked is not None:
            self.track(self._tracked)
        self._emit_status("SUBSCRIBED", None)
        return "SUBSCRIBED"

    def _emit_status(self, status: ChannelStatus, err: Optional[str]) -> None:
        if self._status_cb:
            self._status_cb(status, err)

    def _mark_disconnected(self) -> None:
        if self._joined:
            self._emit_status("CLOSED", None)
        self._joined = False
        self._state = {}

    def send(self, event: str, payload: Any = None) -> Literal["ok", "error"]:
        """Broadcast to everyone on the channel (acknowledged when the channel was created with broadcast_ack)."""
        if not self._joined:
            return "error"
        msg = {
            "type": "broadcast",
            "topic": self.topic,
            "event": event,
            "payload": payload if payload is not None else {},
        }
        if self._config["broadcast"].get("ack"):
            return "ok" if self._rt.request(msg).get("type") == "ack" else "error"
        self._rt.send(msg)
        return "ok"

    def track(self, state: Dict[str, Any]) -> Literal["ok", "error"]:
        """Share this client's presence state with the channel."""
        self._tracked = state
        if not self._joined:
            return "ok"
        reply = self._rt.request({"type": "presence", "topic": self.topic, "event": "track", "payload": state})
        return "ok" if reply.get("type") == "ack" else "error"

    def untrack(self) -> Literal["ok", "error"]:
        self._tracked = None
        if not self._joined:
            return "ok"
        reply = self._rt.request({"type": "presence", "topic": self.topic, "event": "untrack"})
        return "ok" if reply.get("type") == "ack" else "error"

    def presence_state(self) -> Dict[str, List[Dict[str, Any]]]:
        return {k: list(v) for k, v in self._state.items()}

    def unsubscribe(self) -> None:
        self._wanted = False
        if self._joined:
            self._rt.request({"type": "leave", "topic": self.topic})
        self._joined = False
        self._emit_status("CLOSED", None)
        self._rt._remove_channel(self.topic)

    def _handle(self, msg: Dict[str, Any]) -> None:
        kind = msg.get("type")
        if kind == "broadcast":
            for event, cb in self._broadcast:
                if event in ("*", msg.get("event")):
                    cb({"event": msg.get("event"), "payload": msg.get("payload")})
        elif kind == "presence_state":
            self._state = msg.get("state") or {}
            self._emit_presence("sync", {})
        elif kind == "presence_diff":
            for key, metas in (msg.get("leaves") or {}).items():
                refs = {m.get("presence_ref") for m in metas}
                kept = [m for m in self._state.get(key, []) if m.get("presence_ref") not in refs]
                if kept:
                    self._state[key] = kept
                else:
                    self._state.pop(key, None)
                self._emit_presence("leave", {"key": key, "left_presences": metas})
            for key, metas in (msg.get("joins") or {}).items():
                refs = {m.get("presence_ref") for m in metas}
                self._state[key] = [m for m in self._state.get(key, []) if m.get("presence_ref") not in refs] + metas
                self._emit_presence("join", {"key": key, "new_presences": metas})
            self._emit_presence("sync", {})

    def _emit_presence(self, event: str, payload: Dict[str, Any]) -> None:
        for e, cb in self._presence:
            if e == event:
                cb(payload)
