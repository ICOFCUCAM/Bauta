"""Starts a real Stopalava server (clients/test-server.ts) for the whole test session."""

from __future__ import annotations

import json
import os
import secrets
import subprocess
from pathlib import Path
from typing import Any, Dict, Iterator

import httpx
import pytest

from stopalava import Client, create_client

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture(scope="session")
def server() -> Iterator[Dict[str, Any]]:
    proc = subprocess.Popen(
        ["npx", "tsx", "clients/test-server.ts", "stopalava_test_python"],
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        env={**os.environ},
    )
    assert proc.stdout is not None
    line = proc.stdout.readline()
    if not line:
        proc.kill()
        raise RuntimeError("the Stopalava test server did not start")
    info = json.loads(line)
    yield info
    assert proc.stdin is not None
    proc.stdin.close()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()


@pytest.fixture
def client(server: Dict[str, Any]) -> Iterator[Client]:
    c = create_client(server["url"], server["anon_key"])
    yield c
    c.close()


@pytest.fixture
def admin(server: Dict[str, Any]) -> Iterator[Client]:
    c = create_client(server["url"], server["service_key"])
    yield c
    c.close()


@pytest.fixture
def user(client: Client) -> Client:
    """A client signed in as a fresh user."""
    client.auth.sign_up(email=f"py-{secrets.token_hex(4)}@example.com", password="correct horse battery staple")
    return client


def outbox(server: Dict[str, Any], kind: str) -> Any:
    return httpx.get(f"{server['outbox']}/{kind}").json()
