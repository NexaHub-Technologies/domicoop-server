-- ============================================================================
-- Guards: the database itself refuses to rewrite money history
--
-- The old protect_* triggers only watched Supabase's end-user roles, so they
-- did nothing on Neon. These watch everybody.
--
-- Also makes the domicoop_app role: the server's own login, which owns
-- nothing and cannot delete money records. It cannot sign in until the owner
-- gives it a password:
--   ALTER ROLE domicoop_app LOGIN PASSWORD '<generated>';
-- and DATABASE_URL is switched to it. Until then the server keeps working as
-- the owner, and the triggers below still apply.
--
-- Apply with the code that goes with it: a paid contribution can no longer be
-- set back to failed. Undo: drop the *_guard triggers and functions.
-- ============================================================================

-- ---- Who did it -----------------------------------------------------------

ALTER TABLE public.audit_log
  ADD COLUMN actor_kind text NOT NULL DEFAULT 'user' CHECK (actor_kind IN ('user','webhook','job','system'));

CREATE FUNCTION public.append_only_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  RAISE EXCEPTION '% is not allowed on %', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER audit_log_guard BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.append_only_guard();
CREATE TRIGGER bank_account_changes_guard BEFORE UPDATE OR DELETE ON public.bank_account_changes
  FOR EACH ROW EXECUTE FUNCTION public.append_only_guard();

-- ---- transactions ---------------------------------------------------------
-- What was paid never changes. A payment may be marked reversed, and linked
-- to its contribution or loan once.

CREATE FUNCTION public.transactions_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payments are never deleted'; END IF;
  IF (NEW.member_id, NEW.paystack_ref, NEW.amount, NEW.type, NEW.channel, NEW.created_at)
     IS DISTINCT FROM
     (OLD.member_id, OLD.paystack_ref, OLD.amount, OLD.type, OLD.channel, OLD.created_at)
     OR (OLD.contribution_id IS NOT NULL AND NEW.contribution_id IS DISTINCT FROM OLD.contribution_id)
     OR (OLD.loan_id IS NOT NULL AND NEW.loan_id IS DISTINCT FROM OLD.loan_id) THEN
    RAISE EXCEPTION 'a payment cannot be edited';
  END IF;
  IF NEW.status <> OLD.status AND NOT (OLD.status = 'success' AND NEW.status = 'reversed')
     AND OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'a payment cannot go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transactions_guard BEFORE UPDATE OR DELETE ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.transactions_guard();

-- ---- contributions --------------------------------------------------------

ALTER TABLE public.contributions DROP CONSTRAINT contributions_payment_status_check;
ALTER TABLE public.contributions ADD CONSTRAINT contributions_payment_status_check CHECK (
  payment_status = ANY (ARRAY['pending','success','failed','abandoned','reversed']));

CREATE FUNCTION public.contributions_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF OLD.payment_status NOT IN ('success','reversed') THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'paid contributions are never deleted'; END IF;
  IF (NEW.member_id, NEW.amount, NEW.month, NEW.year, NEW.transaction_ref,
      NEW.shares, NEW.social, NEW.savings, NEW.deposit)
     IS DISTINCT FROM
     (OLD.member_id, OLD.amount, OLD.month, OLD.year, OLD.transaction_ref,
      OLD.shares, OLD.social, OLD.savings, OLD.deposit) THEN
    RAISE EXCEPTION 'a paid contribution cannot be edited';
  END IF;
  IF NEW.payment_status <> OLD.payment_status AND NOT
     (OLD.payment_status = 'success' AND NEW.payment_status = 'reversed') THEN
    RAISE EXCEPTION 'a paid contribution cannot go from % to %', OLD.payment_status, NEW.payment_status;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER protect_contribution_columns ON public.contributions;
DROP FUNCTION public.protect_contribution_columns();
CREATE TRIGGER contributions_guard BEFORE UPDATE OR DELETE ON public.contributions
  FOR EACH ROW EXECUTE FUNCTION public.contributions_guard();

-- ---- loans ----------------------------------------------------------------
-- A loan moves in order, and its terms are fixed once it is approved.

