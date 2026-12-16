"""REP-01 projections for the synthetic loopback MCP service."""

from csv import DictReader
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hmac import compare_digest, digest
import json
from pathlib import Path
from secrets import token_bytes
from typing import Annotated, Literal, NotRequired, TypedDict
from uuid import UUID

from pydantic import AwareDatetime, ConfigDict, Field, TypeAdapter, ValidationError


class Object(TypedDict):
    __pydantic_config__ = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


WireUuid = Annotated[UUID, Field(strict=False)]
Timestamp = Annotated[AwareDatetime, Field(strict=False)]
Cursor = Annotated[str, Field(min_length=1, max_length=512)]
Count = Annotated[int, Field(ge=0)]
Ratio = Annotated[float, Field(ge=0, le=1)]
# The local fixture models the drowsiness-only catalog and its initial warning.
Behavior = Literal["drowsiness"]
Severity = Literal["initial"]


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

    def definition(self, name):
        return {"name": name, "description": self.description,
                "inputSchema": {"type": "object", **self.inputs.json_schema()},
                "outputSchema": {"type": "object", **self.output.json_schema()}}


READ_TOOLS = {
    "list_sessions": ReadTool("Page eligible completed driving sessions.",
                              TypeAdapter(PageInput), TypeAdapter(SummaryPage)),
    "get_session_summary": ReadTool("Read a completed driving session summary.",
                                    TypeAdapter(SessionInput), TypeAdapter(Summary)),
    "get_session_analytics": ReadTool("Read validated aggregate metrics for a driving session.",
                                      TypeAdapter(SessionInput), TypeAdapter(Analytics)),
    "list_session_events": ReadTool("Page relative driving event metadata for a session.",
                                    TypeAdapter(EventInput), TypeAdapter(EventPage)),
}
METRICS = {
    "usableCoverage": ("ratio", "usableOverMonitored", TypeAdapter(Ratio)),
    "incidentCount": ("count", "distinctIncidents", TypeAdapter(Count)),
    "behaviorDurationMs": ("ms", "observableIntervalUnion", TypeAdapter(Count)),
}
VERSIONS = {"catalog": "baseline-1", "model": "fixture-1", "policy": "stationary-1"}
ELIGIBLE_SESSIONS = """SELECT id, started_at, payload FROM driving_sessions
                       WHERE driver=? AND state='ended' AND expires>?"""
ERRORS = {
    "invalidInput": ("The tool arguments are invalid.", False),
    "conflict": ("The request ID has already been used for different inputs.", False),
    "resourceUnavailable": ("The requested item is unavailable.", False),
    "notReady": ("Validated metrics are unavailable.", False),
    "temporarilyUnavailable": ("The tool result is unavailable.", True),
}


def seed_reads(db, now):
    """Initialize a disposable fixture once, including when upgrading a #102 database."""
    db.execute("""CREATE TABLE IF NOT EXISTS driving_sessions (
        id TEXT PRIMARY KEY, driver TEXT NOT NULL, state TEXT NOT NULL,
        expires REAL NOT NULL, started_at TEXT NOT NULL, payload TEXT NOT NULL
    )""")
    db.execute("CREATE TABLE IF NOT EXISTS read_configuration (id INTEGER PRIMARY KEY, cursor_key BLOB NOT NULL)")
    existing = db.execute("SELECT cursor_key FROM read_configuration WHERE id=1").fetchone()
    if existing is not None:
        return existing["cursor_key"]

    path = Path(__file__).with_name("mcp_read_metrics.tsv")
    with path.open(encoding="utf-8", newline="") as source:
        metrics = {row["sessionId"]: row for row in DictReader(source, delimiter="\t")}
    fixtures = (
        (1, "driver-a", "ended", "paused"),
        (2, "driver-a", "ended", "lost"),
        (3, "driver-a", "ended", "observed"),
        (4, "driver-b", "ended", "clear"),
        (5, "driver-a", "open", "clear"),
    )
    for number, driver, state, scenario in fixtures:
        session_id = f"10000000-0000-4000-8000-{number:012d}"
        start = datetime(2026, 11, 10, 9, number, tzinfo=UTC)
        events = []
        if scenario == "observed":
            for ordinal, offset in enumerate((1000, 3000), start=1):
                events.append({"eventId": f"20000000-0000-4000-8000-{ordinal:012d}", "behavior": "drowsiness",
                               "startMs": offset, "durationMs": 1000, "severity": "initial"})
        payload = {"endedAt": (start + timedelta(seconds=8)).isoformat(), "durationMs": 8000,
                   "events": events, "rResult": metrics[session_id] if state == "ended" else None}
        db.execute("INSERT INTO driving_sessions VALUES (?, ?, ?, ?, ?, ?)",
                   (session_id, driver, state, now + 30 * 86400, start.isoformat(), json.dumps(payload)))
    key = token_bytes(32)
    db.execute("INSERT INTO read_configuration VALUES (1, ?)", (key,))
    return key


