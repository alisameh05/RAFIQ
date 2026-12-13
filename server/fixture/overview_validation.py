"""Validate pattern and period statistics against authorized overview inputs."""

from bisect import bisect_right
from collections import Counter
from itertools import accumulate, combinations
from math import isclose

from fixture.analytics_worker import EPSILON, require

BANDS = (0, 300_000, 900_000, 1_800_000, 3_600_000)
DAY_MS = 86_400_000
TIME_OF_DAY = (0, 21_600_000, 43_200_000, 64_800_000)
FINDING_METRICS = ("incidentRate", "warningRate", "behaviorShare")


def same_number(value, expected):
    if expected is None:
        return value is None
    if type(value) not in (int, float):
        return False
    return value == expected if type(expected) is int else isclose(value, expected, rel_tol=0, abs_tol=EPSILON)


def matching_detection_ids(session, behaviors):
    return {item["detectionId"] for item in session["detections"] if item["behavior"] in behaviors}


def matching_incidents(session, detection_ids):
    return (incident for incident in session["incidents"] if detection_ids.intersection(incident["detectionIds"]))


def split_windows(scope, records):
    prior = scope["prior"]
    if prior is None:
        return records, []
    current, previous = [], []
    for record in records:
        if prior["from"] <= record.session["localDate"] <= prior["through"]:
            previous.append(record)
        else:
            current.append(record)
    return current, previous


def validate_overlaps(rows, records, behaviors):
    pairs = list(combinations(behaviors, 2))
    require([(row["left"], row["right"]) for row in rows] == pairs)
    observed = Counter()
    counts = Counter()
    for record in records:
        session = record.session
        detections = {item["detectionId"]: item for item in session["detections"]}
        for pair in pairs:
            joint = [item for item in session["intervals"]
                     if all(code in item["observableBehaviors"] for code in pair)]
            if not joint:
                continue
            observed[pair] += 1
            ends = [interval["endMs"] for interval in joint]
            for incident in session["incidents"]:
                members = [detections[key] for key in incident["detectionIds"]]
                left = [item for item in members if item["behavior"] == pair[0]]
                right = [item for item in members if item["behavior"] == pair[1]]
                if any(overlaps_while_observed(a, b, joint, ends) for a in left for b in right):
                    counts[pair] += 1
    for row, pair in zip(rows, pairs, strict=True):
        require(set(row) == {"left", "right", "jointSessions", "incidents"}
                and same_number(row["jointSessions"], observed[pair])
                and same_number(row["incidents"], counts[pair] if observed[pair] else None))


def overlaps_while_observed(left, right, intervals, ends):
    start = max(left["startMs"], right["startMs"])
    end = min(left["endMs"], right["endMs"])
    index = bisect_right(ends, start)
    return start < end and index < len(intervals) and intervals[index]["startMs"] < end


def validate_bands(rows, records, behaviors):
    require(len(rows) == len(BANDS))
    bounds = list(zip(BANDS, (*BANDS[1:], None), strict=True))
    exposure, usable, sessions, incidents, observable = (Counter() for _ in range(5))
    selected_behaviors = set(behaviors)
    for record in records:
        session = record.session
        pauses = [interval for interval in session["intervals"] if interval["state"] == "deliberatePause"]
        pause_ends = [pause["endMs"] for pause in pauses]
        pause_totals = list(accumulate((pause["endMs"] - pause["startMs"] for pause in pauses), initial=0))
        monitored, covered, observed_bands = 0, Counter(), set()
        for interval in session["intervals"]:
            if interval["state"] == "deliberatePause":
                continue
            end = monitored + interval["endMs"] - interval["startMs"]
            if interval["state"] == "usable":
                class_observed = selected_behaviors.intersection(interval["observableBehaviors"])
                for start, stop in bounds:
                    duration = max(0, min(end, stop if stop is not None else end) - max(start, monitored))
                    covered[start] += duration
                    if duration and class_observed:
                        observed_bands.add(start)
            monitored = end
        for start, stop in bounds:
            if monitored > start:
                exposure[start] += min(monitored, stop if stop is not None else monitored) - start
                usable[start] += covered[start]
                sessions[start] += 1
        observable.update(observed_bands)

        if any(record.class_exposure[code] for code in behaviors):
            selected = matching_detection_ids(session, selected_behaviors)
            for incident in matching_incidents(session, selected):
                wall_start = incident["startMs"]
                finished = bisect_right(pause_ends, wall_start)
                paused = pause_totals[finished]
                if finished < len(pauses):
                    paused += max(0, wall_start - pauses[finished]["startMs"])
                incidents[BANDS[bisect_right(BANDS, wall_start - paused) - 1]] += 1

    for row, (start, stop) in zip(rows, bounds, strict=True):
        monitored = exposure[start]
        expected = {"fromMs": start, "throughMs": stop, "monitoredMs": monitored,
                    "usableMs": usable[start], "sessions": sessions[start], "incidents": incidents[start],
                    "observableSessions": observable[start],
                    "coverage": usable[start] / monitored if monitored else None,
                    "incidentRate": incidents[start] / (monitored / 3_600_000) if observable[start] else None}
        require(set(row) == set(expected) and all(same_number(row[key], value) for key, value in expected.items()))


