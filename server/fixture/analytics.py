"""MON-06 owner-scoped analytics status built only from validated R outputs."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictInt, ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.sessions import Label, Moment, Uuid, Versions, owned_session

Behavior = Literal["drowsiness", "distraction", "phoneUse", "eating", "drinking"]
ConfidenceCategory = Literal["normal", "drowsiness", "distraction", "phoneUse", "eating", "drinking"]
Detail = Annotated[str, Field(min_length=1, max_length=200)]


class AnalyticsValidation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    independentRerun: StrictBool
    matchingCounts: StrictBool
    maxAbsoluteError: Annotated[StrictFloat, Field(ge=0, le=0.000001)]
    reviewer: Detail
    reviewedAt: Moment
    publicationRevision: Detail


class AnalyticsProvenance(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    inputRevision: Detail
    methodVersion: Detail
    analysisVersion: Detail
    observationUnit: Detail
    seed: str | None = None
    validation: AnalyticsValidation


class AnalyticsMetric(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    code: Detail
    value: Annotated[StrictFloat, Field(ge=0)]
    unit: Detail
    denominator: Annotated[StrictFloat, Field(gt=0)] | None = None


Duration = Annotated[StrictInt, Field(ge=0, le=2**53 - 1)]
DetectionCount = Annotated[StrictInt, Field(ge=0, le=1024)]


class BehaviorBreakdown(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    behavior: Behavior
    count: DetectionCount | None
    durationMs: Duration | None


class DetectionDuration(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    behavior: Behavior
    durationMs: Annotated[StrictInt, Field(ge=1, le=2**53 - 1)]


class DetectionBins(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    behavior: Behavior
    counts: list[DetectionCount] = Field(min_length=5, max_length=5)


ConfidenceScore = Annotated[StrictFloat, Field(ge=0, le=1)] | Annotated[StrictInt, Field(ge=0, le=1)]
ConfidenceBinCount = Annotated[StrictInt, Field(ge=0)]


class ConfidenceDistribution(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    behavior: ConfidenceCategory
    status: Literal["available", "unavailable"]
    count: ConfidenceBinCount | None
    min: ConfidenceScore | None
    q1: ConfidenceScore | None
    median: ConfidenceScore | None
    mean: ConfidenceScore | None
    q3: ConfidenceScore | None
    max: ConfidenceScore | None
    bins: list[ConfidenceBinCount] | None = Field(default=None, min_length=5, max_length=5)


class IndividualDistribution(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    kind: Literal["individual"]
    sampleSize: Annotated[StrictInt, Field(ge=0, le=30)]
    samples: list[DetectionDuration] = Field(max_length=30)


class BinnedDistribution(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    kind: Literal["binned"]
    sampleSize: Annotated[StrictInt, Field(ge=31, le=1024)]
    bins: list[DetectionBins] = Field(max_length=5)


class BehaviorAnalysis(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    breakdown: list[BehaviorBreakdown] = Field(max_length=5)
    distribution: Annotated[IndividualDistribution | BinnedDistribution, Field(discriminator="kind")]
    confidenceDistributions: list[ConfidenceDistribution] | None = Field(default=None, max_length=6)


class ValidatedAnalytics(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    sessionId: Uuid
    versions: Versions
    provenance: AnalyticsProvenance
    behaviors: list[Behavior] = Field(max_length=5)
    metrics: list[AnalyticsMetric] = Field(max_length=50)
    limitations: list[Detail] = Field(max_length=20)
    behaviorAnalysis: BehaviorAnalysis | None = None


class AnalyticsStatus(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    state: Literal["pending", "ready", "unavailable"]
    reason: Detail | None = None
    result: ValidatedAnalytics | None = None


def parse_validated_analytics(value: object) -> ValidatedAnalytics:
    """Reject any output that is missing provenance, review or independent rerun evidence."""
    result = ValidatedAnalytics.model_validate(value)
    validation = result.provenance.validation
    if not (validation.independentRerun and validation.matchingCounts
            and validation.maxAbsoluteError <= 0.000001):
        raise ValueError("Validated analytics require a matching independent rerun")
    return result


def analytics_status(connection: Connection, owner: UUID, session_id: UUID) -> dict:
    session = owned_session(connection, owner, session_id)
    if session["state"] != "ended":
        return AnalyticsStatus(state="pending", reason="The session is still open.").model_dump(mode="json")
    row = connection.execute(text("""
        SELECT result, versions, provenance FROM rafiq_fixture.analytics_results
        WHERE session_id = :id AND driver_id = :owner
    """), {"id": session_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        return AnalyticsStatus(
            state="unavailable",
            reason="No validated R output is available for this session.",
        ).model_dump(mode="json")
    try:
        result = parse_validated_analytics(row["result"])
    except (ValidationError, ValueError):
        return AnalyticsStatus(
            state="unavailable",
            reason="Stored analytics failed validation and were not published.",
        ).model_dump(mode="json")
    if (str(result.sessionId) != str(session_id)
            or dict(result.versions) != dict(session["versions"])
            or dict(row["versions"]) != dict(session["versions"])
            or dict(row["provenance"]) != result.provenance.model_dump(mode="json")):
        return AnalyticsStatus(
            state="unavailable",
            reason="Stored analytics do not match this session.",
        ).model_dump(mode="json")
    return AnalyticsStatus(state="ready", result=result).model_dump(mode="json")
