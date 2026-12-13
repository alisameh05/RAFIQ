"""Scoped, bounded retrieval of private synthetic validation objects and local-live clips."""

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
import re
from urllib.parse import quote, urlsplit
from uuid import UUID

import httpx

BUCKET_NAME = re.compile(r"^[a-z0-9][a-z0-9._-]{1,62}$")
DEFAULT_CLIP_BUCKET = "rafiq-clips"
SECRET_REJECTED_PREFIXES = ("sb_publishable_", "pk_")


class StorageUnavailable(Exception):
    pass


class StorageDenied(Exception):
    pass


def _valid_supabase_origin(origin: str) -> str:
    parsed = urlsplit(origin)
    if (
        parsed.scheme != "https" or not parsed.hostname or not parsed.hostname.endswith(".supabase.co")
        or parsed.netloc != parsed.hostname or parsed.path not in ("", "/") or parsed.query or parsed.fragment
    ):
        raise ValueError("Supabase storage requires an explicit https://*.supabase.co origin")
    return origin.rstrip("/")


@dataclass(frozen=True, repr=False)
class SupabaseClipStorage:
    """Private cloud Supabase Storage gateway for consented incident clips."""

    origin: str
    secret_key: str = field(repr=False)
    bucket: str = DEFAULT_CLIP_BUCKET
    client: httpx.Client | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "origin", _valid_supabase_origin(self.origin))
        if (
            not self.secret_key
            or len(self.secret_key) < 20
            or self.secret_key.startswith(SECRET_REJECTED_PREFIXES)
            or any(ch.isspace() for ch in self.secret_key)
        ):
            raise ValueError("Supabase storage requires a server-side secret key")
        if not BUCKET_NAME.fullmatch(self.bucket):
            raise ValueError("Invalid Supabase storage bucket name")

    @classmethod
    def from_environment(
        cls, env: Mapping[str, str], *, client: httpx.Client | None = None,
    ) -> "SupabaseClipStorage | None":
        origin = (env.get("RAFIQ_SUPABASE_URL") or env.get("RAFIQ_STORAGE_ORIGIN") or "").strip()
        secret_key = (env.get("RAFIQ_SUPABASE_SECRET_KEY") or env.get("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
        bucket = (env.get("RAFIQ_SUPABASE_STORAGE_BUCKET") or DEFAULT_CLIP_BUCKET).strip()
        if not origin and not secret_key:
            return None
        return cls(origin=origin, secret_key=secret_key, bucket=bucket, client=client)

    @staticmethod
    def object_path(owner: UUID, session_id: UUID, clip_id: UUID) -> str:
        return f"{owner}/{session_id}/{clip_id}.webm"

    def _object_url(self, owner: UUID, session_id: UUID, clip_id: UUID) -> str:
        path = self.object_path(owner, session_id, clip_id)
        return f"{self.origin}/storage/v1/object/{quote(self.bucket, safe='')}/{path}"

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.secret_key}", "apikey": self.secret_key}

    @contextmanager
    def _http_client(self) -> Iterator[httpx.Client]:
        if self.client is not None:
            yield self.client
            return
        with httpx.Client(timeout=15.0, follow_redirects=False, trust_env=False) as client:
            yield client

    def put_clip(self, owner: UUID, session_id: UUID, clip_id: UUID, data: bytes) -> None:
        try:
            with self._http_client() as client:
                response = client.post(
                    self._object_url(owner, session_id, clip_id),
                    headers={**self._headers(), "Content-Type": "video/webm", "x-upsert": "true"},
                    content=data,
                    follow_redirects=False,
                    timeout=15.0,
                )
        except httpx.HTTPError as exc:
            raise StorageUnavailable from exc
        if response.status_code in (400, 401, 403, 404):
            raise StorageDenied
        if response.status_code not in (200, 201):
            raise StorageUnavailable

    def get_clip_range(
        self, owner: UUID, session_id: UUID, clip_id: UUID, *, start: int, end: int, max_bytes: int,
    ) -> bytes:
        expected = end - start + 1
        if start < 0 or end < start or expected > max_bytes:
            raise StorageDenied
        try:
            with self._http_client() as client, client.stream(
                "GET",
                self._object_url(owner, session_id, clip_id),
                headers={**self._headers(), "Range": f"bytes={start}-{end}"},
                follow_redirects=False,
                timeout=15.0,
            ) as response:
                if response.status_code in (400, 401, 403, 404, 416):
                    raise StorageDenied
                if response.status_code not in (200, 206):
                    raise StorageUnavailable
                data = bytearray()
                for chunk in response.iter_bytes():
                    if len(data) + len(chunk) > max_bytes:
                        raise StorageUnavailable
                    data.extend(chunk)
                if response.status_code == 200:
                    if end >= len(data):
                        raise StorageUnavailable
                    return bytes(data[start : end + 1])
                if len(data) != expected:
                    raise StorageUnavailable
                return bytes(data)
        except httpx.HTTPError as exc:
            raise StorageUnavailable from exc

    def delete_clip(self, owner: UUID, session_id: UUID, clip_id: UUID) -> None:
        try:
            with self._http_client() as client:
                response = client.delete(
                    self._object_url(owner, session_id, clip_id),
                    headers=self._headers(),
                    follow_redirects=False,
                    timeout=5.0,
                )
        except httpx.HTTPError as exc:
            raise StorageUnavailable from exc
        if response.status_code in (401, 403):
            raise StorageDenied
        if response.status_code not in (200, 204, 404):
            raise StorageUnavailable


def fetch_validation_object(origin: str, publishable_key: str, subject: str, token: str, *, transport=None) -> bytes:
    parsed = urlsplit(origin)
    if (
        parsed.scheme != "https" or not parsed.hostname or not parsed.hostname.endswith(".supabase.co")
        or parsed.netloc != parsed.hostname or parsed.path not in ("", "/") or parsed.query or parsed.fragment
        or not publishable_key.startswith("sb_publishable_") or not subject or not token.startswith("Bearer ")
    ):
        raise StorageUnavailable
    url = (f"{origin.rstrip('/')}/storage/v1/object/authenticated/rafiq-validation-fixtures/"
           f"{quote(subject, safe='')}/private-access-check.txt")
    try:
        with httpx.Client(timeout=5.0, follow_redirects=False, trust_env=False, transport=transport) as client:
            with client.stream("GET", url, headers={"apikey": publishable_key, "Authorization": token}) as response:
                if response.status_code in (400, 401, 403, 404):
                    raise StorageDenied
                if response.status_code != 200:
                    raise StorageUnavailable
                data = bytearray()
                for chunk in response.iter_bytes():
                    if len(data) + len(chunk) > 1024:
                        raise StorageUnavailable
                    data.extend(chunk)
                return bytes(data)
    except httpx.HTTPError as exc:
        raise StorageUnavailable from exc
