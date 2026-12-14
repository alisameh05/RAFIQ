import json
from pathlib import Path
import sqlite3
from uuid import uuid4

import pytest

from fixture.benchmark_publication import (
    BenchmarkReadError, benchmark_fingerprint, read_benchmark, report_benchmark,
)

from test_mcp_local import Browser, local, published_export_report, report_result  # noqa: F401


def test_benchmark_is_private_and_exact_release_matches_current(local):
    anonymous = Browser(local)
    assert anonymous.request("/api/v1/analysis/benchmark").status == 401
    driver = Browser(local)
    driver.sign_in("driver-a")
    response = driver.request("/api/v1/analysis/benchmark")
    assert "no-store" in response.headers["Cache-Control"]
    current = json.load(response)
    assert current["state"] == "approved"
    release = current["result"]["releaseId"]
    assert release == "synthetic-controlled-release-v1"
    assert json.load(driver.request(f"/api/v1/analysis/benchmark?releaseId={release}")) == current
    assert json.load(driver.request("/api/v1/analysis/benchmark?releaseId=other")) == {"state": "missing"}
    assert current["result"]["classes"][0]["precision"]["value"] == 0.9


def test_mismatched_delay_is_never_published(local, monkeypatch):
    read_text = Path.read_text

    def mismatched_delay(path, *args, **kwargs):
        value = read_text(path, *args, **kwargs)
        if path.name == "mcp_synthetic_benchmark.json":
            result = json.loads(value)
            result["warningDelayP95Ms"]["value"] = 2
            return json.dumps(result)
        if path.name == "benchmark_releases.json":
            index = json.loads(value)
            artifact = json.loads(mismatched_delay(path.with_name("mcp_synthetic_benchmark.json"), *args, **kwargs))
            index["releases"][index["current"]]["digest"] = benchmark_fingerprint(artifact)
            return json.dumps(index)
        return value

    monkeypatch.setattr(Path, "read_text", mismatched_delay)
    driver = Browser(local)
    driver.sign_in("driver-a")
    response = driver.request("/api/v1/analysis/benchmark")
    assert response.status == 503
    assert "result" not in json.load(response)


@pytest.mark.parametrize("state", ["pending", "withheld", "missing"])
def test_nonapproved_release_hides_aggregates_and_blocks_report_authoring(local, monkeypatch, state):
    read_text = Path.read_text

    def nonapproved(path, *args, **kwargs):
        value = read_text(path, *args, **kwargs)
        if path.name != "benchmark_releases.json":
            return value
        index = json.loads(value)
        if state == "missing":
            index["releases"].pop(index["current"])
        else:
            index["releases"][index["current"]] = {"state": state}
        return json.dumps(index)

    monkeypatch.setattr(Path, "read_text", nonapproved)
    driver = Browser(local)
    driver.sign_in("driver-a")
    assert json.load(driver.request("/api/v1/analysis/benchmark")) == {"state": state}
    access = driver.approve("reports:author")["access_token"]
    arguments = {"requestId": str(uuid4()), "kind": "personalTrend",
                 "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []}}
    assert report_result(driver, access, "start_report", arguments)["code"] == "notReady"


def test_hosted_release_gate_excludes_fixture_even_with_an_exact_reference():
    reference = "synthetic-controlled-release-v1"
    assert read_benchmark(local_mode=False) == {"state": "pending"}
    assert read_benchmark(local_mode=False, release_id=reference) == {"state": "missing"}
    assert report_benchmark(local_mode=False, release_id=reference) is None


def test_report_reader_and_d16_share_the_frozen_approved_release(local, tmp_path):
    owner, report = published_export_report(local, tmp_path / "mcp.sqlite3", {
        "requestId": str(uuid4()), "kind": "personalTrend",
        "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []},
    })
    snapshot = json.load(owner.request(report))
    reference = snapshot["benchmark"]["releaseId"]
    approval = json.load(owner.request("/api/v1/analysis/benchmark?releaseId=" + reference))
    assert approval == {"state": "approved", "result": snapshot["benchmark"]}
    link = f"/account/benchmark?releaseId={reference}&reportId={snapshot['reportId']}"
    assert reference in owner.request(link).read().decode()
    other = Browser(local)
    other.sign_in("driver-b")
    assert other.request(link).status == 404


def test_preexisting_report_keeps_its_frozen_snapshot_and_resolves_the_benchmark(local, tmp_path):
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database, {
        "requestId": str(uuid4()), "kind": "personalTrend",
        "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []},
    })
    snapshot = json.load(owner.request(report))
    reference = snapshot["benchmark"]["releaseId"]
    for field in ("releaseId", "scope", "sample", "sampleUnit"):
        snapshot["benchmark"].pop(field)
    snapshot["benchmark"]["versions"].pop("runtime")
    with sqlite3.connect(database) as db:
        job_id, saved_plan = db.execute("SELECT id, plan FROM report_jobs").fetchone()
        plan = json.loads(saved_plan)
        plan["benchmark"] = snapshot["benchmark"]
        db.execute("UPDATE report_jobs SET plan = ? WHERE id = ?", (json.dumps(plan), job_id))
        db.execute("UPDATE report_snapshots SET snapshot = ?, fingerprint = ? WHERE job_id = ?",
                   (json.dumps(snapshot, sort_keys=True, separators=(",", ":")), benchmark_fingerprint(snapshot), job_id))

    assert json.load(owner.request(report)) == snapshot
    html = owner.request(report.replace("/api/v1", "/account")).read().decode()
    assert reference in html
    assert owner.request(f"/account/benchmark?releaseId={reference}&reportId={snapshot['reportId']}").status == 200