def clock_overlap(start, end, low, high):
    """Overlap of [start, end) with the local clock window [low, high) on every day it spans."""
    total = 0
    day = start // DAY_MS * DAY_MS
    while day < end:
        total += max(0, min(end, day + high) - max(start, day + low))
        day += DAY_MS
    return total


def validate_time_of_day(rows, records, behaviors):
    require(len(rows) == len(TIME_OF_DAY))
    bounds = list(zip(TIME_OF_DAY, (*TIME_OF_DAY[1:], DAY_MS), strict=True))
    exposure, usable, sessions, incidents, observable = (Counter() for _ in range(5))
    selected = set(behaviors)
    for record in records:
        session = record.session
        local = session["localStartMs"]
        require(type(local) is int and 0 <= local < DAY_MS)
        for low, high in bounds:
            monitored = covered = 0
            seen = False
            for interval in session["intervals"]:
                share = clock_overlap(local + interval["startMs"], local + interval["endMs"], low, high)
                if interval["state"] != "deliberatePause":
                    monitored += share
                if interval["state"] == "usable":
                    covered += share
                    seen = seen or bool(share and selected.intersection(interval["observableBehaviors"]))
            exposure[low] += monitored
            usable[low] += covered
            sessions[low] += monitored > 0
            observable[low] += seen
        if any(record.class_exposure[code] for code in behaviors):
            for incident in matching_incidents(session, matching_detection_ids(session, selected)):
                clock = (local + incident["startMs"]) % DAY_MS
                incidents[TIME_OF_DAY[bisect_right(TIME_OF_DAY, clock) - 1]] += 1

    for row, (low, high) in zip(rows, bounds, strict=True):
        monitored = exposure[low]
        expected = {"fromHour": low // 3_600_000, "throughHour": high // 3_600_000, "monitoredMs": monitored,
                    "usableMs": usable[low], "sessions": sessions[low], "incidents": incidents[low],
                    "observableSessions": observable[low],
                    "coverage": usable[low] / monitored if monitored else None,
                    "incidentRate": incidents[low] / (monitored / 3_600_000) if observable[low] else None}
        require(set(row) == set(expected) and all(same_number(row[key], value) for key, value in expected.items()))


def versions_for(records):
    versions = []
    for record in records:
        value = record.session["versions"]
        if value not in versions:
            versions.append(value)
    return versions


def window_reason(kpis, label):
    if not kpis["sessions"]:
        return label + "NoSessions"
    if kpis["monitoredMs"] < 900_000:
        return label + "LowExposure"
    if kpis["usableMs"] * 10 < kpis["monitoredMs"] * 9:
        return label + "LowCoverage"
    return None


def validate_period_comparison(result, current, prior_bounds, records, prior_records, behaviors, validate_kpis):
    require(set(result) == {"prior", "currentVersions", "priorVersions", "findings"})
    prior = result["prior"]
    if prior_bounds is None:
        require(prior is None)
        previous = {}
        gate = "noPriorWindow"
    else:
        require(set(prior) == {"from", "through", "kpis"}
                and all(prior[key] == value for key, value in prior_bounds.items()))
        previous = prior["kpis"]
        validate_kpis(previous, prior_records, behaviors)
        gate = window_reason(current, "current") or window_reason(previous, "prior")
    current_versions, prior_versions = versions_for(records), versions_for(prior_records)
    require(result["currentVersions"] == current_versions and result["priorVersions"] == prior_versions)
    comparable = len(current_versions) == 1 and prior_versions == current_versions
    require([row["metric"] for row in result["findings"]] == list(FINDING_METRICS))
    for row in result["findings"]:
        metric = row["metric"]
        reason, delta, relative = gate, None, None
        if reason is None:
            if current[metric] is None or previous[metric] is None:
                reason = "unavailableValue"
            elif not comparable:
                reason = "versionsUnverified"
            else:
                delta = current[metric] - previous[metric]
                if previous[metric] != 0:
                    relative = delta / previous[metric]
        require(set(row) == {"metric", "reason", "absoluteChange", "relativeChange"}
                and row["reason"] == reason and same_number(row["absoluteChange"], delta)
                and same_number(row["relativeChange"], relative))
