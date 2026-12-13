"""Run the native R checks for the versioned analytics helpers."""

from pathlib import Path
import shutil
import subprocess

import pytest

SERVER = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_native_r_analytics_checks_pass():
    completed = subprocess.run(
        ["Rscript", "--vanilla", str(SERVER / "r" / "tests" / "run_tests.R")],
        cwd=SERVER, capture_output=True, text=True, timeout=60, check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert " 0 failed" in completed.stdout
