import unittest

from fixture.database import database_role, database_url


class DatabaseConfigurationTests(unittest.TestCase):
    def test_hosted_database_requires_hostname_verified_tls(self):
        valid = "postgresql+psycopg://test:synthetic@db.example/fixture?sslmode=verify-full&sslrootcert=system"
        self.assertEqual(database_url("hosted-validation", valid).query["sslmode"], "verify-full")
        for value in (
            "postgresql+psycopg://test:synthetic@db.example/fixture",
            "postgresql+psycopg://test:synthetic@db.example/fixture?sslmode=require&sslrootcert=system",
            "postgresql+psycopg://test:synthetic@db.example/fixture?sslmode=verify-full",
            "postgresql://test:synthetic@db.example/fixture?sslmode=verify-full&sslrootcert=system",
        ):
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                database_url("hosted-validation", value)

    def test_local_mode_preserves_fixture_configuration(self):
        local = "postgresql+psycopg://test:synthetic@db/fixture"
        self.assertEqual(database_url("local-fixture", local).host, "db")
        with self.assertRaises(RuntimeError):
            database_url(None, local)

    def test_modes_use_distinct_expected_database_principals(self):
        self.assertEqual(database_role("local-fixture", "api"), "rafiq_api")
        self.assertEqual(database_role("hosted-validation", "api"), "rafiq_validation_api")
        self.assertEqual(database_role("hosted-validation", "worker"), "rafiq_validation_worker")
        self.assertEqual(database_role("hosted-validation", "migrate"), "rafiq_validation_migration")
        self.assertEqual(database_role("local-live", "api"), "rafiq_local_api")
        self.assertEqual(database_role("local-live", "worker"), "rafiq_local_worker")
        self.assertEqual(database_role("local-live", "migrate"), "rafiq_local_migration")
        self.assertEqual(database_role("local-live", "callback"), "rafiq_local_callback")
        self.assertEqual(database_role("local-live", "admin_auth"), "rafiq_local_admin_auth")
        self.assertEqual(database_role("local-live", "admin_support"), "rafiq_local_admin_support")
        self.assertEqual(database_role("local-live", "admin_metrics"), "rafiq_local_admin_metrics")
        with self.assertRaises(RuntimeError):
            database_role("hosted-validation", "admin")
        with self.assertRaises(RuntimeError):
            database_role("local-live", "admin")

    def test_local_live_database_requires_tls_and_valid_root_cert_when_verified(self):
        for valid in (
            "postgresql+psycopg://rafiq_local_api.proj:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=require",
            "postgresql+psycopg://rafiq_local_api.proj:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=system",
            "postgresql+psycopg://rafiq_local_api.proj:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-ca&sslrootcert=/certs/prod-ca-2021.crt",
        ):
            with self.subTest(valid=valid):
                self.assertIn(database_url("local-live", valid).query["sslmode"], ("require", "verify-ca", "verify-full"))
        for invalid in (
            "postgresql+psycopg://rafiq_local_api:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres",
            "postgresql+psycopg://rafiq_local_api:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=disable",
            "postgresql+psycopg://rafiq_local_api:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=prefer",
            "postgresql+psycopg://rafiq_local_api:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-full",
            "postgresql+psycopg://rafiq_local_api:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-ca",
            "postgresql://rafiq_local_api:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=require",
            "postgresql+psycopg://rafiq_local_api:secret@/postgres?sslmode=require",
        ):
            with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                database_url("local-live", invalid)


if __name__ == "__main__":
    unittest.main()
