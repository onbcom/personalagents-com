-- 0005 roles
--
-- Least-privilege database roles.
--
-- The point of this file is that a compromise of one component does not become a
-- compromise of the record. Specifically:
--
--   * app_user (the web application) can write claims but cannot APPROVE them, and
--     cannot alter the audit log or a captured source. An attacker with the web
--     process's credentials still cannot publish an unreviewed claim.
--   * hermes_worker (the Hermes job worker) can lease jobs and submit results, and
--     can read almost nothing else. It cannot see users, sessions, accounts, or
--     subscriber addresses. A compromised worker leaks nothing personal.
--   * publication_compiler (the publication compiler) is read-only over evidence.
--   * backup_reader (backup/inspection) can read but never write.
--
-- Passwords are NOT set here. Each role's password is set out-of-band by the
-- owner and supplied to the relevant component as a connection string. This file
-- is committed to a public repository and must never contain a credential.
--
-- Run this as the migration/owner role after 0001-0004.

-- Roles are created only if absent, so re-running the migration is safe.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_worker') THEN
    CREATE ROLE hermes_worker LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_compiler') THEN
    CREATE ROLE publication_compiler LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backup_reader') THEN
    CREATE ROLE backup_reader LOGIN;
  END IF;
END
$$;

-- Nobody gets anything by default, including via the implicit PUBLIC role.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO app_user, hermes_worker, publication_compiler, backup_reader;

-- ---------------------------------------------------------------------------
-- app_user — the Next.js application
-- ---------------------------------------------------------------------------

-- Auth.js needs full control of its own tables and nothing more.
GRANT SELECT, INSERT, UPDATE, DELETE ON users, accounts, sessions, verification_token TO app_user;
GRANT SELECT ON operator_allowlist TO app_user;

-- Evidence: the app may create and read, and may update review state.
GRANT SELECT, INSERT, UPDATE ON platforms TO app_user;
GRANT SELECT, INSERT ON sources TO app_user;          -- deliberately no UPDATE/DELETE:
                                                    -- a captured source is immutable.
GRANT SELECT, INSERT, UPDATE ON claims TO app_user;
GRANT SELECT, INSERT, UPDATE ON claim_conflicts TO app_user;

-- Append-only: INSERT only. No UPDATE, no DELETE, for any role.
GRANT SELECT, INSERT ON audit_log TO app_user;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO app_user;

GRANT SELECT, INSERT, UPDATE ON jobs TO app_user;
GRANT SELECT, INSERT ON job_inputs TO app_user;
GRANT SELECT, INSERT, UPDATE ON job_results TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO app_user;

GRANT SELECT, INSERT, UPDATE ON rubric_versions TO app_user;
GRANT SELECT, INSERT ON recommendation_sessions TO app_user;
GRANT SELECT, INSERT, UPDATE ON newsletter_subscribers TO app_user;
GRANT SELECT, INSERT, UPDATE ON consultation_requests TO app_user;
GRANT SELECT, INSERT, UPDATE ON email_sends TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limits TO app_user;

-- ---------------------------------------------------------------------------
-- hermes_worker — the Hermes job worker
-- ---------------------------------------------------------------------------
--
-- The worker's entire job is: find work, lease it, submit a result. It has no
-- reason to read a person's email address, and so it cannot. It also cannot
-- write to claims: a result is submitted as data and only becomes a claim after
-- the application validates it and a human reviews it.

GRANT SELECT, UPDATE ON jobs TO hermes_worker;
GRANT SELECT ON job_inputs TO hermes_worker;
GRANT SELECT, INSERT ON job_results TO hermes_worker;
GRANT SELECT ON platforms TO hermes_worker;
GRANT SELECT, INSERT ON audit_log TO hermes_worker;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO hermes_worker;

-- ---------------------------------------------------------------------------
-- publication_compiler — compiles public pages from approved claims
-- ---------------------------------------------------------------------------
--
-- Read-only over evidence. A publication bug cannot corrupt the record it reads.

GRANT SELECT ON platforms, claims, sources, claim_conflicts, rubric_versions TO publication_compiler;

-- ---------------------------------------------------------------------------
-- backup_reader — backups and inspection
-- ---------------------------------------------------------------------------

GRANT SELECT ON ALL TABLES IN SCHEMA public TO backup_reader;

-- ---------------------------------------------------------------------------
-- Future tables inherit the same posture
-- ---------------------------------------------------------------------------
--
-- Without this, a table added by a later migration would be invisible to
-- backup_reader and silently missing from backups.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO backup_reader;

-- No role may create objects in the public schema except the owner.
REVOKE CREATE ON SCHEMA public FROM app_user, hermes_worker, publication_compiler, backup_reader;
