"""M10 bounded operational telemetry projections and read-only release readiness queries."""

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import logging
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import bindparam, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import SQLAlchemyError

from fixture.admin_audit import utc_iso
from fixture.admin_auth import AdminProblem
from fixture.database import ADMIN_METRICS_SCHEMA_REVISIONS, ADMIN_TELEMETRY_SCHEMA_REVISIONS, schema_revision

HealthWindow = Literal["1h", "24h", "7d", "30d"]
HealthStatus = Literal["healthy", "degraded", "unavailable", "unknown"]
SignalName = Literal[
    "frontendAvailability",
    "apiAvailability",
    "apiLatencyP95",
    "apiErrorRate",
    "queueDepth",
    "oldestPendingJob",
    "uploadOutcomes",
    "syncOutcomes",
    "storageUsed",
    "storageLimit",
    "backupLag",
    "purgeOverdue",
    "reportQueueDepth",
    "lastSuccessfulBackup",
    "workerAvailability",
]
GateStatus = Literal["passed", "failed", "pending"]


class AvailableMetric(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["available"] = "available"
    value: float
    unit: str = Field(min_length=1, max_length=50)
    denominator: float | None = Field(default=None, ge=0)
    sampleSize: int = Field(ge=0)
    reason: None = None


class UnavailableMetric(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["unavailable", "suppressed", "incomplete"]
    value: None = None
    unit: str = Field(min_length=1, max_length=50)
    denominator: None = None
    sampleSize: None = None
    reason: str


Metric = Annotated[AvailableMetric | UnavailableMetric, Field(discriminator="status")]


class HealthPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")

    at: str
    reading: AvailableMetric | UnavailableMetric


class HealthSignal(BaseModel):
    model_config = ConfigDict(extra="forbid")

    signal: SignalName
    status: HealthStatus
    windowStart: str
    windowEnd: str
    lastSampleAt: str | None
    reading: AvailableMetric | UnavailableMetric
    asOf: str | None
    series: list[HealthPoint]


class DeliveryCounts(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pending: int = Field(ge=0)
    accepted: int = Field(ge=0)
    delivered: int = Field(ge=0)
    failed: int = Field(ge=0)
    unconfirmed: int = Field(ge=0)


class HealthDelivery(BaseModel):
    model_config = ConfigDict(extra="forbid")

    channel: Literal["email"]
    qualification: Literal["qualified", "notQualified"]
    counts: DeliveryCounts | None


class Health(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cutoff: str
    signals: list[HealthSignal]
    delivery: list[HealthDelivery]


class ReleaseGate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    gateId: str = Field(min_length=1, max_length=128)
    status: GateStatus
    lastVerifiedAt: str | None
    evidenceReference: str | None
    supportingDetail: str | None = None


class ReleaseReadiness(BaseModel):
    model_config = ConfigDict(extra="forbid")

    gates: list[ReleaseGate]


@dataclass(frozen=True)
class SignalSpec:
    unit: str
    stale_after: timedelta
    requires_denominator: bool = False
    requires_sample_size: bool = False


SIGNAL_ORDER: tuple[SignalName, ...] = (
    "frontendAvailability",
    "apiAvailability",
    "workerAvailability",
    "apiErrorRate",
    "apiLatencyP95",
    "queueDepth",
    "oldestPendingJob",
    "reportQueueDepth",
    "uploadOutcomes",
    "syncOutcomes",
    "storageUsed",
    "storageLimit",
    "lastSuccessfulBackup",
    "backupLag",
    "purgeOverdue",
)

SIGNAL_SPECS: dict[SignalName, SignalSpec] = {
    "frontendAvailability": SignalSpec(unit="%", stale_after=timedelta(minutes=10), requires_denominator=True),
    "apiAvailability": SignalSpec(unit="%", stale_after=timedelta(minutes=10), requires_denominator=True),
    "workerAvailability": SignalSpec(unit="%", stale_after=timedelta(minutes=10), requires_denominator=True),
    "apiErrorRate": SignalSpec(unit="%", stale_after=timedelta(minutes=10), requires_denominator=True),
    "apiLatencyP95": SignalSpec(unit="ms", stale_after=timedelta(minutes=10), requires_sample_size=True),
    "queueDepth": SignalSpec(unit="jobs", stale_after=timedelta(minutes=10)),
    "oldestPendingJob": SignalSpec(unit="seconds", stale_after=timedelta(minutes=10)),
    "reportQueueDepth": SignalSpec(unit="jobs", stale_after=timedelta(minutes=10)),
    "uploadOutcomes": SignalSpec(unit="%", stale_after=timedelta(minutes=10), requires_denominator=True),
    "syncOutcomes": SignalSpec(unit="%", stale_after=timedelta(minutes=10), requires_denominator=True),
    "storageUsed": SignalSpec(unit="MB", stale_after=timedelta(hours=1)),
    "storageLimit": SignalSpec(unit="MB", stale_after=timedelta(hours=1)),
    "lastSuccessfulBackup": SignalSpec(unit="seconds", stale_after=timedelta(hours=25)),
    "backupLag": SignalSpec(unit="seconds", stale_after=timedelta(hours=25)),
    "purgeOverdue": SignalSpec(unit="items", stale_after=timedelta(hours=25)),
}

WINDOW_DELTAS: dict[HealthWindow, timedelta] = {
    "1h": timedelta(hours=1),
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "30d": timedelta(days=30),
}

EMAIL_DELIVERY_STALE_AFTER = timedelta(minutes=10)
EMAIL_UNCONFIRMED_AFTER = timedelta(minutes=15)


def _as_utc(value: datetime | str | None) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, str):
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.astimezone(timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)


@contextmanager
def admin_metrics_tx(engine: Engine):
    try:
        with engine.begin() as conn:
            if engine.dialect.name != "sqlite":
                conn.execute(text("SET TRANSACTION READ ONLY"))
            revision = schema_revision(conn, "admin_metrics")
            if revision not in ADMIN_METRICS_SCHEMA_REVISIONS:
                raise AdminProblem(503, "admin_unavailable", "Administration metrics are unavailable")
            yield conn
    except AdminProblem:
        raise
    except SQLAlchemyError as exc:
        raise AdminProblem(503, "admin_unavailable", "Administration metrics are unavailable") from exc


def _build_metric(
    spec: SignalSpec,
    *,
    reading_status: str | None,
    reading_value: float | None,
    reading_unit: str | None,
    reading_denominator: float | None,
    reading_sample_size: int | None,
    reading_reason: str | None,
) -> AvailableMetric | UnavailableMetric:
    unit = reading_unit or spec.unit
    if reading_status != "available" or reading_value is None:
        status_val: Literal["unavailable", "suppressed", "incomplete"] = (
            reading_status if reading_status in ("unavailable", "suppressed", "incomplete") else "unavailable"
        )
        return UnavailableMetric(
            status=status_val,
            unit=unit,
            reason=reading_reason or "insufficientData",
        )
    if spec.requires_denominator and (reading_denominator is None or reading_denominator <= 0):
        return UnavailableMetric(status="unavailable", unit=unit, reason="insufficientData")
    if spec.requires_sample_size and (reading_sample_size is None or reading_sample_size <= 0):
        return UnavailableMetric(status="unavailable", unit=unit, reason="insufficientData")
    return AvailableMetric(
        status="available",
        value=float(reading_value),
        unit=unit,
        denominator=float(reading_denominator) if reading_denominator is not None else None,
        sampleSize=int(reading_sample_size) if reading_sample_size is not None else 0,
    )


def _classify_signal_status(
    signal: SignalName,
    spec: SignalSpec,
    *,
    cutoff: datetime,
    last_sample_at: datetime | None,
    metric: AvailableMetric | UnavailableMetric,
    source_outage_confirmed: bool,
    storage_limit_value: float | None = None,
) -> HealthStatus:
    if last_sample_at is None:
        return "unknown"
    if cutoff - last_sample_at > spec.stale_after:
        return "unknown"
    if isinstance(metric, UnavailableMetric):
        if source_outage_confirmed and not spec.requires_denominator:
            return "unavailable"
        return "unknown"
    if source_outage_confirmed:
        return "unavailable"

    val = metric.value
    if signal in ("frontendAvailability", "apiAvailability", "workerAvailability"):
        if val <= 0:
            return "unavailable"
        if val < 99.0:
            return "degraded"
        return "healthy"
    if signal == "apiErrorRate":
        return "degraded" if val > 1.0 else "healthy"
    if signal == "apiLatencyP95":
        return "degraded" if val > 1500.0 else "healthy"
    if signal in ("queueDepth", "reportQueueDepth"):
        return "degraded" if val > 50.0 else "healthy"
    if signal == "oldestPendingJob":
        return "degraded" if val > 300.0 else "healthy"
    if signal in ("uploadOutcomes", "syncOutcomes"):
        return "degraded" if val < 95.0 else "healthy"
    if signal == "storageUsed":
        if storage_limit_value and storage_limit_value > 0 and val >= 0.85 * storage_limit_value:
            return "degraded"
        return "healthy"
    if signal == "backupLag":
        return "degraded" if val > 3600.0 else "healthy"
    if signal == "purgeOverdue":
        return "degraded" if val > 0 else "healthy"
    return "healthy"


def get_service_health(
    conn: Connection,
    *,
    window: HealthWindow = "24h",
    cutoff: datetime | None = None,
) -> Health:
    now_cutoff = _as_utc(cutoff) or datetime.now(timezone.utc)
    window_start = now_cutoff - WINDOW_DELTAS[window]

    signal_rows = {
        row["signal"]: row
        for row in conn.execute(
            text("""
                SELECT signal, last_sample_at, as_of, reading_status, reading_value,
                       reading_unit, reading_denominator, reading_sample_size,
                       reading_reason, source_outage_confirmed
                FROM rafiq_fixture.admin_health_signals
            """)
        ).mappings().all()
    }

    series_rows = conn.execute(
        text("""
            SELECT signal, bucket_at, reading_status, reading_value, reading_unit,
                   reading_denominator, reading_sample_size, reading_reason
            FROM rafiq_fixture.admin_health_series
            WHERE bucket_at >= :window_start AND bucket_at <= :window_end
            ORDER BY signal ASC, bucket_at ASC
        """),
        {"window_start": window_start, "window_end": now_cutoff},
    ).mappings().all()

    series_by_signal: dict[str, list[HealthPoint]] = {}
    for row in series_rows:
        sig = row["signal"]
        if sig not in SIGNAL_SPECS:
            continue
        spec = SIGNAL_SPECS[sig]
        bucket_at = _as_utc(row["bucket_at"])
        assert bucket_at is not None
        point_metric = _build_metric(
            spec,
            reading_status=row["reading_status"],
            reading_value=row["reading_value"],
            reading_unit=row["reading_unit"],
            reading_denominator=row["reading_denominator"],
            reading_sample_size=row["reading_sample_size"],
            reading_reason=row["reading_reason"],
        )
        series_by_signal.setdefault(sig, []).append(
            HealthPoint(at=utc_iso(bucket_at), reading=point_metric)
        )

    storage_limit_row = signal_rows.get("storageLimit")
    storage_limit_val: float | None = None
    if storage_limit_row and storage_limit_row["reading_status"] == "available":
        storage_limit_val = storage_limit_row["reading_value"]

    signals: list[HealthSignal] = []
    for sig in SIGNAL_ORDER:
        spec = SIGNAL_SPECS[sig]
        row = signal_rows.get(sig)
        if row is None:
            metric: AvailableMetric | UnavailableMetric = UnavailableMetric(
                status="unavailable", unit=spec.unit, reason="insufficientData"
            )
            last_sample_at = None
            as_of = None
            source_outage = False
        else:
            last_sample_at = _as_utc(row["last_sample_at"])
            as_of = _as_utc(row["as_of"]) or last_sample_at
            source_outage = bool(row["source_outage_confirmed"])
            metric = _build_metric(
                spec,
                reading_status=row["reading_status"],
                reading_value=row["reading_value"],
                reading_unit=row["reading_unit"],
                reading_denominator=row["reading_denominator"],
                reading_sample_size=row["reading_sample_size"],
                reading_reason=row["reading_reason"],
            )

        status = _classify_signal_status(
            sig,
            spec,
            cutoff=now_cutoff,
            last_sample_at=last_sample_at,
            metric=metric,
            source_outage_confirmed=source_outage,
            storage_limit_value=storage_limit_val,
        )
        signals.append(
            HealthSignal(
                signal=sig,
                status=status,
                windowStart=utc_iso(window_start),
                windowEnd=utc_iso(now_cutoff),
                lastSampleAt=utc_iso(last_sample_at) if last_sample_at else None,
                reading=metric,
                asOf=utc_iso(as_of) if as_of else None,
                series=series_by_signal.get(sig, []),
            )
        )

    delivery = _get_email_delivery(conn, window_start=window_start, cutoff=now_cutoff)
    return Health(cutoff=utc_iso(now_cutoff), signals=signals, delivery=[delivery])


def _get_email_delivery(conn: Connection, *, window_start: datetime, cutoff: datetime) -> HealthDelivery:
    state = conn.execute(
        text("""
            SELECT qualification, telemetry_complete, last_sample_at
            FROM rafiq_fixture.admin_emergency_channel_state
            WHERE channel = 'email'
        """)
    ).mappings().one_or_none()

    if state is None or state["qualification"] == "notQualified":
        return HealthDelivery(channel="email", qualification="notQualified", counts=None)

    last_sample_at = _as_utc(state["last_sample_at"])
    if (
        not bool(state["telemetry_complete"])
        or last_sample_at is None
        or cutoff - last_sample_at > EMAIL_DELIVERY_STALE_AFTER
    ):
        return HealthDelivery(channel="email", qualification="qualified", counts=None)

    attempts = conn.execute(
        text("""
            SELECT attempt_id, created_at, accepted_at, terminal_state, terminal_at
            FROM rafiq_fixture.admin_emergency_delivery_events
            WHERE channel = 'email'
              AND created_at >= :window_start
              AND created_at <= :cutoff
        """),
        {"window_start": window_start, "cutoff": cutoff},
    ).mappings().all()

    pending = accepted = delivered = failed = unconfirmed = 0
    for row in attempts:
        terminal_state = row["terminal_state"]
        terminal_at = _as_utc(row["terminal_at"])
        accepted_at = _as_utc(row["accepted_at"])
        if terminal_state == "delivered" and (terminal_at is None or terminal_at <= cutoff):
            delivered += 1
        elif terminal_state == "failed" and (terminal_at is None or terminal_at <= cutoff):
            failed += 1
        elif accepted_at is not None and accepted_at <= cutoff:
            if cutoff - accepted_at > EMAIL_UNCONFIRMED_AFTER:
                unconfirmed += 1
            else:
                accepted += 1
        else:
            pending += 1

    return HealthDelivery(
        channel="email",
        qualification="qualified",
        counts=DeliveryCounts(
            pending=pending,
            accepted=accepted,
            delivered=delivered,
            failed=failed,
            unconfirmed=unconfirmed,
        ),
    )


def get_release_readiness(conn: Connection) -> ReleaseReadiness:
    rows = conn.execute(
        text("""
            SELECT gate_id, status, last_verified_at, evidence_reference, supporting_detail
            FROM rafiq_fixture.admin_release_gates
            ORDER BY display_order ASC, gate_id ASC
        """)
    ).mappings().all()

    gates: list[ReleaseGate] = []
    for row in rows:
        verified_at = _as_utc(row["last_verified_at"])
        gates.append(
            ReleaseGate(
                gateId=row["gate_id"],
                status=row["status"],
                lastVerifiedAt=utc_iso(verified_at) if verified_at else None,
                evidenceReference=row["evidence_reference"],
                supportingDetail=row["supporting_detail"],
            )
        )
    return ReleaseReadiness(gates=gates)


HEALTH_SERIES_RETENTION = WINDOW_DELTAS["30d"]
WORKER_SNAPSHOT_SIGNALS: tuple[SignalName, ...] = (
    "workerAvailability", "queueDepth", "oldestPendingJob", "reportQueueDepth", "purgeOverdue",
)

_UPSERT_SIGNAL = text("""
    INSERT INTO rafiq_fixture.admin_health_signals
        (signal, last_sample_at, as_of, reading_status, reading_value, reading_unit,
         reading_denominator, reading_sample_size, reading_reason, source_outage_confirmed, updated_at)
    VALUES (:signal, :at, :at, 'available', :value, :unit, :denominator, :sample_size, NULL, false, :at)
    ON CONFLICT (signal) DO UPDATE SET
        last_sample_at = excluded.last_sample_at,
        as_of = excluded.as_of,
        reading_status = excluded.reading_status,
        reading_value = excluded.reading_value,
        reading_unit = excluded.reading_unit,
        reading_denominator = excluded.reading_denominator,
        reading_sample_size = excluded.reading_sample_size,
        reading_reason = NULL,
        source_outage_confirmed = false,
        updated_at = excluded.updated_at
""")
_UPSERT_POINT = text("""
    INSERT INTO rafiq_fixture.admin_health_series
        (signal, bucket_at, reading_status, reading_value, reading_unit, reading_denominator, reading_sample_size)
    VALUES (:signal, :bucket, 'available', :value, :unit, :denominator, :sample_size)
    ON CONFLICT (signal, bucket_at) DO UPDATE SET
        reading_status = excluded.reading_status,
        reading_value = excluded.reading_value,
        reading_unit = excluded.reading_unit,
        reading_denominator = excluded.reading_denominator,
        reading_sample_size = excluded.reading_sample_size,
        reading_reason = NULL
""")


def record_worker_health_snapshot(conn: Connection, *, now: datetime | None = None) -> dict[str, float]:
    """Upsert the worker's own live M10 readings, one series point per signal and minute.

    Runs under `rafiq_worker`. Queue and purge backlogs come from an aggregate-only definer
    function, so the worker never reads job rows or private driver data. `workerAvailability`
    is a heartbeat probe: a sample proves the worker reached PostgreSQL at `now`, and the
    reading goes stale on A04 when samples stop.
    """
    current = _as_utc(now) or datetime.now(timezone.utc)
    bucket = current.replace(second=0, microsecond=0)
    snapshot = conn.execute(text("SELECT * FROM rafiq_fixture.m10_operational_snapshot()")).mappings().one()
    # The synthetic validation queue is readable through the worker's own row policy.
    fixture_depth = conn.execute(text("""
        SELECT count(status) FROM rafiq_fixture.fixtures WHERE status IN ('queued', 'running')
    """)).scalar_one()
    oldest = _as_utc(snapshot["oldest_pending_at"])
    readings: dict[SignalName, tuple[float, float | None]] = {
        "workerAvailability": (100.0, 1.0),
        "queueDepth": (float(snapshot["queue_depth"] + fixture_depth), None),
        "oldestPendingJob": (max(0.0, (current - oldest).total_seconds()) if oldest else 0.0, None),
        "reportQueueDepth": (float(snapshot["report_queue_depth"]), None),
        "purgeOverdue": (float(snapshot["purge_overdue"]), None),
    }
    for signal in WORKER_SNAPSHOT_SIGNALS:
        value, denominator = readings[signal]
        params = {
            "signal": signal, "at": current, "bucket": bucket, "value": value,
            "unit": SIGNAL_SPECS[signal].unit, "denominator": denominator, "sample_size": 1,
        }
        conn.execute(_UPSERT_SIGNAL, params)
        conn.execute(_UPSERT_POINT, params)
    conn.execute(text("""
        DELETE FROM rafiq_fixture.admin_health_series
        WHERE signal IN :signals AND bucket_at < :oldest
    """).bindparams(bindparam("signals", expanding=True)), {
        "signals": list(WORKER_SNAPSHOT_SIGNALS), "oldest": bucket - HEALTH_SERIES_RETENTION,
    })
    conn.execute(text("""
        INSERT INTO rafiq_fixture.admin_emergency_channel_state
            (channel, qualification, telemetry_complete, last_sample_at, updated_at)
        VALUES ('email', :qualification, true, :at, :at)
        ON CONFLICT (channel) DO UPDATE SET
            qualification = excluded.qualification,
            telemetry_complete = excluded.telemetry_complete,
            last_sample_at = excluded.last_sample_at,
            updated_at = excluded.updated_at
    """), {"qualification": "qualified" if snapshot["email_qualified"] else "notQualified", "at": current})
    return {signal: readings[signal][0] for signal in WORKER_SNAPSHOT_SIGNALS}


def project_emergency_delivery(
    conn: Connection,
    role: Literal["api", "callback"],
    *,
    event_id: str,
    attempt_id: UUID | str,
    created_at: datetime,
    state: Literal["pending", "accepted", "delivered", "failed"],
    occurred_at: datetime,
) -> bool:
    """Project a live Resend attempt transition into M10 inside the caller's transaction.

    Telemetry never blocks dispatch or receipt storage: a schema without the 0038 writer
    grants is skipped, and a failed write rolls back only its own savepoint.
    """
    try:
        with conn.begin_nested():
            if schema_revision(conn, role) not in ADMIN_TELEMETRY_SCHEMA_REVISIONS:
                return False
            record_emergency_delivery_event(
                conn, channel="email", event_id=event_id, attempt_id=attempt_id,
                created_at=created_at, state=state, occurred_at=occurred_at,
            )
        return True
    except SQLAlchemyError:
        logging.warning("Emergency delivery telemetry was not recorded")
        return False


def record_emergency_delivery_event(
    conn: Connection,
    *,
    channel: Literal["email"],
    event_id: str,
    attempt_id: UUID | str,
    created_at: datetime,
    state: Literal["pending", "accepted", "delivered", "failed"],
    occurred_at: datetime,
) -> bool:
    """Idempotently project an emergency delivery attempt/callback into M10 without double-counting."""
    attempt_str = str(attempt_id)
    conn.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_emergency_delivery_events (channel, attempt_id, created_at)
            VALUES (:channel, :attempt_id, :created_at)
            ON CONFLICT (channel, attempt_id) DO NOTHING
        """),
        {"channel": channel, "attempt_id": attempt_str, "created_at": _as_utc(created_at)},
    )
    if state == "pending":
        return True

    inserted = conn.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_emergency_callback_dedup
                (channel, event_id, attempt_id, state, occurred_at)
            VALUES (:channel, :event_id, :attempt_id, :state, :occurred_at)
            ON CONFLICT (channel, event_id) DO NOTHING
        """),
        {
            "channel": channel,
            "event_id": event_id,
            "attempt_id": attempt_str,
            "state": state,
            "occurred_at": _as_utc(occurred_at),
        },
    )
    if inserted.rowcount == 0:
        return False

    occurred = _as_utc(occurred_at)
    if state == "accepted":
        conn.execute(
            text("""
                UPDATE rafiq_fixture.admin_emergency_delivery_events
                SET accepted_at = COALESCE(
                        CASE WHEN accepted_at < :occurred THEN accepted_at ELSE :occurred END,
                        :occurred
                    ),
                    last_event_id = :event_id
                WHERE channel = :channel AND attempt_id = :attempt_id
            """),
            {"channel": channel, "attempt_id": attempt_str, "occurred": occurred, "event_id": event_id},
        )
    else:
        conn.execute(
            text("""
                UPDATE rafiq_fixture.admin_emergency_delivery_events
                SET terminal_state = :state,
                    terminal_at = :occurred,
                    last_event_id = :event_id
                WHERE channel = :channel AND attempt_id = :attempt_id
                  AND (terminal_at IS NULL OR terminal_at < :occurred OR (terminal_at = :occurred AND :state = 'delivered'))
            """),
            {"channel": channel, "attempt_id": attempt_str, "state": state, "occurred": occurred, "event_id": event_id},
        )
    return True
