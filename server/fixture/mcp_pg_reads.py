"""PostgreSQL-backed REP-01 projections for the unified live /mcp endpoint."""

from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from hmac import compare_digest, digest
import json
from typing import Annotated, Literal, NotRequired, TypedDict
from uuid import UUID

from pydantic import AwareDatetime, ConfigDict, Field, TypeAdapter, ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.analytics_jobs import METHOD_VERSION, read_analysis
from fixture.data_lifecycle import session_eligibility
from fixture.sync import decrypt_item_payload, unwrap_aes_gcm


class Object(TypedDict):
    __pydantic_config__ = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


WireUuid = Annotated[UUID, Field(strict=False)]
Timestamp = Annotated[AwareDatetime, Field(strict=False)]
Cursor = Annotated[str, Field(min_length=1, max_length=512)]
Count = Annotated[int, Field(ge=0)]
Ratio = Annotated[float, Field(ge=0, le=1)]
Behavior = Literal["drowsiness", "distraction", "phoneUse", "eating", "drinking"]
Severity = Literal["initial", "escalated", "sustained"]


class PageInput(Object):
    cursor: NotRequired[Cursor]
    limit: NotRequired[Annotated[int, Field(ge=1, le=100)]]


class SessionInput(Object):
    sessionId: WireUuid


class EventInput(PageInput, SessionInput):
    pass


class BehaviorCount(Object):
    behavior: Behavior
    count: Count


class Summary(Object):
    sessionId: WireUuid
    startedAt: Timestamp
    endedAt: Timestamp
    durationMs: Count
    coverage: Ratio | None
    behaviorCounts: list[BehaviorCount]
    incidentCount: Count


class Event(Object):
    eventId: WireUuid
    behavior: Behavior
    startMs: Count
    durationMs: Count
    severity: Severity


class SummaryPage(Object):
    items: list[Summary]
    nextCursor: Cursor | None


class EventPage(Object):
    items: list[Event]
    nextCursor: Cursor | None


class Metric(Object):
    metricCode: Annotated[str, Field(min_length=1, max_length=80)]
    value: float
    unit: Annotated[str, Field(min_length=1, max_length=50)]
    method: Annotated[str, Field(min_length=1, max_length=100)]


class Analytics(Object):
    sessionId: WireUuid
    metrics: list[Metric]


@dataclass(frozen=True)
class ReadTool:
    description: str
    inputs: TypeAdapter
    output: TypeAdapter

    def definition(self, name: str) -> dict:
        return {
            "name": name,
            "description": self.description,
            "inputSchema": {"type": "object", **self.inputs.json_schema()},
            "outputSchema": self.output.json_schema(),
        }


READ_TOOLS = {
    "list_sessions": ReadTool(
        "Page eligible completed driving sessions.",
        TypeAdapter(PageInput),
        TypeAdapter(SummaryPage),
    ),
    "get_session_summary": ReadTool(
        "Read a completed driving session summary.",
        TypeAdapter(SessionInput),
        TypeAdapter(Summary),
    ),
    "get_session_analytics": ReadTool(
        "Read validated aggregate metrics for a driving session.",
        TypeAdapter(SessionInput),
        TypeAdapter(Analytics),
    ),
    "list_session_events": ReadTool(
        "Page relative driving event metadata for a session.",
        TypeAdapter(EventInput),
        TypeAdapter(EventPage),
    ),
}

METRICS = {
    "usableCoverage": ("ratio", "usableOverMonitored", TypeAdapter(Ratio)),
    "incidentCount": ("count", "distinctIncidents", TypeAdapter(Count)),
    "behaviorDurationMs": ("ms", "observableIntervalUnion", TypeAdapter(Count)),
}

ERRORS = {
    "invalidInput": ("The tool arguments are invalid.", False),
    "conflict": ("The request ID has already been used for different inputs.", False),
    "resourceUnavailable": ("The requested item is unavailable.", False),
    "notReady": ("Validated metrics are unavailable.", False),
    "temporarilyUnavailable": ("The tool result is unavailable.", True),
}

