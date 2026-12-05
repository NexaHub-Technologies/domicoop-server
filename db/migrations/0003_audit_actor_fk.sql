-- ============================================================================
-- Let the audit log record admin actors
--
-- audit_log.actor_id referenced profiles(id), but admins live in
-- admin_profiles. Every audit row written for an admin action broke the
-- constraint and was lost (src/utils/audit.ts logs the failure and carries on).
--
-- The actor can be a row in either table, so no single foreign key to them
-- fits. Drop it, as announcements.author_id did for the same reason. The
-- column stays a nullable uuid, and an entry now keeps its actor's id after
-- that account is deleted.
--
-- Safe to run before or after a deploy: no code change goes with it.
-- ============================================================================

ALTER TABLE public.audit_log
  DROP CONSTRAINT IF EXISTS audit_log_actor_id_fkey;