def test_withdrawing_release_after_publication_blocks_report_review_and_d16(local, tmp_path, monkeypatch):
    owner, report = published_export_report(local, tmp_path / "mcp.sqlite3", {
        "requestId": str(uuid4()), "kind": "personalTrend",
        "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []},
    })
    snapshot = json.load(owner.request(report))
    reference = snapshot["benchmark"]["releaseId"]
    read_text = Path.read_text

    def withdrawn(path, *args, **kwargs):
        value = read_text(path, *args, **kwargs)
        if path.name != "benchmark_releases.json":
            return value
        index = json.loads(value)
        index["releases"][reference] = {"state": "withdrawn"}
        return json.dumps(index)

    monkeypatch.setattr(Path, "read_text", withdrawn)
    assert json.load(owner.request("/api/v1/analysis/benchmark")) == {"state": "withheld"}
    assert json.load(owner.request("/api/v1/analysis/benchmark?releaseId=" + reference)) == {"state": "withheld"}
    assert owner.request(report).status == 503
    assert owner.request(f"/account/benchmark?releaseId={reference}&reportId={snapshot['reportId']}").status == 503


def test_hosted_registry_publishes_non_synthetic_release_and_blocks_synthetic(tmp_path):
    artifact = json.loads((Path(__file__).resolve().parents[1] / "fixture/mcp_synthetic_benchmark.json").read_text(encoding="utf-8"))
    artifact["releaseId"] = "rafiq-heldout-rc1"
    artifact["datasetVersion"] = "rafiq-heldout-v1"
    artifact["scope"] = "Controlled stationary held-out benchmark"
    (tmp_path / "rafiq-heldout-rc1.json").write_text(json.dumps(artifact), encoding="utf-8")
    registry = tmp_path / "releases.json"
    registry.write_text(json.dumps({
        "current": "rafiq-heldout-rc1",
        "releases": {
            "rafiq-heldout-rc1": {
                "state": "approved",
                "artifact": "rafiq-heldout-rc1.json",
                "digest": benchmark_fingerprint(artifact),
            }
        },
    }), encoding="utf-8")

    assert read_benchmark(local_mode=False, registry_path=registry) == {"state": "approved", "result": artifact}
    assert read_benchmark(local_mode=False, release_id="synthetic-controlled-release-v1", registry_path=registry) == {
        "state": "missing",
    }
    assert report_benchmark(local_mode=False, release_id="rafiq-heldout-rc1", registry_path=registry) == artifact


def held_out_registry(root, release_id="rafiq-heldout-local-1"):
    source = Path(__file__).parents[1] / "fixture" / "mcp_synthetic_benchmark.json"
    artifact = {**json.loads(source.read_text(encoding="utf-8")), "releaseId": release_id,
                "datasetVersion": "rafiq-heldout-v1", "scope": "Controlled stationary held-out benchmark"}
    (root / f"{release_id}.json").write_text(json.dumps(artifact), encoding="utf-8")
    registry = root / "releases.json"
    registry.write_text(json.dumps({"current": release_id, "releases": {release_id: {
        "state": "approved", "artifact": f"{release_id}.json", "digest": benchmark_fingerprint(artifact),
    }}}), encoding="utf-8")
    return registry, artifact


def test_local_live_serves_the_labeled_controlled_release_by_default(monkeypatch):
    monkeypatch.setenv("RAFIQ_MODE", "local-live")
    monkeypatch.delenv("RAFIQ_BENCHMARK_REGISTRY", raising=False)
    current = read_benchmark()
    assert current["state"] == "approved"
    assert current["result"]["releaseId"] == "synthetic-controlled-release-v1"
    assert current["result"]["datasetVersion"] == "synthetic-controlled-v1"
    assert current["result"]["scope"].startswith("Synthetic ")
    assert read_benchmark(release_id="synthetic-controlled-release-v1") == current
    assert report_benchmark() == current["result"]


def test_local_live_registry_replaces_the_bundled_release(monkeypatch, tmp_path):
    registry, artifact = held_out_registry(tmp_path)
    monkeypatch.setenv("RAFIQ_MODE", "local-live")
    monkeypatch.setenv("RAFIQ_BENCHMARK_REGISTRY", str(registry))
    assert read_benchmark() == {"state": "approved", "result": artifact}
    assert read_benchmark(release_id="synthetic-controlled-release-v1") == {"state": "missing"}


def test_local_live_does_not_hide_a_broken_registry_behind_the_bundled_release(monkeypatch, tmp_path):
    monkeypatch.setenv("RAFIQ_MODE", "local-live")
    monkeypatch.setenv("RAFIQ_BENCHMARK_REGISTRY", str(tmp_path / "absent.json"))
    with pytest.raises(BenchmarkReadError):
        read_benchmark()


@pytest.mark.parametrize("mode", ["hosted-validation", "production"])
def test_hosted_modes_still_reject_the_synthetic_release(monkeypatch, mode):
    bundled = Path(__file__).parents[1] / "fixture" / "benchmark_releases.json"
    monkeypatch.setenv("RAFIQ_MODE", mode)
    monkeypatch.delenv("RAFIQ_BENCHMARK_REGISTRY", raising=False)
    assert read_benchmark() == {"state": "pending"}
    monkeypatch.setenv("RAFIQ_BENCHMARK_REGISTRY", str(bundled))
    assert read_benchmark(release_id="synthetic-controlled-release-v1") == {"state": "missing"}
    assert report_benchmark() is None
    with pytest.raises(BenchmarkReadError):
        read_benchmark()
