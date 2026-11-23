"""Stopalava client for Python: database, auth, storage, realtime and Edge Functions."""

from .auth import AdminApi, AuthClient, MemoryStorage, MfaApi, Session, SessionStorage
from .client import Client, create_client
from .errors import StopalavaError
from .functions import FunctionsClient
from .query import APIResponse, QueryBuilder, Table
from .realtime import RealtimeChannel, RealtimeClient
from .storage import BucketClient, StorageClient, TransformOptions

__version__ = "0.10.0"

__all__ = [
    "APIResponse",
    "AdminApi",
    "AuthClient",
    "BucketClient",
    "Client",
    "FunctionsClient",
    "MemoryStorage",
    "MfaApi",
    "QueryBuilder",
    "RealtimeChannel",
    "RealtimeClient",
    "Session",
    "SessionStorage",
    "StopalavaError",
    "StorageClient",
    "Table",
    "TransformOptions",
    "create_client",
]
