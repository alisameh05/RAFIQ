"""M09 admin identity, bound invitations, RFC 6238 TOTP, recovery, and staff access."""

import base64
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
import re
import secrets
import struct
import time
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from fixture.account_lifecycle import SUBJECT
from fixture.admin_audit import record_audit_event, utc_iso
from fixture.database import ADMIN_SCHEMA_REVISIONS, schema_revision
from fixture.identity import session_claims

SESSION_RE = re.compile(r"sess_[A-Za-z0-9]{1,128}")
EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s.]{1,189}(?:\.[^@\s.]{1,63})+$")
TOTP_RE = re.compile(r"^[0-9]{6}$")
INVITE_LIFETIME = timedelta(hours=24)
ENROLLMENT_LIFETIME = timedelta(minutes=10)
FRESH_MFA_LIFETIME = timedelta(minutes=5)
RECOVERY_CODE_COUNT = 8
RATE_LIMIT_WINDOW = timedelta(minutes=5)
RATE_LIMIT_MAX_ATTEMPTS = 5
ADMIN_STAFF_MUTATION_LOCK = 91827365

AdminPermission = Literal["viewMetrics", "accountSupport", "suspension"]
AdminRole = Literal["owner", "staff"]
AdminEntryState = Literal["invitationRequired", "enrollmentRequired", "challengeRequired", "active", "accessRevoked"]
StaffState = Literal["active", "enrollmentRequired", "revoked"]


class AdminProblem(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        title: str,
        *,
        headers: dict[str, str] | None = None,
        extra: dict | None = None,
        field_errors: list[dict[str, str]] | None = None,
        committed_outcome: bool = False,
    ):
        self.status = status
        self.code = code
        self.title = title
        self.headers = headers
        self.extra = extra
        self.field_errors = field_errors
        self.committed_outcome = committed_outcome


class AdminEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    state: AdminEntryState
    adminId: UUID | None
    role: AdminRole | None
    permissions: list[AdminPermission]


class AdminInviteInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    registeredEmail: str = Field(min_length=3, max_length=320)
    permissions: list[AdminPermission] = Field(max_length=3)

    @field_validator("registeredEmail")
    @classmethod
    def check_email(cls, value: str) -> str:
        normalized = normalize_email(value)
        if not EMAIL_RE.fullmatch(normalized):
            raise ValueError("Valid registered email required")
        return normalized

    @field_validator("permissions")
    @classmethod
    def check_unique(cls, value: list[AdminPermission]) -> list[AdminPermission]:
        if len(value) != len(set(value)):
            raise ValueError("Duplicate permissions are not allowed")
        return value


class AdminInvite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    inviteId: UUID
    expiresAt: str
    invitationPath: str


class AdminInviteRedeem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    invitationToken: str = Field(min_length=1, max_length=512)


