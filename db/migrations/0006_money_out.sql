-- ============================================================================
-- Payments out: payouts, two-person requests, dividends, and who may do what
--
-- payouts            written BEFORE Paystack is told to send, with its own
--                    reference, so nothing can be sent twice
-- money_requests     one person asks, a different person approves
-- dividend_runs      a frozen list whose total must add up
-- money_confirmations  "password entered again" passes, valid for 5 minutes
--
-- Also: one open loan per member, one signature per person, bank-account
-- waiting time, member numbers from a sequence.
--
-- Apply before deploying the code that uses it. Older code keeps working.
-- Undo: drop the new tables, columns, indexes and sequence, and restore
-- generate_member_number() from 0001.
-- ============================================================================

CREATE TABLE public.money_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN (
                 'manual_payment','place_payment','refund','refund_payer','withdrawal','bank_override',
                 'fee_waiver','reverse_payment','write_off','correction','close_year')),
  member_id    uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  loan_id      uuid REFERENCES public.loans(id) ON DELETE RESTRICT,
  amount_kobo  bigint CHECK (amount_kobo > 0),
  payload      jsonb NOT NULL DEFAULT '{}',
  reason       text NOT NULL CHECK (length(trim(reason)) >= 5),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid,
  decided_at   timestamptz,
  result       jsonb,
  CONSTRAINT money_requests_two_people CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CONSTRAINT money_requests_decided CHECK ((status = 'pending') = (decided_by IS NULL))
);
CREATE INDEX money_requests_pending_idx ON public.money_requests (requested_at) WHERE status = 'pending';

CREATE TABLE public.dividend_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  year         integer NOT NULL,
  pool_kobo    bigint NOT NULL CHECK (pool_kobo > 0),
  base_kobo    bigint NOT NULL CHECK (base_kobo > 0),
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','cancelled')),
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  secretary_id uuid,
  president_id uuid,
  approved_at  timestamptz,
  CONSTRAINT dividend_runs_two_people CHECK (secretary_id IS NULL OR president_id IS NULL OR secretary_id <> president_id),
  CONSTRAINT dividend_runs_signed CHECK (status <> 'approved' OR (secretary_id IS NOT NULL AND president_id IS NOT NULL))
);
CREATE UNIQUE INDEX dividend_runs_one_per_year ON public.dividend_runs (year) WHERE status <> 'cancelled';

CREATE TABLE public.dividend_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES public.dividend_runs(id) ON DELETE RESTRICT,
  member_id   uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  base_kobo   bigint NOT NULL CHECK (base_kobo > 0),
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0),
  dividend_id uuid REFERENCES public.dividends(id) ON DELETE RESTRICT,
  UNIQUE (run_id, member_id)
);

CREATE TABLE public.payouts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference        text NOT NULL UNIQUE CHECK (reference ~ '^[a-z0-9_-]{16,50}$'),
  purpose          text NOT NULL CHECK (purpose IN ('loan','dividend','refund','withdrawal')),
  member_id        uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  loan_id          uuid REFERENCES public.loans(id) ON DELETE RESTRICT,
  dividend_item_id uuid REFERENCES public.dividend_items(id) ON DELETE RESTRICT,
  request_id       uuid REFERENCES public.money_requests(id) ON DELETE RESTRICT,
  amount_kobo      bigint NOT NULL CHECK (amount_kobo > 0),
  account_name     text NOT NULL,
  bank_name        text,
  bank_account     text NOT NULL,
  bank_code        text NOT NULL,
  status           text NOT NULL DEFAULT 'created'
                     CHECK (status IN ('created','sending','otp','sent','unknown','done','failed','reversed')),
  recipient_code   text,
  transfer_code    text,
  fee_kobo         bigint NOT NULL DEFAULT 0 CHECK (fee_kobo >= 0),
  requested_by     uuid NOT NULL,
  approved_by      uuid,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  sending_at       timestamptz,
  done_at          timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payouts_two_people CHECK (approved_by IS NULL OR approved_by <> requested_by),
  CONSTRAINT payouts_purpose CHECK (
    (purpose = 'loan' AND loan_id IS NOT NULL AND dividend_item_id IS NULL AND request_id IS NULL) OR
    (purpose = 'dividend' AND dividend_item_id IS NOT NULL AND loan_id IS NULL AND request_id IS NULL) OR
    (purpose IN ('refund','withdrawal') AND request_id IS NOT NULL AND approved_by IS NOT NULL
       AND loan_id IS NULL AND dividend_item_id IS NULL))
);
-- At most one payout that is moving or finished for each thing being paid.
CREATE UNIQUE INDEX payouts_one_live_per_loan ON public.payouts (loan_id)
  WHERE loan_id IS NOT NULL AND status NOT IN ('failed','reversed');
CREATE UNIQUE INDEX payouts_one_live_per_dividend ON public.payouts (dividend_item_id)
  WHERE dividend_item_id IS NOT NULL AND status NOT IN ('failed','reversed');
