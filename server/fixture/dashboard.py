"""Owner-scoped Dashboard references; the session analytics read owns result validation."""

from sqlalchemy import text

from fixture.analytics import analytics_status
from fixture.analytics_jobs import authority_revision, read_analysis
from fixture.data_lifecycle import session_eligibility
from fixture.sessions import SessionProblem, session_response


def dashboard(connection, owner, *, durable_jobs: bool) -> dict:
    # Use the sessions ordering index and shortlist records with evidence. The
    # current job takes precedence over a legacy result, just as it does on detail.
    job_candidate = """
        OR EXISTS (
            SELECT 1 FROM rafiq_fixture.session_analysis_jobs AS job
            WHERE job.session_id = s.id AND job.driver_id = s.driver_id
              AND job.authority_revision = :authority
              AND job.source_finalization = s.finalization_fingerprint
              AND job.state IN ('queued', 'processing', 'ready')
        )
    """ if durable_jobs else ""
    params = {"owner": owner}
    if durable_jobs:
        params["authority"] = authority_revision(connection)
    query = text(f"""
        SELECT s.id, s.started_at, s.ended_at, s.state, s.analytics_state,
               s.last_durable_observation_ms, s.versions, s.finalization_kind
        FROM rafiq_fixture.sessions AS s
        WHERE s.driver_id = :owner AND {session_eligibility("s")}
          AND (s.state = 'syncing' OR (s.state = 'ended' AND (
               EXISTS (SELECT 1 FROM rafiq_fixture.analytics_results AS result
                       WHERE result.session_id = s.id AND result.driver_id = s.driver_id)
               {job_candidate}
          )))
        ORDER BY s.started_at DESC, s.id DESC
    """)
    latest_ready = newest_pending = None
    read = read_analysis if durable_jobs else analytics_status
    with connection.execute(query.execution_options(yield_per=16), params) as candidates:
        for row in candidates.mappings():
            if row.state == "syncing":
                state = "pending"
            else:
                try:
                    analytics = read(connection, owner, row.id)
                    state = "ready" if analytics.get("previousResult") else analytics["state"]
                except SessionProblem as error:
                    # A source may reach its retention boundary during selection.
                    if error.status != 404:
                        raise
                    continue
            if state == "ready":
                latest_ready = {**session_response(row), "analyticsState": state}
                break
            if state == "pending" and newest_pending is None:
                newest_pending = {**session_response(row), "analyticsState": state}

    if latest_ready:
        state = "ready"
    elif newest_pending:
        state = "pending"
    else:
        has_sessions = connection.execute(text(f"""
            SELECT EXISTS (SELECT 1 FROM rafiq_fixture.sessions
                           WHERE driver_id = :owner AND {session_eligibility()})
        """), {"owner": owner}).scalar_one()
        state = "unavailable" if has_sessions else "empty"
    return {"latestReady": latest_ready, "newestPending": newest_pending, "state": state}
