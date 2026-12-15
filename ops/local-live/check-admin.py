"""Run through the local-live API container. Print no account or connection details."""

import os
import sys

import httpx

from fixture.database import ADMIN_TELEMETRY_SCHEMA_REVISIONS, engine_for, schema_revision


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def check_database(role):
    with engine_for(role).connect() as connection:
        connection.exec_driver_sql("SET TRANSACTION READ ONLY")
        require(schema_revision(connection, role) in ADMIN_TELEMETRY_SCHEMA_REVISIONS,
                f"Check the {role} role and local-live migrations.")
        if role == "admin_auth":
            states = connection.exec_driver_sql("""
                SELECT state FROM rafiq_fixture.admin_principals
                WHERE role = 'owner' AND state <> 'revoked'
            """).scalars().all()
            if not states:
                print("No Owner provisioned. See docs/LOCAL_LIVE.md section 9.")
            elif "active" in states:
                print("Active Owner present. Sign in at /admin.")
            else:
                print("Owner exists. Check enrollment or recovery at /admin.")


def check_http():
    origin = "http://127.0.0.1:8000"
    with httpx.Client(base_url=origin, trust_env=False, timeout=10) as client:
        for route in ("entry", "session", "health", "staff", "audit"):
            require(client.get("/api/v1/admin/" + route).status_code == 401,
                    f"Expected a signed-out challenge for admin/{route}.")
    print("Admin database roles and signed-out challenges passed.")


if __name__ == "__main__":
    require(os.getenv("RAFIQ_MODE") == "local-live", "Use the local-live API container.")
    require(len(os.getenv("RAFIQ_ADMIN_MFA_KEY", "").strip()) >= 32, "Check RAFIQ_ADMIN_MFA_KEY.")
    for role in ("admin_auth", "admin_support", "admin_metrics"):
        try:
            check_database(role)
        except Exception:
            sys.exit(f"Cannot verify {role}. Check its database connection and grants.")
    check_http()
