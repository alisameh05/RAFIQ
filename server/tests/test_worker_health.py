import os
import subprocess
import sys
import time

import pytest


@pytest.mark.parametrize(("module", "name", "maximum_age"), (
    ("fixture.worker", "rafiq-fixture-worker.heartbeat", 20),
    ("fixture.mcp_pg_worker", "rafiq-mcp-worker.heartbeat", 25),
))
def test_health_check_reads_the_heartbeat_without_loading_the_worker(tmp_path, module, name, maximum_age):
    heartbeat = tmp_path / name

    def check():
        return subprocess.run(
            [sys.executable, "-X", "importtime", "-m", module, "--check-health"],
            env={**os.environ, "TMPDIR": str(tmp_path)}, capture_output=True, text=True, timeout=30,
        )

    assert check().returncode == 1

    heartbeat.touch()
    healthy = check()
    assert healthy.returncode == 0
    # These libraries take seconds to load on a busy machine, and Docker then stops the check.
    loaded = {line.rsplit("|", 1)[-1].strip() for line in healthy.stderr.splitlines()}
    assert not loaded & {"sqlalchemy", "pandas", "psycopg", "fixture.database"}

    stale = time.time() - maximum_age - 5
    os.utime(heartbeat, (stale, stale))
    assert check().returncode == 1