CREATE FUNCTION public.loans_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('pending','under_review','rejected') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'an approved loan is never deleted';
  END IF;
  IF NEW.member_id <> OLD.member_id OR NEW.amount_requested <> OLD.amount_requested THEN
    RAISE EXCEPTION 'a loan''s member and requested amount cannot change';
  END IF;
  IF OLD.status NOT IN ('pending','under_review') AND
     (NEW.amount_approved, NEW.interest_rate, NEW.tenure_months, NEW.applicant_bank_account, NEW.applicant_bank_code)
     IS DISTINCT FROM
     (OLD.amount_approved, OLD.interest_rate, OLD.tenure_months, OLD.applicant_bank_account, OLD.applicant_bank_code) THEN
    RAISE EXCEPTION 'an approved loan''s terms and bank account cannot change';
  END IF;
  IF NEW.balance < 0 THEN RAISE EXCEPTION 'a loan balance cannot be below zero'; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending'             AND NEW.status IN ('under_review','approved','rejected'))
    OR (OLD.status = 'under_review'        AND NEW.status IN ('pending','approved','rejected'))
    OR (OLD.status = 'approved'            AND NEW.status IN ('disbursed','disbursement_failed'))
    OR (OLD.status = 'disbursement_failed' AND NEW.status IN ('approved','disbursed'))
    OR (OLD.status = 'disbursed'           AND NEW.status IN ('repaying','closed','approved'))
    OR (OLD.status = 'repaying'            AND NEW.status IN ('closed','disbursed'))
    OR (OLD.status = 'closed'              AND NEW.status IN ('repaying','disbursed') AND NEW.balance > 0)) THEN
    RAISE EXCEPTION 'a loan cannot go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER protect_loan_columns ON public.loans;
DROP FUNCTION public.protect_loan_columns();
CREATE TRIGGER loans_guard BEFORE UPDATE OR DELETE ON public.loans
  FOR EACH ROW EXECUTE FUNCTION public.loans_guard();

-- A signature is evidence.
CREATE FUNCTION public.loan_approvals_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM loans WHERE id = OLD.loan_id) THEN
    RETURN OLD;  -- going with a loan that was allowed to go
  END IF;
  RAISE EXCEPTION 'a signature cannot be changed or removed';
END $$;
CREATE TRIGGER loan_approvals_guard BEFORE UPDATE OR DELETE ON public.loan_approvals
  FOR EACH ROW EXECUTE FUNCTION public.loan_approvals_guard();

-- ---- profiles -------------------------------------------------------------

CREATE FUNCTION public.profiles_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN NEW; END IF;
  IF OLD.member_no IS NOT NULL AND NEW.member_no IS DISTINCT FROM OLD.member_no THEN
    RAISE EXCEPTION 'a member number cannot change';
  END IF;
  IF OLD.registration_fee_paid AND NOT NEW.registration_fee_paid AND OLD.member_no IS NOT NULL THEN
    RAISE EXCEPTION 'a member''s registration fee cannot be unset';
  END IF;
  -- Becoming active for the first time needs a paid or waived fee. Old
  -- members (a number, no fee on record) are already past this point.
  IF OLD.status <> 'active' AND NEW.status = 'active' AND OLD.member_no IS NULL
     AND NOT NEW.registration_fee_paid AND NEW.registration_fee_waived_at IS NULL THEN
    RAISE EXCEPTION 'the registration fee has not been paid or waived';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER protect_profile_columns ON public.profiles;
DROP FUNCTION public.protect_profile_columns();
CREATE TRIGGER profiles_guard BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.profiles_guard();

-- ---- events, requests, intents, dividends ---------------------------------

CREATE FUNCTION public.payment_events_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' OR NEW.payload <> OLD.payload OR NEW.event_type <> OLD.event_type
     OR NEW.provider_id <> OLD.provider_id THEN
    RAISE EXCEPTION 'a saved Paystack message cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_events_guard BEFORE UPDATE OR DELETE ON public.payment_events
  FOR EACH ROW EXECUTE FUNCTION public.payment_events_guard();

CREATE FUNCTION public.money_requests_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'requests are never deleted'; END IF;
  IF OLD.status <> 'pending' AND NEW.status <> OLD.status
     OR (NEW.kind, NEW.member_id, NEW.loan_id, NEW.amount_kobo, NEW.payload, NEW.reason, NEW.requested_by)
        IS DISTINCT FROM
        (OLD.kind, OLD.member_id, OLD.loan_id, OLD.amount_kobo, OLD.payload, OLD.reason, OLD.requested_by) THEN
    RAISE EXCEPTION 'a request cannot be changed after it is made';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER money_requests_guard BEFORE UPDATE OR DELETE ON public.money_requests
  FOR EACH ROW EXECUTE FUNCTION public.money_requests_guard();