CANONICAL_BEHAVIORS = frozenset(("drowsiness", "distraction", "phoneUse", "eating", "drinking"))


class ReadProblem(Exception):
    def __init__(self, code: str):
        self.code = code


def tool_error(code: str) -> dict:
    message, retryable = ERRORS[code]
    body = {"code": code, "message": message, "retryable": retryable}
    return {"isError": True, "content": [{"type": "text", "text": json.dumps(body)}]}


def call_tool(tool: ReadTool, arguments, execute):
    try:
        validated_args = tool.inputs.validate_python(arguments)
    except ValidationError:
        return tool_error("invalidInput")
    try:
        data = execute(validated_args)
        validated = tool.output.validate_python(data)
        structured = tool.output.dump_python(validated, mode="json")
    except ReadProblem as problem:
        return tool_error(problem.code)
    except (KeyError, ValueError, TypeError):
        return tool_error("temporarilyUnavailable")
    return {"structuredContent": structured, "content": [{"type": "text", "text": json.dumps(structured)}]}


def page(items, key_field: str, arguments: dict, cursor_key: bytes, context: tuple):
    def proof(item) -> str:
        return digest(cursor_key, json.dumps((*context, str(item[key_field]))).encode(), "sha256").hex()

    start = 0
    if "cursor" in arguments:
        cursor = arguments["cursor"]
        if not cursor.isascii():
            raise ReadProblem("invalidInput")
        for index, item in enumerate(items, start=1):
            if compare_digest(proof(item), cursor):
                start = index
                break
        else:
            raise ReadProblem("invalidInput")
    end = start + arguments.get("limit", 25)
    return {
        "items": items[start:end],
        "nextCursor": proof(items[end - 1]) if end < len(items) else None,
    }


def cursor_secret_bytes(secret: str) -> bytes:
    return sha256(("rafiq-mcp-cursor:" + secret).encode("utf-8")).digest()


def _iso_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _eligible_session_rows(connection: Connection, owner: UUID) -> list:
    return connection.execute(text(f"""
        SELECT id, driver_id, device_id, started_at, ended_at, elapsed_ms, versions,
               finalization_fingerprint
        FROM rafiq_fixture.sessions
        WHERE driver_id = :owner
          AND state = 'ended'
          AND ended_at IS NOT NULL
          AND {session_eligibility("sessions")}
        ORDER BY started_at DESC, id DESC
    """), {"owner": owner}).mappings().all()


def _eligible_session_row(connection: Connection, owner: UUID, session_id: UUID):
    return connection.execute(text(f"""
        SELECT id, driver_id, device_id, started_at, ended_at, elapsed_ms, versions,
               finalization_fingerprint
        FROM rafiq_fixture.sessions
        WHERE id = :id
          AND driver_id = :owner
          AND state = 'ended'
          AND ended_at IS NOT NULL
          AND {session_eligibility("sessions")}
    """), {"id": session_id, "owner": owner}).mappings().one_or_none()


def _validated_result(connection: Connection, owner: UUID, session_id: UUID) -> dict | None:
    analysis = read_analysis(connection, owner, session_id)
    if analysis.get("state") == "ready" and isinstance(analysis.get("result"), dict):
        return analysis["result"]
    previous = analysis.get("previousResult")
    if isinstance(previous, dict):
        return previous
    return None


