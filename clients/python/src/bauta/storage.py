from __future__ import annotations

import mimetypes
from typing import IO, Any, Dict, List, Literal, Optional, TypedDict, Union
from urllib.parse import quote, urlencode

from ._http import Http

Body = Union[bytes, str, IO[bytes]]


class TransformOptions(TypedDict, total=False):
    """On-the-fly image transformation (JPEG, PNG, GIF, WebP, AVIF sources)."""

    width: int  # 1-2500
    height: int  # 1-2500
    resize: Literal["cover", "contain", "fill"]
    quality: int  # 20-100
    format: Literal["origin", "webp", "avif", "jpeg", "png"]


def _path(p: str) -> str:
    return "/".join(quote(part, safe="") for part in p.split("/"))


def _transform_params(t: TransformOptions) -> Dict[str, str]:
    return {k: str(v) for k, v in t.items() if v is not None}


def _read(body: Body) -> bytes:
    if isinstance(body, bytes):
        return body
    if isinstance(body, str):
        return body.encode()
    return body.read()


class StorageClient:
    """Buckets and files. Access is checked by RLS policies on storage.objects."""

    def __init__(self, http: Http) -> None:
        self._http = http

    def from_(self, bucket: str) -> BucketClient:
        return BucketClient(self._http, bucket)

    def list_buckets(self) -> List[Dict[str, Any]]:
        return self._http.json("GET", "/storage/v1/bucket")

    def create_bucket(
        self,
        id: str,
        *,
        public: bool = False,
        file_size_limit: Optional[int] = None,
        allowed_mime_types: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        return self._http.json(
            "POST",
            "/storage/v1/bucket",
            json={
                "id": id,
                "public": public,
                "file_size_limit": file_size_limit,
                "allowed_mime_types": allowed_mime_types,
            },
        )

    def update_bucket(
        self,
        id: str,
        *,
        public: bool = False,
        file_size_limit: Optional[int] = None,
        allowed_mime_types: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        return self._http.json(
            "PUT",
            f"/storage/v1/bucket/{quote(id, safe='')}",
            json={"public": public, "file_size_limit": file_size_limit, "allowed_mime_types": allowed_mime_types},
        )

    def delete_bucket(self, id: str) -> None:
        """Delete an empty bucket."""
        self._http.send("DELETE", f"/storage/v1/bucket/{quote(id, safe='')}")


class BucketClient:
    def __init__(self, http: Http, bucket: str) -> None:
        self._http = http
        self.bucket = bucket

    def _url(self, path: str, kind: str = "") -> str:
        return f"/storage/v1/object/{kind}{quote(self.bucket, safe='')}/{_path(path)}"

    def _render(self, path: str, access: str) -> str:
        return f"/storage/v1/render/image/{access}/{quote(self.bucket, safe='')}/{_path(path)}"

    @staticmethod
    def _headers(path: str, content_type: Optional[str], upsert: bool, cache_control: Optional[str]) -> Dict[str, str]:
        h = {"content-type": content_type or mimetypes.guess_type(path)[0] or "application/octet-stream"}
        if upsert:
            h["x-upsert"] = "true"
        if cache_control:
            h["cache-control"] = cache_control
        return h

    def upload(
        self,
        path: str,
        body: Body,
        *,
        content_type: Optional[str] = None,
        upsert: bool = False,
        cache_control: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Upload bytes, text or a binary file object. The content type is guessed from the name if not given."""
        return self._http.json(
            "POST",
            self._url(path),
            content=_read(body),
            headers=self._headers(path, content_type, upsert, cache_control),
        )

    def download(self, path: str, *, transform: Optional[TransformOptions] = None) -> bytes:
        """The file's bytes. With `transform`, a resized/converted image."""
        if transform:
            return self._http.send(
                "GET", self._render(path, "authenticated"), params=_transform_params(transform)
            ).content
        return self._http.send("GET", self._url(path)).content

    def info(self, path: str) -> Dict[str, Any]:
        return self._http.json("GET", self._url(path, "info/"))

    def remove(self, paths: Union[str, List[str]]) -> None:
        for p in [paths] if isinstance(paths, str) else paths:
            self._http.send("DELETE", self._url(p))

    def list(
        self, prefix: str = "", *, limit: Optional[int] = None, offset: Optional[int] = None
    ) -> List[Dict[str, Any]]:
        body: Dict[str, Any] = {"prefix": prefix}
        if limit is not None:
            body["limit"] = limit
        if offset is not None:
            body["offset"] = offset
        return self._http.json("POST", f"/storage/v1/object/list/{quote(self.bucket, safe='')}", json=body)

    def move(self, from_path: str, to_path: str, *, destination_bucket: Optional[str] = None) -> Dict[str, Any]:
        return self._http.json(
            "POST",
            "/storage/v1/object/move",
            json={
                "bucketId": self.bucket,
                "sourceKey": from_path,
                "destinationKey": to_path,
                "destinationBucket": destination_bucket,
            },
        )

    def copy(self, from_path: str, to_path: str, *, destination_bucket: Optional[str] = None) -> Dict[str, Any]:
        return self._http.json(
            "POST",
            "/storage/v1/object/copy",
            json={
                "bucketId": self.bucket,
                "sourceKey": from_path,
                "destinationKey": to_path,
                "destinationBucket": destination_bucket,
            },
        )

    def create_signed_url(self, path: str, expires_in: int, *, transform: Optional[TransformOptions] = None) -> str:
        """A time-limited link. With `transform`, the image size is locked by the signature."""
        body: Dict[str, Any] = {"expiresIn": expires_in}
        if transform:
            body["transform"] = dict(transform)
        r = self._http.json("POST", self._url(path, "sign/"), json=body)
        return f"{self._http.base_url}{r['signedURL']}"

    def create_signed_upload_url(self, path: str, *, upsert: bool = False) -> Dict[str, str]:
        """A URL (valid 2 hours) that lets whoever holds it upload this one object."""
        r = self._http.json("POST", self._url(path, "upload/sign/"), headers={"x-upsert": "true"} if upsert else {})
        return {"signed_url": f"{self._http.base_url}{r['url']}", "token": r["token"], "path": r["path"]}

    def upload_to_signed_url(
        self,
        path: str,
        token: str,
        body: Body,
        *,
        content_type: Optional[str] = None,
        cache_control: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._http.json(
            "PUT",
            self._url(path, "upload/sign/"),
            content=_read(body),
            params={"token": token},
            headers=self._headers(path, content_type, False, cache_control),
            anonymous=True,
        )

    def get_public_url(
        self, path: str, *, download: Union[bool, str] = False, transform: Optional[TransformOptions] = None
    ) -> str:
        """URL of a file in a public bucket (no request is made)."""
        if transform:
            return f"{self._http.base_url}{self._render(path, 'public')}?{urlencode(_transform_params(transform))}"
        q = f"?{urlencode({'download': '' if download is True else download})}" if download else ""
        return f"{self._http.base_url}{self._url(path, 'public/')}{q}"