class AdminInviteCheck(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["eligible", "wrongAccount", "expired", "used", "invalid"]


class Enrollment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enrollmentId: UUID
    setupUri: str
    expiresAt: str


class EnrollmentVerify(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enrollmentId: UUID
    code: str = Field(pattern=r"^[0-9]{6}$")


class SecondFactor(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(pattern=r"^[0-9]{6}$")


class RecoveryCodes(BaseModel):
    model_config = ConfigDict(extra="forbid")

    codes: list[str]


class RecoveryRedeem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=1, max_length=80)


class StaffPrincipal(BaseModel):
    model_config = ConfigDict(extra="forbid")

    adminId: UUID
    role: AdminRole
    state: StaffState
    permissions: list[AdminPermission]
    version: int


class StaffPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[StaffPrincipal]
    nextCursor: str | None


class StaffChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: AdminRole
    permissions: list[AdminPermission] = Field(max_length=3)
    enabled: bool
    expectedVersion: int | None = Field(default=None, ge=1)

    @field_validator("permissions")
    @classmethod
    def check_unique_perms(cls, value: list[AdminPermission]) -> list[AdminPermission]:
        if len(value) != len(set(value)):
            raise ValueError("Duplicate permissions are not allowed")
        return value


@dataclass(frozen=True)
class AdminIdentity:
    subject: str
    email: str
    session_id: str


@dataclass(frozen=True)
class AdminContext:
    admin_id: UUID
    role: AdminRole
    state: Literal["active", "enrollmentRequired", "revoked"]
    explicit_permissions: list[AdminPermission]
    effective_permissions: set[AdminPermission]
    fresh_mfa: bool
    clerk: AdminIdentity


def normalize_email(value: str) -> str:
    return value.strip().lower()


def _mfa_encryption_key(admin_mfa_key: str | None = None) -> bytes:
    configured = (admin_mfa_key if admin_mfa_key is not None else os.environ.get("RAFIQ_ADMIN_MFA_KEY") or "").strip()
    if not configured:
        raise AdminProblem(500, "mfa_unavailable", "Authenticator configuration unavailable")
    return hashlib.sha256(configured.encode("utf-8")).digest()


def encrypt_totp_secret(secret_b32: str, *, admin_mfa_key: str | None = None) -> bytes:
    nonce = secrets.token_bytes(12)
    ciphertext = AESGCM(_mfa_encryption_key(admin_mfa_key)).encrypt(nonce, secret_b32.encode("ascii"), None)
    return nonce + ciphertext


def decrypt_totp_secret(blob: bytes, *, admin_mfa_key: str | None = None) -> str:
    if len(blob) < 13:
        raise AdminProblem(500, "mfa_unavailable", "Authenticator configuration unavailable")
    try:
        plaintext = AESGCM(_mfa_encryption_key(admin_mfa_key)).decrypt(blob[:12], blob[12:], None)
    except InvalidTag:
        raise AdminProblem(500, "mfa_unavailable", "Authenticator configuration unavailable") from None
    return plaintext.decode("ascii")


def generate_totp_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def build_totp_uri(secret_b32: str, account_email: str, *, issuer: str = "RAFIQ") -> str:
    label = quote(f"{issuer}:{account_email}")
    return f"otpauth://totp/{label}?secret={secret_b32}&issuer={quote(issuer)}&algorithm=SHA1&digits=6&period=30"


def _hotp_code(secret_b32: str, counter: int) -> str:
    padded = secret_b32.upper() + "=" * (-len(secret_b32) % 8)
    key = base64.b32decode(padded)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    binary = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return f"{binary % 1_000_000:06d}"


def verify_totp_code(
    secret_b32: str,
    code: str,
    *,
    now: datetime | None = None,
    last_step: int | None = None,
    window: int = 1,
) -> int | None:
    if not TOTP_RE.fullmatch(code):
        return None
    ts = int((now or datetime.now(timezone.utc)).timestamp())
    current_step = ts // 30
    for offset in range(-window, window + 1):
        step = current_step + offset
        if step < 0:
            continue
        expected = _hotp_code(secret_b32, step)
        if hmac.compare_digest(expected, code):
            if last_step is not None and step <= last_step:
                return None
            return step
    return None


def _recovery_code_digest(admin_id: UUID, code: str) -> str:
    return hashlib.sha256(f"{admin_id}:{code.strip()}".encode("utf-8")).hexdigest()


def _generate_recovery_codes() -> list[str]:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    codes = []
    for _ in range(RECOVERY_CODE_COUNT):
        parts = ["".join(secrets.choice(alphabet) for _ in range(4)) for _ in range(3)]
        codes.append("-".join(parts))
    return codes


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def explicit_permissions(row) -> list[AdminPermission]:
    perms: list[AdminPermission] = []
    if row["perm_view_metrics"]:
        perms.append("viewMetrics")
    if row["perm_account_support"]:
        perms.append("accountSupport")
    if row["perm_suspension"]:
        perms.append("suspension")
    return perms


def effective_permissions(row) -> set[AdminPermission]:
    if row["state"] != "active":
        return set()
    if row["role"] == "owner":
        return {"viewMetrics", "accountSupport", "suspension"}
    return set(explicit_permissions(row))


def _enforce_rate_limit(connection: Connection, bucket: str, *, now: datetime, max_attempts: int = RATE_LIMIT_MAX_ATTEMPTS):
    row = connection.execute(
        text("""
            SELECT window_started_at, attempts
            FROM rafiq_fixture.admin_rate_limits
            WHERE bucket_key = :bucket
            FOR UPDATE
        """),
        {"bucket": bucket},
    ).mappings().one_or_none()
    if row is None or row["window_started_at"] + RATE_LIMIT_WINDOW <= now:
        connection.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_rate_limits (bucket_key, window_started_at, attempts)
                VALUES (:bucket, :now, 1)
                ON CONFLICT (bucket_key) DO UPDATE
                SET window_started_at = excluded.window_started_at, attempts = 1
            """),
            {"bucket": bucket, "now": now},
        )
        return
    if row["attempts"] >= max_attempts:
        retry_after = max(1, int((row["window_started_at"] + RATE_LIMIT_WINDOW - now).total_seconds()))
        raise AdminProblem(
            429,
            "rate_limited",
            "Too many attempts. Try again later.",
            headers={"Retry-After": str(retry_after)},
            committed_outcome=True,
        )
    connection.execute(
        text("UPDATE rafiq_fixture.admin_rate_limits SET attempts = attempts + 1 WHERE bucket_key = :bucket"),
        {"bucket": bucket},
    )


def _clear_rate_limit(connection: Connection, bucket: str) -> None:
    connection.execute(text("DELETE FROM rafiq_fixture.admin_rate_limits WHERE bucket_key = :bucket"), {"bucket": bucket})


enforce_rate_limit = _enforce_rate_limit


def verified_admin_clerk(
    authorization: str | None,
    *,
    web_origin: str,
    issuer: str,
    jwt_key: str,
    secret_key: str,
    provider: httpx.Client,
) -> AdminIdentity:
    claims = session_claims(authorization, web_origin, issuer, jwt_key)
    if (
        claims is None
        or claims.get("azp") != web_origin
        or claims.get("sts") not in (None, "active")
        or claims.get("act") is not None
    ):
        raise AdminProblem(401, "authentication_required", "Sign in to continue")
    subject, sid = claims.get("sub"), claims.get("sid")
    if not isinstance(subject, str) or not SUBJECT.fullmatch(subject) or not isinstance(sid, str) or not SESSION_RE.fullmatch(sid):
        raise AdminProblem(401, "authentication_required", "Sign in to continue")
    try:
        sess_resp = provider.get(f"sessions/{sid}", headers={"Authorization": f"Bearer {secret_key}"})
        if sess_resp.status_code == 404:
            raise AdminProblem(401, "authentication_required", "Sign in to continue")
        sess_resp.raise_for_status()
        session = sess_resp.json()
        user_resp = provider.get(f"users/{subject}", headers={"Authorization": f"Bearer {secret_key}"})
        if user_resp.status_code == 404:
            raise AdminProblem(401, "authentication_required", "Sign in to continue")
        user_resp.raise_for_status()
        user = user_resp.json()
    except AdminProblem:
        raise
    except (httpx.HTTPError, ValueError):
        raise AdminProblem(503, "admin_unavailable", "Admin identity status is temporarily unavailable") from None

    if session.get("id") != sid or session.get("user_id") != subject or session.get("status") != "active":
        raise AdminProblem(401, "authentication_required", "Sign in to continue")
    if user.get("id") != subject or user.get("banned") or user.get("locked"):
        raise AdminProblem(403, "staff_access_revoked", "Staff access is unavailable")

    primary_id = user.get("primary_email_address_id")
    addresses = user.get("email_addresses")
    if isinstance(primary_id, str) and isinstance(addresses, list):
        for address in addresses:
            if not isinstance(address, dict) or address.get("id") != primary_id:
                continue
            email = address.get("email_address")
            verification = address.get("verification")
            if isinstance(email, str) and "@" in email and isinstance(verification, dict) and verification.get("status") == "verified":
                return AdminIdentity(subject=subject, email=normalize_email(email), session_id=sid)
    raise AdminProblem(403, "verification_required", "Verify your email to continue")


@contextmanager
def admin_auth_tx(engine: Engine):
    outcome: AdminProblem | None = None
    try:
        with engine.begin() as connection:
            if schema_revision(connection, "admin_auth") not in ADMIN_SCHEMA_REVISIONS:
                raise AdminProblem(503, "admin_unavailable", "Admin database schema unavailable")
            try:
                yield connection
            except AdminProblem as err:
                if not err.committed_outcome:
                    raise
                outcome = err
    except AdminProblem:
        raise
    except SQLAlchemyError:
        raise AdminProblem(503, "admin_unavailable", "Admin service temporarily unavailable") from None
    if outcome is not None:
        raise outcome


def get_admin_entry(connection: Connection, identity: AdminIdentity, *, password_only: bool = False) -> AdminEntry:
    row = connection.execute(
        text("""
            SELECT id, role, state, perm_view_metrics, perm_account_support, perm_suspension
            FROM rafiq_fixture.admin_principals
            WHERE clerk_subject = :subject
        """),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if row is None:
        return AdminEntry(state="invitationRequired", adminId=None, role=None, permissions=[])
    if row["state"] == "revoked":
        return AdminEntry(state="accessRevoked", adminId=row["id"], role=row["role"], permissions=[])
    if password_only:
        return AdminEntry(
            state="active",
            adminId=row["id"],
            role=row["role"],
            permissions=sorted(effective_permissions({**row, "state": "active"})),
        )
    if row["state"] == "enrollmentRequired":
        return AdminEntry(
            state="enrollmentRequired",
            adminId=row["id"],
            role=row["role"],
            permissions=explicit_permissions(row),
        )
    session_mfa = connection.execute(
        text("""
            SELECT mfa_verified_at
            FROM rafiq_fixture.admin_session_mfa
            WHERE admin_id = :admin_id AND clerk_session_id = :sid AND revoked_at IS NULL
        """),
        {"admin_id": row["id"], "sid": identity.session_id},
    ).scalar_one_or_none()
    if session_mfa is None:
        return AdminEntry(state="challengeRequired", adminId=row["id"], role=row["role"], permissions=[])
    return AdminEntry(
        state="active",
        adminId=row["id"],
        role=row["role"],
        permissions=sorted(effective_permissions(row)),
    )


def check_admin_invite(connection: Connection, identity: AdminIdentity, token: str, *, now: datetime | None = None) -> AdminInviteCheck:
    current = now or datetime.now(timezone.utc)
    _enforce_rate_limit(connection, f"invite-check:{identity.subject}", now=current, max_attempts=20)
    invite = connection.execute(
        text("""
            SELECT normalized_email, expires_at, consumed_at, revoked_at
            FROM rafiq_fixture.admin_invitations
            WHERE token_sha256 = :digest
        """),
        {"digest": _hash_token(token)},
    ).mappings().one_or_none()
    if invite is None or invite["revoked_at"] is not None:
        return AdminInviteCheck(status="invalid")
    if invite["consumed_at"] is not None:
        return AdminInviteCheck(status="used")
    if invite["expires_at"] <= current:
        return AdminInviteCheck(status="expired")
    if normalize_email(invite["normalized_email"]) != identity.email:
        return AdminInviteCheck(status="wrongAccount")
    return AdminInviteCheck(status="eligible")


def redeem_admin_invite(
    connection: Connection,
    identity: AdminIdentity,
    token: str,
    *,
    request_id: str,
    now: datetime | None = None,
) -> AdminEntry:
    current = now or datetime.now(timezone.utc)
    _enforce_rate_limit(connection, f"invite-redeem:{identity.subject}", now=current, max_attempts=10)
    invite = connection.execute(
        text("""
            SELECT id, normalized_email, perm_view_metrics, perm_account_support, perm_suspension,
                   expires_at, consumed_at, revoked_at
            FROM rafiq_fixture.admin_invitations
            WHERE token_sha256 = :digest
            FOR UPDATE
        """),
        {"digest": _hash_token(token)},
    ).mappings().one_or_none()
    if invite is None or invite["revoked_at"] is not None:
        raise AdminProblem(404, "resource_unavailable", "This invitation is unavailable", committed_outcome=True)
    if invite["consumed_at"] is not None:
        raise AdminProblem(409, "invitation_used", "This invitation has already been used", committed_outcome=True)
    if invite["expires_at"] <= current:
        raise AdminProblem(410, "invitation_expired", "This invitation has expired", committed_outcome=True)
    if normalize_email(invite["normalized_email"]) != identity.email:
        raise AdminProblem(403, "invitation_email_mismatch", "Use the account that received this invitation", committed_outcome=True)

    existing = connection.execute(
        text("SELECT id, state, role FROM rafiq_fixture.admin_principals WHERE clerk_subject = :subject FOR UPDATE"),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if existing is not None:
        if existing["state"] != "revoked":
            raise AdminProblem(409, "admin_already_exists", "This account already has an admin assignment", committed_outcome=True)
        connection.execute(
            text("DELETE FROM rafiq_fixture.admin_recovery_codes WHERE admin_id = :id"),
            {"id": existing["id"]},
        )
        connection.execute(
            text("""
                UPDATE rafiq_fixture.admin_mfa_enrollments
                SET superseded_at = :now
                WHERE admin_id = :id AND consumed_at IS NULL AND superseded_at IS NULL
            """),
            {"id": existing["id"], "now": current},
        )
        admin_row = connection.execute(
            text("""
                UPDATE rafiq_fixture.admin_principals
                SET normalized_email = :email,
                    role = 'staff',
                    state = 'enrollmentRequired',
                    perm_view_metrics = :vm,
                    perm_account_support = :asup,
                    perm_suspension = :susp,
                    totp_secret_encrypted = NULL,
                    mfa_enrolled_at = NULL,
                    last_totp_step = NULL,
                    revoked_at = NULL,
                    version = version + 1,
                    updated_at = clock_timestamp()
                WHERE id = :id
                RETURNING id, role, state, perm_view_metrics, perm_account_support, perm_suspension
            """),
            {
                "id": existing["id"],
                "email": identity.email,
                "vm": invite["perm_view_metrics"],
                "asup": invite["perm_account_support"],
                "susp": invite["perm_suspension"],
            },
        ).mappings().one()
    else:
        try:
            admin_row = connection.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_principals
                        (clerk_subject, normalized_email, role, state,
                         perm_view_metrics, perm_account_support, perm_suspension)
                    VALUES (:subject, :email, 'staff', 'enrollmentRequired', :vm, :asup, :susp)
                    RETURNING id, role, state, perm_view_metrics, perm_account_support, perm_suspension
                """),
                {
                    "subject": identity.subject,
                    "email": identity.email,
                    "vm": invite["perm_view_metrics"],
                    "asup": invite["perm_account_support"],
                    "susp": invite["perm_suspension"],
                },
            ).mappings().one()
        except IntegrityError:
            raise AdminProblem(409, "admin_already_exists", "This email already belongs to an admin principal") from None

    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_invitations
            SET consumed_at = :now, consumed_by_admin_id = :admin_id
            WHERE id = :invite_id
        """),
        {"now": current, "admin_id": admin_row["id"], "invite_id": invite["id"]},
    )
    record_audit_event(
        connection,
        actor_id=admin_row["id"],
        action="admin_invite_redeem",
        outcome="succeeded",
        request_id=request_id,
        target_reference=f"invite:{invite['id']}",
    )
    return AdminEntry(
        state="enrollmentRequired",
        adminId=admin_row["id"],
        role=admin_row["role"],
        permissions=explicit_permissions(admin_row),
    )


def start_admin_enrollment(
    connection: Connection,
    identity: AdminIdentity,
    *,
    admin_mfa_key: str | None = None,
    request_id: str,
    now: datetime | None = None,
) -> Enrollment:
    current = now or datetime.now(timezone.utc)
    principal = connection.execute(
        text("""
            SELECT id, normalized_email, state
            FROM rafiq_fixture.admin_principals
            WHERE clerk_subject = :subject
            FOR UPDATE
        """),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if principal is None:
        raise AdminProblem(403, "staff_access_required", "Staff access required")
    if principal["state"] == "revoked":
        raise AdminProblem(403, "staff_access_revoked", "Staff access has been removed")
    if principal["state"] != "enrollmentRequired":
        raise AdminProblem(409, "enrollment_not_required", "Authenticator enrollment is already complete")

    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_mfa_enrollments
            SET superseded_at = :now
            WHERE admin_id = :admin_id AND consumed_at IS NULL AND superseded_at IS NULL
        """),
        {"admin_id": principal["id"], "now": current},
    )
    secret_b32 = generate_totp_secret()
    encrypted = encrypt_totp_secret(secret_b32, admin_mfa_key=admin_mfa_key)
    expires_at = current + ENROLLMENT_LIFETIME
    row = connection.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_mfa_enrollments (admin_id, totp_secret_encrypted, expires_at)
            VALUES (:admin_id, :secret, :expires_at)
            RETURNING id, expires_at
        """),
        {"admin_id": principal["id"], "secret": encrypted, "expires_at": expires_at},
    ).mappings().one()
    record_audit_event(
        connection,
        actor_id=principal["id"],
        action="admin_mfa_enroll_start",
        outcome="succeeded",
        request_id=request_id,
    )
    return Enrollment(
        enrollmentId=row["id"],
        setupUri=build_totp_uri(secret_b32, principal["normalized_email"]),
        expiresAt=utc_iso(row["expires_at"]),
    )


def verify_admin_enrollment(
    connection: Connection,
    identity: AdminIdentity,
    enrollment_id: UUID,
    code: str,
    *,
    admin_mfa_key: str | None = None,
    request_id: str,
    now: datetime | None = None,
) -> RecoveryCodes:
    current = now or datetime.now(timezone.utc)
    principal = connection.execute(
        text("""
            SELECT id, state
            FROM rafiq_fixture.admin_principals
            WHERE clerk_subject = :subject
            FOR UPDATE
        """),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if principal is None:
        raise AdminProblem(403, "staff_access_required", "Staff access required")
    if principal["state"] == "revoked":
        raise AdminProblem(403, "staff_access_revoked", "Staff access has been removed")
    if principal["state"] != "enrollmentRequired":
        raise AdminProblem(409, "enrollment_not_required", "Authenticator enrollment is already complete")

    try:
        _enforce_rate_limit(connection, f"mfa-enroll:{principal['id']}", now=current)
    except AdminProblem as err:
        if err.status == 429:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action="admin_mfa_enroll_verify",
                outcome="failed",
                request_id=request_id,
                reason_code="rate_limited",
            )
        raise

    enrollment = connection.execute(
        text("""
            SELECT id, totp_secret_encrypted, expires_at, consumed_at, superseded_at
            FROM rafiq_fixture.admin_mfa_enrollments
            WHERE id = :eid AND admin_id = :admin_id
            FOR UPDATE
        """),
        {"eid": enrollment_id, "admin_id": principal["id"]},
    ).mappings().one_or_none()
    if enrollment is None or enrollment["superseded_at"] is not None:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_enroll_verify",
            outcome="failed",
            request_id=request_id,
            reason_code="enrollment_unavailable",
        )
        raise AdminProblem(409, "enrollment_unavailable", "Start authenticator setup again", committed_outcome=True)
    if enrollment["consumed_at"] is not None:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_enroll_verify",
            outcome="failed",
            request_id=request_id,
            reason_code="enrollment_already_completed",
        )
        raise AdminProblem(409, "enrollment_already_completed", "Enrollment already completed", committed_outcome=True)
    if enrollment["expires_at"] <= current:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_enroll_verify",
            outcome="failed",
            request_id=request_id,
            reason_code="enrollment_expired",
        )
        raise AdminProblem(410, "enrollment_expired", "Setup expired. Start setup again.", committed_outcome=True)

    secret_b32 = decrypt_totp_secret(bytes(enrollment["totp_secret_encrypted"]), admin_mfa_key=admin_mfa_key)
    step = verify_totp_code(secret_b32, code, now=current)
    if step is None:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_enroll_verify",
            outcome="failed",
            request_id=request_id,
        )
        raise AdminProblem(
            422,
            "invalid_totp_code",
            "This code didn't work. Enter a new code from your authenticator app.",
            committed_outcome=True,
        )

    _clear_rate_limit(connection, f"mfa-enroll:{principal['id']}")
    connection.execute(
        text("UPDATE rafiq_fixture.admin_mfa_enrollments SET consumed_at = :now WHERE id = :eid"),
        {"now": current, "eid": enrollment_id},
    )
    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_principals
            SET state = 'active',
                totp_secret_encrypted = :secret,
                mfa_enrolled_at = :now,
                last_totp_step = :step,
                version = version + 1,
                updated_at = clock_timestamp()
            WHERE id = :admin_id
        """),
        {
            "secret": bytes(enrollment["totp_secret_encrypted"]),
            "now": current,
            "step": step,
            "admin_id": principal["id"],
        },
    )
    connection.execute(
        text("DELETE FROM rafiq_fixture.admin_recovery_codes WHERE admin_id = :admin_id"),
        {"admin_id": principal["id"]},
    )
    codes = _generate_recovery_codes()
    for recovery_code in codes:
        connection.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_recovery_codes (admin_id, code_sha256)
                VALUES (:admin_id, :digest)
            """),
            {"admin_id": principal["id"], "digest": _recovery_code_digest(principal["id"], recovery_code)},
        )
    connection.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_session_mfa (admin_id, clerk_session_id, mfa_verified_at, fresh_verified_at, revoked_at)
            VALUES (:admin_id, :sid, :now, :now, NULL)
            ON CONFLICT (admin_id, clerk_session_id) DO UPDATE
            SET mfa_verified_at = excluded.mfa_verified_at,
                fresh_verified_at = excluded.fresh_verified_at,
                revoked_at = NULL
        """),
        {"admin_id": principal["id"], "sid": identity.session_id, "now": current},
    )
    record_audit_event(
        connection,
        actor_id=principal["id"],
        action="admin_mfa_enroll_verify",
        outcome="succeeded",
        request_id=request_id,
    )
    return RecoveryCodes(codes=codes)