def extract_session_metrics(result: dict) -> tuple[list[dict], dict]:
    """Project validated R session analytics into the allowlisted MCP metrics."""
    by_code = {metric["code"]: metric for metric in result.get("metrics", []) if isinstance(metric, dict)}
    projected: list[dict] = []
    coverage = None
    denominator_ms = None
    cov_entry = by_code.get("coverage")
    if cov_entry is not None:
        coverage = METRICS["usableCoverage"][2].validate_python(float(cov_entry["value"]))
        projected.append({
            "metricCode": "usableCoverage",
            "value": coverage,
            "unit": "ratio",
            "method": "usableOverMonitored",
        })
        if cov_entry.get("denominator") is not None:
            denominator_ms = int(cov_entry["denominator"])
    elif "monitoredMs" in by_code and int(by_code["monitoredMs"]["value"]) > 0:
        denominator_ms = int(by_code["monitoredMs"]["value"])

    inc_entry = by_code.get("incidents")
    incident_count = None
    if inc_entry is not None:
        incident_count = int(inc_entry["value"])
        projected.append({
            "metricCode": "incidentCount",
            "value": float(incident_count),
            "unit": "count",
            "method": "distinctIncidents",
        })

    dur_entry = by_code.get("behaviorDurationMs")
    if dur_entry is not None:
        projected.append({
            "metricCode": "behaviorDurationMs",
            "value": float(int(dur_entry["value"])),
            "unit": "ms",
            "method": "observableIntervalUnion",
        })

    breakdown_counts: list[dict] = []
    behavior_analysis = result.get("behaviorAnalysis")
    if coverage is not None and isinstance(behavior_analysis, dict):
        for entry in behavior_analysis.get("breakdown", []):
            behavior = entry.get("behavior")
            count = entry.get("count")
            if behavior in CANONICAL_BEHAVIORS and isinstance(count, int) and count > 0:
                breakdown_counts.append({"behavior": behavior, "count": count})

    meta = {
        "coverage": coverage,
        "denominatorMs": denominator_ms,
        "incidentCount": incident_count,
        "behaviorCounts": breakdown_counts,
        "methodVersion": result.get("provenance", {}).get("methodVersion") or METHOD_VERSION,
    }
    return projected, meta


def session_summary(connection: Connection, owner: UUID, row) -> dict:
    session_id = row["id"]
    result = _validated_result(connection, owner, session_id)
    duration_ms = int(row["elapsed_ms"]) if row["elapsed_ms"] is not None else max(
        0, int((row["ended_at"] - row["started_at"]).total_seconds() * 1000)
    )
    if result is not None:
        _, meta = extract_session_metrics(result)
        coverage = meta["coverage"]
        behavior_counts = meta["behaviorCounts"] if coverage else []
        if meta["incidentCount"] is not None:
            incident_count = meta["incidentCount"]
        else:
            incident_count = connection.execute(text("""
                SELECT count(*)::int FROM rafiq_fixture.session_incidents
                WHERE session_id = :session AND driver_id = :owner
            """), {"session": session_id, "owner": owner}).scalar_one()
    else:
        coverage = None
        behavior_counts = []
        incident_count = connection.execute(text("""
            SELECT count(*)::int FROM rafiq_fixture.session_incidents
            WHERE session_id = :session AND driver_id = :owner
        """), {"session": session_id, "owner": owner}).scalar_one()

    return {
        "sessionId": str(session_id),
        "startedAt": _iso_utc(row["started_at"]),
        "endedAt": _iso_utc(row["ended_at"]),
        "durationMs": duration_ms,
        "coverage": coverage,
        "behaviorCounts": behavior_counts,
        "incidentCount": incident_count,
    }