CREATE FUNCTION public.payment_intents_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'expected payments are never deleted'; END IF;
  IF (NEW.reference, NEW.purpose, NEW.email, NEW.amount_kobo, NEW.loan_id, NEW.month, NEW.window_id)
     IS DISTINCT FROM
     (OLD.reference, OLD.purpose, OLD.email, OLD.amount_kobo, OLD.loan_id, OLD.month, OLD.window_id)
     OR (OLD.member_id IS NOT NULL AND NEW.member_id IS DISTINCT FROM OLD.member_id) THEN
    RAISE EXCEPTION 'an expected payment cannot be edited';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status IN ('paid','mismatch'))
    OR (OLD.status = 'paid' AND NEW.status IN ('used','mismatch'))) THEN
    RAISE EXCEPTION 'an expected payment cannot go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_intents_guard BEFORE UPDATE OR DELETE ON public.payment_intents
  FOR EACH ROW EXECUTE FUNCTION public.payment_intents_guard();

CREATE FUNCTION public.dividend_items_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP <> 'UPDATE' OR (NEW.run_id, NEW.member_id, NEW.base_kobo, NEW.amount_kobo)
     IS DISTINCT FROM (OLD.run_id, OLD.member_id, OLD.base_kobo, OLD.amount_kobo) THEN
    RAISE EXCEPTION 'a dividend list is frozen';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dividend_items_guard BEFORE UPDATE OR DELETE ON public.dividend_items
  FOR EACH ROW EXECUTE FUNCTION public.dividend_items_guard();

-- The frozen list must add up to the pool, to the kobo.
CREATE FUNCTION public.dividend_run_adds_up() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE total bigint; pool bigint;
BEGIN
  SELECT sum(amount_kobo) INTO total FROM dividend_items WHERE run_id = NEW.run_id;
  SELECT pool_kobo INTO pool FROM dividend_runs WHERE id = NEW.run_id;
  IF total <> pool THEN RAISE EXCEPTION 'dividend list adds up to %, not %', total, pool; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER dividend_run_adds_up AFTER INSERT ON public.dividend_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.dividend_run_adds_up();

-- TRUNCATE skips row triggers.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_log','transactions','contributions','loans','loan_approvals','payouts',
                           'payment_events','payment_intents','money_requests','dividend_items'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.append_only_guard()',
                   t || '_no_truncate', t);
  END LOOP;
END $$;

-- Never used, and misleading next to payment_events. Only if it is empty.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.payment_attempts) THEN DROP TABLE public.payment_attempts; END IF;
END $$;

-- ---- The server's own login ------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'domicoop_app') THEN
    CREATE ROLE domicoop_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO domicoop_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO domicoop_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO domicoop_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO domicoop_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO domicoop_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO domicoop_app;

REVOKE DELETE ON public.transactions, public.contributions, public.audit_log, public.payment_events,
  public.payment_intents, public.payment_cases, public.payouts, public.money_requests,
  public.dividend_runs, public.dividend_items, public.dividends, public.bank_account_changes,
  public.loan_approvals, public.loans, public.profiles FROM domicoop_app;
REVOKE UPDATE ON public.audit_log, public.bank_account_changes, public.loan_approvals FROM domicoop_app;
-- The ledger is written only through ledger_post().
REVOKE INSERT, UPDATE, DELETE ON public.ledger_entries, public.ledger_lines FROM domicoop_app;
REVOKE UPDATE, DELETE ON public.ledger_accounts FROM domicoop_app;
REVOKE INSERT, UPDATE, DELETE ON public.schema_migrations FROM domicoop_app;

-- Row-level security is on everywhere with no policies, which shuts out every
-- role but the owner. Let the server's role through.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity LOOP
    EXECUTE format('CREATE POLICY app_access ON public.%I TO domicoop_app USING (true) WITH CHECK (true)', r.relname);
  END LOOP;
END $$;

-- Sign-in tables belong to Neon Auth, so granting on them may be refused.
DO $$
BEGIN
  GRANT USAGE ON SCHEMA neon_auth TO domicoop_app;
  GRANT SELECT, UPDATE, DELETE ON ALL TABLES IN SCHEMA neon_auth TO domicoop_app;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'neon_auth grants were refused (%); grant them before switching DATABASE_URL', SQLERRM;
END $$;