def verify_admin_totp(
    connection: Connection,
    identity: AdminIdentity,
    code: str,
    *,
    admin_mfa_key: str | None = None,
    request_id: str,
    now: datetime | None = None,
) -> None:
    current = now or datetime.now(timezone.utc)
    principal = connection.execute(
        text("""
            SELECT id, state, totp_secret_encrypted, last_totp_step
            FROM rafiq_fixture.admin_principals
            WHERE clerk_subject = :subject
            FOR UPDATE
        """),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if principal is None:
        raise AdminProblem(403, "staff_access_required", "Staff access required")
    if principal["state"] == "revoked":
        raise AdminProblem(403, "staff_access_revoked", "Staff access has been removed")
    if principal["state"] == "enrollmentRequired" or principal["totp_secret_encrypted"] is None:
        raise AdminProblem(409, "enrollment_required", "Set up your authenticator first")

    try:
        _enforce_rate_limit(connection, f"mfa-verify:{principal['id']}", now=current)
    except AdminProblem as err:
        if err.status == 429:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action="admin_mfa_verify",
                outcome="failed",
                request_id=request_id,
                reason_code="rate_limited",
            )
        raise

    secret_b32 = decrypt_totp_secret(bytes(principal["totp_secret_encrypted"]), admin_mfa_key=admin_mfa_key)
    step = verify_totp_code(secret_b32, code, now=current, last_step=principal["last_totp_step"])
    if step is None:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_verify",
            outcome="failed",
            request_id=request_id,
        )
        raise AdminProblem(
            422,
            "invalid_totp_code",
            "This code didn't work. Enter a new code from your authenticator app.",
            committed_outcome=True,
        )

    _clear_rate_limit(connection, f"mfa-verify:{principal['id']}")
    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_principals
            SET last_totp_step = :step, updated_at = clock_timestamp()
            WHERE id = :admin_id
        """),
        {"step": step, "admin_id": principal["id"]},
    )
    connection.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_session_mfa (admin_id, clerk_session_id, mfa_verified_at, fresh_verified_at, revoked_at)
            VALUES (:admin_id, :sid, :now, :now, NULL)
            ON CONFLICT (admin_id, clerk_session_id) DO UPDATE
            SET mfa_verified_at = excluded.mfa_verified_at,
                fresh_verified_at = excluded.fresh_verified_at,
                revoked_at = NULL
        """),
        {"admin_id": principal["id"], "sid": identity.session_id, "now": current},
    )
    record_audit_event(
        connection,
        actor_id=principal["id"],
        action="admin_mfa_verify",
        outcome="succeeded",
        request_id=request_id,
    )