CREATE UNIQUE INDEX payouts_one_live_per_request ON public.payouts (request_id)
  WHERE request_id IS NOT NULL AND status NOT IN ('failed','reversed');
CREATE INDEX payouts_moving_idx ON public.payouts (updated_at) WHERE status IN ('created','sending','otp','sent','unknown');

-- A payout can only move forward, and what it pays can never change.
CREATE FUNCTION public.payouts_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payouts are never deleted'; END IF;
  IF (NEW.reference, NEW.purpose, NEW.member_id, NEW.loan_id, NEW.dividend_item_id, NEW.request_id,
      NEW.amount_kobo, NEW.bank_account, NEW.bank_code, NEW.requested_by, NEW.approved_by)
     IS DISTINCT FROM
     (OLD.reference, OLD.purpose, OLD.member_id, OLD.loan_id, OLD.dividend_item_id, OLD.request_id,
      OLD.amount_kobo, OLD.bank_account, OLD.bank_code, OLD.requested_by, OLD.approved_by) THEN
    RAISE EXCEPTION 'a payout''s amount, person, account and reference cannot change';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'created' AND NEW.status IN ('sending','failed'))
    OR (OLD.status = 'sending' AND NEW.status IN ('otp','sent','unknown','done','failed'))
    OR (OLD.status = 'otp'     AND NEW.status IN ('sent','unknown','done','failed','reversed'))
    OR (OLD.status = 'sent'    AND NEW.status IN ('done','failed','reversed'))
    OR (OLD.status = 'unknown' AND NEW.status IN ('otp','sent','done','failed','reversed'))
    OR (OLD.status = 'done'    AND NEW.status = 'reversed')) THEN
    RAISE EXCEPTION 'a payout cannot go from % to %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER payouts_guard BEFORE UPDATE OR DELETE ON public.payouts
  FOR EACH ROW EXECUTE FUNCTION public.payouts_guard();

CREATE TABLE public.money_confirmations (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

-- ---- Loans ----------------------------------------------------------------

ALTER TABLE public.loans
  ADD COLUMN applicant_bank_code text,
  ADD COLUMN bank_override_by uuid REFERENCES public.money_requests(id);
COMMENT ON COLUMN public.loans.applicant_bank_code IS 'Bank code of the account on the signed form. Payouts go to this account, not to whatever the profile says later.';

CREATE UNIQUE INDEX loans_one_open_per_member ON public.loans (member_id)
  WHERE status IN ('pending','under_review','approved','disbursed','repaying','disbursement_failed');

-- Two signatures means two people, not two offices held one after the other.
ALTER TABLE public.loan_approvals
  ADD CONSTRAINT loan_approvals_one_per_person UNIQUE (loan_id, officer_id, action);

-- ---- Admins ---------------------------------------------------------------

ALTER TABLE public.admin_profiles
  ADD COLUMN office_assigned_at timestamptz,
  ADD COLUMN created_by uuid;

-- Only a super admin can manage admins now, so there must be one.
UPDATE public.admin_profiles SET is_super_admin = true
 WHERE id = (SELECT id FROM public.admin_profiles ORDER BY created_at LIMIT 1)
   AND NOT EXISTS (SELECT 1 FROM public.admin_profiles WHERE is_super_admin);

-- ---- Members --------------------------------------------------------------

ALTER TABLE public.profiles
  ADD COLUMN bank_usable_from timestamptz,
  ADD COLUMN registration_fee_waived_at timestamptz;
COMMENT ON COLUMN public.profiles.bank_usable_from IS 'After a bank-account change, payouts wait until this time.';

CREATE TABLE public.bank_account_changes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id       uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  old_bank_name   text,
  old_bank_account text,
  old_bank_code   text,
  new_bank_name   text,
  new_bank_account text,
  new_bank_code   text,
  changed_by      uuid NOT NULL,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  usable_from     timestamptz NOT NULL
);
CREATE INDEX bank_account_changes_member_idx ON public.bank_account_changes (member_id);

-- Member numbers came from "highest + 1". One long number in the column
-- overflowed it and blocked every later approval.
CREATE SEQUENCE public.member_no_seq;
SELECT setval('public.member_no_seq', coalesce((
  SELECT max(substring(member_no FROM '^DOMICOO?P-([0-9]{1,9})$')::bigint) FROM public.profiles
   WHERE member_no ~ '^DOMICOO?P-[0-9]{1,9}$'), 0) + 1, false);

CREATE OR REPLACE FUNCTION public.generate_member_number() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE candidate text;
BEGIN
  IF NEW.status = 'active' AND NEW.member_no IS NULL AND OLD.status IS DISTINCT FROM NEW.status THEN
    LOOP
      candidate := 'DOMICOP-' || lpad(nextval('public.member_no_seq')::text, 4, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.profiles WHERE member_no = candidate);
    END LOOP;
    NEW.member_no := candidate;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE public.payouts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.money_requests       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dividend_runs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dividend_items       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.money_confirmations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_account_changes ENABLE ROW LEVEL SECURITY;
