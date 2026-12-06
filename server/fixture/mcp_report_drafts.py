"""The versioned draft and checked snapshot contract for the loopback fixture."""

from datetime import UTC, datetime
from typing import Annotated, Literal

from pydantic import Field, TypeAdapter, ValidationError

from fixture.mcp_report_content import complete_benchmark
from fixture.mcp_reads import Object, WireUuid


INPUT_VERSION = "report-input-1"
DRAFT_VERSION = "report-draft-1"
REPORT_VERSION = "report-snapshot-1"
MAX_REVISION_ERRORS = 20
TITLES = {
    "session": ("Session report", "Controlled session review"),
    "personalTrend": ("Personal trend report", "Personal trend review"),
}
FIGURES = {
    "usableCoverage": ("Usable observation coverage", "Share of monitored time with usable observation."),
    "incidentCount": ("Recorded incidents", "Distinct recorded incidents in the selected session."),
    "behaviorDurationMs": ("Observed drowsiness duration", "Combined drowsiness time in observable intervals."),
}


class Finding(Object):
    sectionId: Annotated[str, Field(min_length=1, max_length=128)]
    sectionVersion: Annotated[str, Field(min_length=1, max_length=64)]
    claim: Annotated[str, Field(min_length=1, max_length=400)]
    evidenceIds: Annotated[list[Annotated[str, Field(min_length=1, max_length=128)]], Field(min_length=1, max_length=20)]


class Draft(Object):
    jobId: Annotated[str, Field(min_length=1, max_length=128)]
    submissionId: WireUuid
    inputVersion: Annotated[str, Field(min_length=1, max_length=64)]
    draftVersion: Annotated[str, Field(min_length=1, max_length=64)]
    templateVersion: Annotated[str, Field(min_length=1, max_length=64)]
    title: Annotated[str, Field(min_length=1, max_length=160)]
    findings: Annotated[list[Finding], Field(min_length=1, max_length=20)]


class FieldError(Object):
    pointer: str
    code: Literal["invalidField", "unsupportedVersion", "unsupportedTitle", "unknownSection",
                  "unsupportedClaim", "invalidEvidence"]


DRAFT = TypeAdapter(Draft)


def timestamp(value):
    return datetime.fromtimestamp(value, UTC).isoformat()


def authoring_options(inputs):
    template = inputs["template"]
    kind = template["kind"]
    options = []
    for item in inputs["evidence"]:
        figure = item["figure"]
        code = figure["metricCode"]
        if kind == "personalTrend":
            section, claim = "trend", "Mean usable observation coverage describes the contributing sessions."
        elif code == "usableCoverage":
            section, claim = "coverage", "Usable observation coverage describes the share of monitored time."
        elif code == "incidentCount":
            section = "incidents"
            claim = ("The session recorded a qualifying incident." if figure["value"] > 0
                     else "The session recorded no qualifying incidents.")
        elif code == "behaviorDurationMs":
            section, claim = "incidents", "The reported drowsiness duration covers observable intervals."
        else:
            raise ValueError("Unknown report figure")
        options.append({"evidenceId": item["evidenceId"], "sectionId": section, "claim": claim})
    return {"inputVersion": INPUT_VERSION, "draftVersion": DRAFT_VERSION,
            "sectionVersions": {section: "1" for section in template["sectionIds"]},
            "allowedTitles": list(TITLES[kind]), "claimOptions": options}