def require_admin_context(
    connection: Connection,
    identity: AdminIdentity,
    *,
    required_permissions: tuple[AdminPermission, ...] = (),
    owner_only: bool = False,
    require_fresh_mfa: bool = False,
    request_id: str | None = None,
    audit_denied_action: str | None = None,
    now: datetime | None = None,
    password_only: bool = False,
) -> AdminContext:
    """Authorize an admin request.

    `password_only` is the local-live exception: it accepts the Clerk sign-in without an
    authenticator. Revocation, role and permission checks still apply. Nothing is stored, so
    turning the setting off restores enrollment.
    """
    current = now or datetime.now(timezone.utc)
    principal = connection.execute(
        text("""
            SELECT id, role, state, perm_view_metrics, perm_account_support, perm_suspension
            FROM rafiq_fixture.admin_principals
            WHERE clerk_subject = :subject
        """),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if principal is None:
        raise AdminProblem(403, "staff_access_required", "Staff access required")
    if principal["state"] == "revoked":
        if request_id:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action=audit_denied_action or "admin_access_denied",
                outcome="denied",
                request_id=request_id,
                reason_code="staff_access_revoked",
            )
        raise AdminProblem(
            403,
            "staff_access_revoked",
            "Staff access has been removed",
            committed_outcome=bool(request_id),
        )
    if password_only:
        principal = {**principal, "state": "active"}
    if principal["state"] != "active":
        if request_id:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action=audit_denied_action or "admin_access_denied",
                outcome="denied",
                request_id=request_id,
                reason_code="mfa_enrollment_required",
            )
        raise AdminProblem(
            403,
            "mfa_enrollment_required",
            "Complete authenticator setup to continue",
            committed_outcome=bool(request_id),
        )

    mfa = connection.execute(
        text("""
            SELECT mfa_verified_at, fresh_verified_at
            FROM rafiq_fixture.admin_session_mfa
            WHERE admin_id = :admin_id AND clerk_session_id = :sid AND revoked_at IS NULL
        """),
        {"admin_id": principal["id"], "sid": identity.session_id},
    ).mappings().one_or_none()
    if mfa is None and not password_only:
        if request_id:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action=audit_denied_action or "admin_access_denied",
                outcome="denied",
                request_id=request_id,
                reason_code="mfa_required",
            )
        raise AdminProblem(
            403,
            "mfa_required",
            "Authenticator verification is required for this session",
            committed_outcome=bool(request_id),
        )

    eff = effective_permissions(principal)
    if owner_only and principal["role"] != "owner":
        if request_id:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action=audit_denied_action or "admin_access_denied",
                outcome="denied",
                request_id=request_id,
                reason_code="owner_required",
            )
        raise AdminProblem(403, "owner_required", "Owner access is required", committed_outcome=bool(request_id))

    missing = [perm for perm in required_permissions if perm not in eff]
    if missing:
        if request_id:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action=audit_denied_action or "admin_access_denied",
                outcome="denied",
                request_id=request_id,
                reason_code="insufficient_admin_permissions",
            )
        raise AdminProblem(
            403,
            "insufficient_admin_permissions",
            "You do not have permission for this action",
            committed_outcome=bool(request_id),
        )

    is_fresh = password_only or mfa["fresh_verified_at"] + FRESH_MFA_LIFETIME > current
    if require_fresh_mfa and not is_fresh:
        if request_id:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action=audit_denied_action or "admin_access_denied",
                outcome="denied",
                request_id=request_id,
                reason_code="fresh_mfa_required",
            )
        raise AdminProblem(
            403,
            "fresh_mfa_required",
            "Fresh authenticator verification is required",
            committed_outcome=bool(request_id),
        )

    return AdminContext(
        admin_id=principal["id"],
        role=principal["role"],
        state=principal["state"],
        explicit_permissions=explicit_permissions(principal),
        effective_permissions=eff,
        fresh_mfa=is_fresh,
        clerk=identity,
    )