def check_r_result(source, session_id):
    if (source["sessionId"] != session_id or source["methodVersion"] != "session-summary-v1"
            or any(source[field] != revision for field, revision in VERSIONS.items())):
        raise ValueError("Local R result does not match the session fixture")


def validated_metrics(source, session_id):
    check_r_result(source, session_id)
    result = []
    for code, (unit, method, validator) in METRICS.items():
        value = source[code]
        if value != "NA":
            value = validator.validate_json(value, strict=True)
            result.append({"metricCode": code, "value": value, "unit": unit, "method": method})
    return result


def session_summary(row):
    source = json.loads(row["payload"])
    result = source["rResult"]
    check_r_result(result, row["id"])
    raw_coverage = result["usableCoverage"]
    coverage = METRICS["usableCoverage"][2].validate_json(raw_coverage) if raw_coverage != "NA" else None
    counts = []
    if coverage:
        counts.append({"behavior": "drowsiness", "count": int(result["recordedDrowsinessCount"])})
    return {"sessionId": row["id"], "startedAt": row["started_at"], "endedAt": source["endedAt"],
            "durationMs": source["durationMs"], "coverage": coverage, "behaviorCounts": counts,
            "incidentCount": int(result["recordedIncidentCount"])}


class ReadProblem(Exception):
    def __init__(self, code):
        self.code = code


def page(items, key_field, arguments, cursor_key, context):
    # The cursor is an opaque proof for an anchor in the current eligible set.
    def proof(item):
        return digest(cursor_key, json.dumps((*context, item[key_field])).encode(), "sha256").hex()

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
    return {"items": items[start:end], "nextCursor": proof(items[end - 1]) if end < len(items) else None}


def read_data(db, now, cursor_key, authority, name, arguments):
    driver, client, grant = authority
    session_id = str(arguments["sessionId"]) if "sessionId" in arguments else None
    context = (driver, client, grant, name, session_id)
    if name == "list_sessions":
        rows = db.execute(ELIGIBLE_SESSIONS + " ORDER BY started_at DESC, id DESC", (driver, now)).fetchall()
        result = page(rows, "id", arguments, cursor_key, context)
        return {"items": [session_summary(row) for row in result["items"]], "nextCursor": result["nextCursor"]}

    row = db.execute(ELIGIBLE_SESSIONS + " AND id=?", (driver, now, session_id)).fetchone()
    if row is None:
        raise ReadProblem("resourceUnavailable")
    if name == "get_session_summary":
        return session_summary(row)
    source = json.loads(row["payload"])
    if name == "get_session_analytics":
        metrics = validated_metrics(source["rResult"], session_id)
        if not metrics:
            raise ReadProblem("notReady")
        return {"sessionId": session_id, "metrics": metrics}
    events = sorted(source["events"], key=lambda event: (event["startMs"], event["eventId"]))
    result = page(events, "eventId", arguments, cursor_key, context)
    fields = ("eventId", "behavior", "startMs", "durationMs", "severity")
    projected = []
    for event in result["items"]:
        if event["startMs"] + event["durationMs"] > source["durationMs"]:
            raise ValueError("Event is outside the recorded session")
        projected.append({field: event[field] for field in fields})
    return {"items": projected, "nextCursor": result["nextCursor"]}


def tool_error(code):
    message, retryable = ERRORS[code]
    body = {"code": code, "message": message, "retryable": retryable}
    return {"isError": True, "content": [{"type": "text", "text": json.dumps(body)}]}


def call_read(db, now, cursor_key, authority, name, arguments):
    return call_tool(READ_TOOLS[name], arguments,
                     lambda args: read_data(db, now, cursor_key, authority, name, args))


def call_tool(tool, arguments, execute):
    try:
        arguments = tool.inputs.validate_python(arguments)
    except ValidationError:
        return tool_error("invalidInput")
    try:
        data = execute(arguments)
        validated = tool.output.validate_python(data)
        structured = tool.output.dump_python(validated, mode="json")
    except ReadProblem as problem:
        return tool_error(problem.code)
    except (KeyError, ValueError, TypeError):
        return tool_error("temporarilyUnavailable")
    return {"structuredContent": structured, "content": [{"type": "text", "text": json.dumps(structured)}]}