def validate_draft(raw, inputs):
    try:
        draft = DRAFT.validate_python(raw)
    except ValidationError as error:
        # Keep pointers within the schema and keep caller-controlled field names and values out of feedback.
        errors = []
        for item in error.errors(include_context=False, include_input=False, include_url=False)[:MAX_REVISION_ERRORS]:
            path = []
            for part in item["loc"]:
                if type(part) is not int and part not in {*Draft.__annotations__, *Finding.__annotations__}:
                    break
                path.append(str(part))
            field = {"pointer": "/" + "/".join(path), "code": "invalidField"}
            if field not in errors:
                errors.append(field)
        return None, errors

    options = authoring_options(inputs)
    errors = []
    versions = {"inputVersion": options["inputVersion"], "draftVersion": options["draftVersion"],
                "templateVersion": inputs["template"]["version"]}
    for field, version in versions.items():
        if draft[field] != version:
            errors.append({"pointer": "/" + field, "code": "unsupportedVersion"})
    if draft["title"] not in options["allowedTitles"]:
        errors.append({"pointer": "/title", "code": "unsupportedTitle"})
    claims = {option["evidenceId"]: option for option in options["claimOptions"]}
    used = set()
    for index, finding in enumerate(draft["findings"]):
        prefix = f"/findings/{index}/"
        section = finding["sectionId"]
        identifiers = finding["evidenceIds"]
        if section not in options["sectionVersions"]:
            errors.append({"pointer": prefix + "sectionId", "code": "unknownSection"})
        elif finding["sectionVersion"] != options["sectionVersions"][section]:
            errors.append({"pointer": prefix + "sectionVersion", "code": "unsupportedVersion"})
        elif (len(set(identifiers)) != len(identifiers) or used.intersection(identifiers)
              or any(ref not in claims or claims[ref]["sectionId"] != section for ref in identifiers)):
            errors.append({"pointer": prefix + "evidenceIds", "code": "invalidEvidence"})
        elif finding["claim"] != " ".join(claims[ref]["claim"] for ref in identifiers):
            errors.append({"pointer": prefix + "claim", "code": "unsupportedClaim"})
        else:
            used.update(identifiers)
    return (DRAFT.dump_python(draft, mode="json"), []) if not errors else (None, errors[:MAX_REVISION_ERRORS])


def checked_snapshot(draft, inputs, plan):
    draft, errors = validate_draft(draft, inputs)
    if errors:
        raise ValueError("Submitted draft no longer maps to frozen evidence")
    kind = inputs["template"]["kind"]
    trend = plan["trend"]
    if kind == "personalTrend" and not complete_benchmark(plan.get("benchmark")):
        raise ValueError("A benchmark is required to publish a personal trend report")
    sources = {}
    for index, source in enumerate(plan["sources"], start=1):
        session_id = source["id"]
        sources[session_id] = {
            "label": f"Session {index}" if trend else "Selected controlled session",
            "sessionId": session_id,
            "inputRevision": source["revision"],
            "methodVersion": source["analysis"]["methodVersion"],
        }
    if set(sources) != set(inputs["scopeSessionIds"]):
        raise ValueError("Snapshot sources do not match frozen inputs")
    evidence = {}
    for item in inputs["evidence"]:
        code = item["figure"]["metricCode"]
        label, method = FIGURES[code]
        if trend:
            sample = [source_id for source_id, coverage in zip(sources, trend["sourceCoverage"], strict=True)
                      if coverage is not None]
            version = trend["analysisVersion"]
            input_revision = plan["analysisRevision"]
            label, method = ("Mean usable observation coverage",
                             "Equal-weight mean across sessions with measurable coverage.")
        else:
            sample = [item["sessionId"]]
            source = sources[item["sessionId"]]
            version = source["methodVersion"]
            input_revision = source["inputRevision"]
        evidence[item["evidenceId"]] = {
            "label": label,
            "metric": {"status": "available", "value": item["figure"]["value"], "unit": item["figure"]["unit"],
                       "sampleSize": len(sample), "denominator": len(sample) if trend else item.get("denominatorMs"),
                       "reason": None},
            "provenance": {"inputRevision": input_revision, "methodVersion": version,
                           "analysisVersion": version, "observationUnit": "session", "seed": None},
            "method": method,
            "denominatorUnit": "sessions" if trend else "ms" if "denominatorMs" in item else None,
            "sourceSessionIds": sample,
        }
    findings = [{"claim": finding["claim"], "evidenceIds": finding["evidenceIds"],
                 "figures": [evidence[ref] for ref in finding["evidenceIds"]]} for finding in draft["findings"]]
    return {"kind": kind, "title": draft["title"], "findings": findings, "sources": list(sources.values()),
            "limitations": inputs["limitations"], "benchmark": plan.get("benchmark"), "version": REPORT_VERSION,
            "templateVersion": inputs["template"]["version"], "inputVersion": INPUT_VERSION,
            "scope": plan.get("displayScope")}