def create_admin_invite(
    connection: Connection,
    actor: AdminContext,
    payload: AdminInviteInput,
    *,
    request_id: str,
    now: datetime | None = None,
) -> AdminInvite:
    current = now or datetime.now(timezone.utc)
    existing = connection.execute(
        text("""
            SELECT id, state FROM rafiq_fixture.admin_principals
            WHERE normalized_email = :email AND state <> 'revoked'
        """),
        {"email": payload.registeredEmail},
    ).mappings().one_or_none()
    if existing is not None:
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_invite_create",
            outcome="failed",
            request_id=request_id,
            reason_code="admin_already_exists",
        )
        raise AdminProblem(
            409,
            "admin_already_exists",
            "An administrator with that email already exists",
            committed_outcome=True,
        )

    raw_token = "invite_" + secrets.token_urlsafe(24)
    expires_at = current + INVITE_LIFETIME
    perms = set(payload.permissions)
    row = connection.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_invitations
                (token_sha256, normalized_email, perm_view_metrics, perm_account_support, perm_suspension,
                 invited_by_admin_id, expires_at)
            VALUES (:digest, :email, :vm, :asup, :susp, :actor_id, :expires_at)
            RETURNING id, expires_at
        """),
        {
            "digest": _hash_token(raw_token),
            "email": payload.registeredEmail,
            "vm": "viewMetrics" in perms,
            "asup": "accountSupport" in perms,
            "susp": "suspension" in perms,
            "actor_id": actor.admin_id,
            "expires_at": expires_at,
        },
    ).mappings().one()
    record_audit_event(
        connection,
        actor_id=actor.admin_id,
        action="admin_invite_create",
        outcome="succeeded",
        request_id=request_id,
        target_reference=f"invite:{row['id']}",
    )
    return AdminInvite(
        inviteId=row["id"],
        expiresAt=utc_iso(row["expires_at"]),
        invitationPath=f"/admin/invite/{raw_token}",
    )


def revoke_admin_sessions_and_enrollments(connection: Connection, admin_id: UUID, now: datetime) -> None:
    """Invalidate all active admin sessions and supersede pending enrollments for an admin."""
    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_session_mfa
            SET revoked_at = :now
            WHERE admin_id = :admin_id AND revoked_at IS NULL
        """),
        {"admin_id": admin_id, "now": now},
    )
    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_mfa_enrollments
            SET superseded_at = :now
            WHERE admin_id = :admin_id AND consumed_at IS NULL AND superseded_at IS NULL
        """),
        {"admin_id": admin_id, "now": now},
    )


def clear_principal_mfa_and_sessions(connection: Connection, admin_id: UUID, now: datetime) -> None:
    """Invalidate all admin sessions, pending enrollments, and active TOTP credentials."""
    revoke_admin_sessions_and_enrollments(connection, admin_id, now)
    connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_principals
            SET state = 'enrollmentRequired',
                totp_secret_encrypted = NULL,
                mfa_enrolled_at = NULL,
                last_totp_step = NULL,
                version = version + 1,
                updated_at = clock_timestamp()
            WHERE id = :admin_id
        """),
        {"admin_id": admin_id},
    )