def _session_events(connection: Connection, owner: UUID, row) -> list[dict]:
    session_id = row["id"]
    duration_ms = int(row["elapsed_ms"]) if row["elapsed_ms"] is not None else max(
        0, int((row["ended_at"] - row["started_at"]).total_seconds() * 1000)
    )
    key_row = connection.execute(text("""
        SELECT id, device_id, wrapped_key
        FROM rafiq_fixture.device_keys
        WHERE driver_id = :owner AND device_id = :device
    """), {"owner": owner, "device": row["device_id"]}).mappings().one_or_none()
    if key_row is None:
        return []
    aes_key = unwrap_aes_gcm(key_row["wrapped_key"])
    if aes_key is None:
        return []

    items = connection.execute(text("""
        SELECT i.item_id, i.kind, i.payload
        FROM rafiq_fixture.session_items AS i
        JOIN rafiq_fixture.sync_receipts AS r USING (item_id, session_id, driver_id)
        WHERE i.session_id = :session AND i.driver_id = :owner AND r.status = 'committed'
          AND i.kind IN ('detection', 'incident', 'warning')
        ORDER BY i.created_at, i.item_id
    """), {"session": session_id, "owner": owner}).mappings().all()

    detections: dict[str, dict] = {}
    incidents: list[dict] = []
    warning_levels: dict[str, int] = {}
    for stored in items:
        decrypted = decrypt_item_payload(
            aes_key,
            owner,
            session_id,
            key_row["device_id"],
            key_row["id"],
            stored["item_id"],
            stored["payload"],
        )
        if not isinstance(decrypted, dict):
            continue
        kind = stored["kind"]
        if kind == "detection":
            detections[str(stored["item_id"])] = decrypted
        elif kind == "incident":
            incidents.append(decrypted)
        elif kind == "warning":
            inc_id = decrypted.get("incidentId")
            level = decrypted.get("level")
            if isinstance(inc_id, str) and isinstance(level, int):
                warning_levels[inc_id] = max(warning_levels.get(inc_id, 1), level)

    registered_incidents = {
        str(inc["id"]): list(inc["behaviors"] or [])
        for inc in connection.execute(text("""
            SELECT id, behaviors FROM rafiq_fixture.session_incidents
            WHERE session_id = :session AND driver_id = :owner
        """), {"session": session_id, "owner": owner}).mappings().all()
    }

    events: list[dict] = []
    for inc in incidents:
        inc_id = str(inc.get("itemId", ""))
        start_ms = inc.get("startMs")
        end_ms = inc.get("endMs")
        if not isinstance(start_ms, int) or not isinstance(end_ms, int) or end_ms <= start_ms:
            continue
        if end_ms > duration_ms:
            continue
        behavior = None
        for det_id in inc.get("detectionIds", []):
            det = detections.get(str(det_id))
            if det and det.get("behavior") in CANONICAL_BEHAVIORS:
                behavior = det["behavior"]
                break
        if behavior is None:
            for candidate in registered_incidents.get(inc_id, ()):
                if candidate in CANONICAL_BEHAVIORS:
                    behavior = candidate
                    break
        if behavior is None:
            behavior = "drowsiness"
        level = warning_levels.get(inc_id, 1)
        severity: Severity = "escalated" if level >= 2 else "initial"
        events.append({
            "eventId": inc_id,
            "behavior": behavior,
            "startMs": start_ms,
            "durationMs": end_ms - start_ms,
            "severity": severity,
        })

    events.sort(key=lambda event: (event["startMs"], event["eventId"]))
    return events


def read_data(connection: Connection, cursor_key: bytes, authority: tuple, name: str, arguments: dict):
    owner, client_id, grant_id = authority
    session_id_raw = str(arguments["sessionId"]) if "sessionId" in arguments else None
    context = (str(owner), client_id, str(grant_id), name, session_id_raw)

    if name == "list_sessions":
        rows = _eligible_session_rows(connection, owner)
        paged = page(rows, "id", arguments, cursor_key, context)
        return {
            "items": [session_summary(connection, owner, row) for row in paged["items"]],
            "nextCursor": paged["nextCursor"],
        }

    session_uuid = UUID(session_id_raw)
    row = _eligible_session_row(connection, owner, session_uuid)
    if row is None:
        raise ReadProblem("resourceUnavailable")
    if name == "get_session_summary":
        return session_summary(connection, owner, row)
    if name == "get_session_analytics":
        result = _validated_result(connection, owner, session_uuid)
        if result is None:
            raise ReadProblem("notReady")
        metrics, _ = extract_session_metrics(result)
        if not metrics:
            raise ReadProblem("notReady")
        return {"sessionId": str(session_uuid), "metrics": metrics}

    events = _session_events(connection, owner, row)
    paged = page(events, "eventId", arguments, cursor_key, context)
    return {"items": paged["items"], "nextCursor": paged["nextCursor"]}


def call_read(connection: Connection, cursor_key: bytes, authority: tuple, name: str, arguments):
    return call_tool(
        READ_TOOLS[name],
        arguments,
        lambda args: read_data(connection, cursor_key, authority, name, args),
    )
