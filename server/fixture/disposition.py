"""MON-07 reaching disposition with independent approval and evidence gates."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from fixture.sessions import Moment

GateStatus = Literal["passed", "failed", "pending"]
GateId = Literal[
    "reachingLabel", "requiredCues", "timingCriteria", "heldOutEvidence",
    "independentReview", "ownerApproval",
]
Detail = Annotated[str, Field(min_length=1, max_length=240)]


class DispositionGate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    id: GateId
    label: Detail
    status: GateStatus
    evidenceRef: str | None = None
    approvedBy: str | None = None
    approvedAt: Moment | None = None


class ReachingDisposition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    state: GateStatus
    enabled: StrictBool
    criteriaVersion: Detail
    summary: Detail
    gates: list[DispositionGate] = Field(max_length=10)


GATES: tuple[tuple[GateId, str], ...] = (
    ("reachingLabel", "Standalone reaching label approved before scoring"),
    ("requiredCues", "Passenger-seat and footwell cues with routine adjustments as contrasts"),
    ("timingCriteria", "Reaching timing and pass criteria approved before scoring"),
    ("heldOutEvidence", "Held-out exact-pipeline evidence with matching counts"),
    ("independentReview", "Independent reviewer verification of evidence"),
    ("ownerApproval", "Ali Sameh approval of the reaching result"),
)


def disposition_from_gates(criteria_version: str, gates: list[DispositionGate]) -> ReachingDisposition:
    complete = len(gates) == len(GATES) and all(
        gate.status == "passed" and gate.evidenceRef and gate.approvedBy and gate.approvedAt
        for gate in gates
    )
    state: GateStatus = "failed" if any(gate.status == "failed" for gate in gates) else (
        "passed" if complete else "pending"
    )
    return ReachingDisposition(
        state=state, enabled=state == "passed" and complete, criteriaVersion=criteria_version,
        summary=("Reaching is enabled." if state == "passed" else
                 "Reaching evidence or approval is incomplete." if state == "failed" else
                 "Reaching is Pending until approved evidence passes every gate."),
        gates=gates,
    )


def reaching_disposition() -> dict:
    """No reaching evidence or approval exists in this repository, so the default is Pending."""
    return disposition_from_gates("reaching-criteria-1", [
        DispositionGate(id=gate_id, label=label, status="pending") for gate_id, label in GATES
    ]).model_dump(mode="json")


def parse_reaching_disposition(value: object) -> ReachingDisposition:
    """Strict parser for a future authorized disposition record; it cannot infer a pass."""
    result = ReachingDisposition.model_validate(value)
    ids = [gate.id for gate in result.gates]
    if set(ids) != {gate_id for gate_id, _ in GATES} or len(ids) != len(set(ids)):
        raise ValueError("A reaching disposition must record each gate exactly once")
    return disposition_from_gates(result.criteriaVersion, result.gates)