def recover_admin_mfa(
    connection: Connection,
    identity: AdminIdentity,
    code: str,
    *,
    request_id: str,
    now: datetime | None = None,
) -> AdminEntry:
    current = now or datetime.now(timezone.utc)
    principal = connection.execute(
        text("""
            SELECT id, role, state, perm_view_metrics, perm_account_support, perm_suspension
            FROM rafiq_fixture.admin_principals
            WHERE clerk_subject = :subject
            FOR UPDATE
        """),
        {"subject": identity.subject},
    ).mappings().one_or_none()
    if principal is None:
        raise AdminProblem(403, "staff_access_required", "Staff access required")
    if principal["state"] == "revoked":
        raise AdminProblem(403, "staff_access_revoked", "Staff access has been removed")
    if principal["state"] == "enrollmentRequired":
        raise AdminProblem(409, "enrollment_required", "Set up your authenticator to continue")

    try:
        _enforce_rate_limit(connection, f"mfa-recover:{principal['id']}", now=current)
    except AdminProblem as err:
        if err.status == 429:
            record_audit_event(
                connection,
                actor_id=principal["id"],
                action="admin_mfa_recover",
                outcome="failed",
                request_id=request_id,
                target_reference=f"admin:{principal['id']}",
                reason_code="rate_limited",
            )
        raise

    digest = _recovery_code_digest(principal["id"], code)
    recovery_row = connection.execute(
        text("""
            SELECT id, used_at
            FROM rafiq_fixture.admin_recovery_codes
            WHERE admin_id = :admin_id AND code_sha256 = :digest
            FOR UPDATE
        """),
        {"admin_id": principal["id"], "digest": digest},
    ).mappings().one_or_none()

    if recovery_row is None:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_recover",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{principal['id']}",
            reason_code="invalid_recovery_code",
        )
        raise AdminProblem(
            422,
            "invalid_recovery_code",
            "We couldn't verify that recovery code. Try another unused code.",
            committed_outcome=True,
        )

    if recovery_row["used_at"] is not None:
        record_audit_event(
            connection,
            actor_id=principal["id"],
            action="admin_mfa_recover",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{principal['id']}",
            reason_code="recovery_code_used",
        )
        raise AdminProblem(
            422,
            "recovery_code_used",
            "This recovery code has already been used. Try another unused code.",
            committed_outcome=True,
        )

    consumed = connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_recovery_codes
            SET used_at = :now
            WHERE id = :code_id AND used_at IS NULL
            RETURNING id
        """),
        {"now": current, "code_id": recovery_row["id"]},
    ).scalar_one_or_none()
    if consumed is None:
        raise AdminProblem(
            422,
            "recovery_code_used",
            "This recovery code has already been used. Try another unused code.",
            committed_outcome=True,
        )

    _clear_rate_limit(connection, f"mfa-recover:{principal['id']}")
    clear_principal_mfa_and_sessions(connection, principal["id"], current)
    record_audit_event(
        connection,
        actor_id=principal["id"],
        action="admin_mfa_recover",
        outcome="succeeded",
        request_id=request_id,
        target_reference=f"admin:{principal['id']}",
    )
    perms = (
        ["viewMetrics", "accountSupport", "suspension"]
        if principal["role"] == "owner"
        else explicit_permissions(principal)
    )
    return AdminEntry(
        state="enrollmentRequired",
        adminId=principal["id"],
        role=principal["role"],
        permissions=perms,
    )


def _staff_principal_from_row(row) -> StaffPrincipal:
    return StaffPrincipal(
        adminId=row["id"],
        role=row["role"],
        state=row["state"],
        permissions=explicit_permissions(row),
        version=int(row["version"]),
    )


def _encode_staff_cursor(created_at: datetime, admin_id: UUID) -> str:
    payload = json.dumps({"ts": created_at.astimezone(timezone.utc).isoformat(), "id": str(admin_id)}).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_staff_cursor(cursor: str) -> tuple[datetime, UUID]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        return datetime.fromisoformat(data["ts"]), UUID(data["id"])
    except (ValueError, KeyError, TypeError):
        raise AdminProblem(400, "invalid_cursor", "Invalid pagination cursor") from None


def list_staff(
    connection: Connection,
    *,
    cursor: str | None = None,
    limit: int = 20,
) -> StaffPage:
    bounded_limit = max(1, min(100, limit))
    params: dict = {"limit_plus_one": bounded_limit + 1}
    where_clause = ""
    if cursor is not None:
        ts, cid = _decode_staff_cursor(cursor)
        where_clause = "WHERE (created_at > :ts OR (created_at = :ts AND id > :cid))"
        params["ts"] = ts
        params["cid"] = cid

    rows = connection.execute(
        text(f"""
            SELECT id, role, state, perm_view_metrics, perm_account_support, perm_suspension, version, created_at
            FROM rafiq_fixture.admin_principals
            {where_clause}
            ORDER BY created_at ASC, id ASC
            LIMIT :limit_plus_one
        """),
        params,
    ).mappings().all()

    has_more = len(rows) > bounded_limit
    page_rows = rows[:bounded_limit]
    next_cursor = (
        _encode_staff_cursor(page_rows[-1]["created_at"], page_rows[-1]["id"])
        if has_more and page_rows
        else None
    )
    return StaffPage(
        items=[_staff_principal_from_row(row) for row in page_rows],
        nextCursor=next_cursor,
    )


def _count_other_active_owners(connection: Connection, exclude_admin_id: UUID) -> int:
    rows = connection.execute(
        text("""
            SELECT id FROM rafiq_fixture.admin_principals
            WHERE role = 'owner' AND state = 'active' AND id <> :exclude_id
            FOR UPDATE
        """),
        {"exclude_id": exclude_admin_id},
    ).all()
    return len(rows)


def put_staff_access(
    connection: Connection,
    actor: AdminContext,
    target_admin_id: UUID,
    payload: StaffChange,
    *,
    expected_version: int | None = None,
    request_id: str,
    now: datetime | None = None,
) -> StaffPrincipal:
    current = now or datetime.now(timezone.utc)
    connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ADMIN_STAFF_MUTATION_LOCK})

    principal = connection.execute(
        text("""
            SELECT id, role, state, perm_view_metrics, perm_account_support, perm_suspension,
                   version, mfa_enrolled_at, totp_secret_encrypted
            FROM rafiq_fixture.admin_principals
            WHERE id = :admin_id
            FOR UPDATE
        """),
        {"admin_id": target_admin_id},
    ).mappings().one_or_none()
    if principal is None:
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_staff_access_update",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{target_admin_id}",
            reason_code="resource_unavailable",
        )
        raise AdminProblem(404, "resource_unavailable", "Administrator not found", committed_outcome=True)

    version_check = expected_version if expected_version is not None else payload.expectedVersion
    if version_check is not None and int(principal["version"]) != version_check:
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_staff_access_update",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{target_admin_id}",
            reason_code="staff_access_conflict",
        )
        raise AdminProblem(
            409,
            "staff_access_conflict",
            "Permissions changed while you were editing",
            extra={"current": _staff_principal_from_row(principal).model_dump(mode="json")},
            committed_outcome=True,
        )

    if payload.role == "owner" and payload.enabled:
        if principal["state"] != "active" or principal["mfa_enrolled_at"] is None:
            record_audit_event(
                connection,
                actor_id=actor.admin_id,
                action="admin_staff_access_update",
                outcome="failed",
                request_id=request_id,
                target_reference=f"admin:{target_admin_id}",
                reason_code="owner_mfa_required",
            )
            raise AdminProblem(
                409,
                "owner_mfa_required",
                "Only an active, MFA-enrolled administrator can be appointed Owner",
                committed_outcome=True,
            )

    removing_active_owner = (
        principal["role"] == "owner"
        # A password-only Owner is not MFA-enrolled, but must not be able to remove themselves.
        and (principal["state"] == "active" or target_admin_id == actor.admin_id)
        and (not payload.enabled or payload.role != "owner")
    )
    if removing_active_owner and _count_other_active_owners(connection, target_admin_id) == 0:
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_staff_access_update",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{target_admin_id}",
            reason_code="last_owner_required",
        )
        raise AdminProblem(409, "last_owner_required", "At least one active Owner is required", committed_outcome=True)

    if not payload.enabled:
        next_state: StaffState = "revoked"
        revoked_at = current
    elif principal["state"] == "revoked":
        next_state = "active" if principal["mfa_enrolled_at"] is not None and principal["totp_secret_encrypted"] is not None else "enrollmentRequired"
        revoked_at = None
    else:
        next_state = principal["state"]
        revoked_at = None

    perms = set(payload.permissions)
    updated = connection.execute(
        text("""
            UPDATE rafiq_fixture.admin_principals
            SET role = :role,
                state = :state,
                perm_view_metrics = :vm,
                perm_account_support = :asup,
                perm_suspension = :susp,
                revoked_at = :revoked_at,
                version = version + 1,
                updated_at = clock_timestamp()
            WHERE id = :admin_id
            RETURNING id, role, state, perm_view_metrics, perm_account_support, perm_suspension, version
        """),
        {
            "role": payload.role,
            "state": next_state,
            "vm": "viewMetrics" in perms,
            "asup": "accountSupport" in perms,
            "susp": "suspension" in perms,
            "revoked_at": revoked_at,
            "admin_id": target_admin_id,
        },
    ).mappings().one()

    if not payload.enabled:
        revoke_admin_sessions_and_enrollments(connection, target_admin_id, current)

    record_audit_event(
        connection,
        actor_id=actor.admin_id,
        action="admin_staff_revoke" if not payload.enabled else "admin_staff_access_update",
        outcome="succeeded",
        request_id=request_id,
        target_reference=f"admin:{target_admin_id}",
    )
    return _staff_principal_from_row(updated)


def reset_staff_mfa(
    connection: Connection,
    actor: AdminContext,
    target_admin_id: UUID,
    *,
    request_id: str,
    now: datetime | None = None,
) -> None:
    current = now or datetime.now(timezone.utc)
    if target_admin_id == actor.admin_id:
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_staff_mfa_reset",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{target_admin_id}",
            reason_code="cannot_reset_own_mfa",
        )
        raise AdminProblem(
            409,
            "cannot_reset_own_mfa",
            "Use recovery or another Owner to reset your own authenticator",
            committed_outcome=True,
        )

    connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ADMIN_STAFF_MUTATION_LOCK})

    principal = connection.execute(
        text("""
            SELECT id, role, state
            FROM rafiq_fixture.admin_principals
            WHERE id = :admin_id
            FOR UPDATE
        """),
        {"admin_id": target_admin_id},
    ).mappings().one_or_none()
    if principal is None:
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_staff_mfa_reset",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{target_admin_id}",
            reason_code="resource_unavailable",
        )
        raise AdminProblem(404, "resource_unavailable", "Administrator unavailable", committed_outcome=True)
    if principal["state"] == "revoked":
        record_audit_event(
            connection,
            actor_id=actor.admin_id,
            action="admin_staff_mfa_reset",
            outcome="failed",
            request_id=request_id,
            target_reference=f"admin:{target_admin_id}",
            reason_code="target_unavailable",
        )
        raise AdminProblem(409, "target_unavailable", "Administrator unavailable", committed_outcome=True)

    if principal["role"] == "owner" and principal["state"] == "active":
        if _count_other_active_owners(connection, target_admin_id) == 0:
            record_audit_event(
                connection,
                actor_id=actor.admin_id,
                action="admin_staff_mfa_reset",
                outcome="failed",
                request_id=request_id,
                target_reference=f"admin:{target_admin_id}",
                reason_code="last_owner_required",
            )
            raise AdminProblem(409, "last_owner_required", "At least one active Owner is required", committed_outcome=True)

    connection.execute(
        text("DELETE FROM rafiq_fixture.admin_recovery_codes WHERE admin_id = :admin_id"),
        {"admin_id": target_admin_id},
    )
    clear_principal_mfa_and_sessions(connection, target_admin_id, current)
    record_audit_event(
        connection,
        actor_id=actor.admin_id,
        action="admin_staff_mfa_reset",
        outcome="succeeded",
        request_id=request_id,
        target_reference=f"admin:{target_admin_id}",
    )
