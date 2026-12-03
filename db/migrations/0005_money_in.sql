-- ============================================================================
-- Payments in: rules, expected payments, and everything Paystack tells us
--
-- money_settings   one row of rules the cooperative can change
-- payment_intents  written BEFORE checkout: who is paying, for what, how much.
--                  The server makes the reference; the app never does.
-- payment_events   every Paystack webhook, saved before it is acted on
-- payment_cases    money a person has to look at (unmatched, disputed, ...)
--
-- New tables only. Apply before deploying the code that uses them.
-- Undo: drop the four tables. Nothing older refers to them.
-- ============================================================================

-- The database owner (a person, never the server) may set
-- `domicoop.maintenance` to 'on' inside a transaction to clean up test data.
-- session_user, not current_user: a SECURITY DEFINER function must not help.
CREATE FUNCTION public.money_maintenance() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('domicoop.maintenance', true), '') = 'on'
     AND session_user <> 'domicoop_app'
$$;

CREATE TABLE public.money_settings (
  id                          boolean PRIMARY KEY DEFAULT true CHECK (id),
  loan_interest_rate          numeric(5,2)  NOT NULL DEFAULT 10       CHECK (loan_interest_rate BETWEEN 0 AND 100),
  loan_min_amount             numeric(12,2) NOT NULL DEFAULT 50000    CHECK (loan_min_amount > 0),
  loan_max_amount             numeric(12,2) NOT NULL DEFAULT 10000000,
  loan_savings_multiple       numeric(6,2)                            CHECK (loan_savings_multiple > 0),
  loan_min_months             integer       NOT NULL DEFAULT 3        CHECK (loan_min_months >= 0),
  split_basis                 text          NOT NULL DEFAULT 'month'  CHECK (split_basis IN ('month','payment')),
  allow_pending_contributions boolean       NOT NULL DEFAULT false,
  payer_must_not_sign         boolean       NOT NULL DEFAULT true,
  bank_wait_hours             integer       NOT NULL DEFAULT 72       CHECK (bank_wait_hours >= 0),
  office_wait_hours           integer       NOT NULL DEFAULT 24       CHECK (office_wait_hours >= 0),
  payouts_enabled             boolean       NOT NULL DEFAULT true,
  payouts_stopped_reason      text,
  dividends_enabled           boolean       NOT NULL DEFAULT false,
  manual_settlement           boolean       NOT NULL DEFAULT false,
  ledger_reads                boolean       NOT NULL DEFAULT false,
  updated_by                  uuid,
  updated_at                  timestamptz   NOT NULL DEFAULT now(),
  CHECK (loan_max_amount >= loan_min_amount)
);
INSERT INTO public.money_settings DEFAULT VALUES;
COMMENT ON TABLE public.money_settings IS 'One row: the money rules. Changed by a super admin through PATCH /v1/money/settings.';

CREATE TABLE public.payment_intents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference      text NOT NULL UNIQUE CHECK (reference ~ '^[A-Za-z0-9_.=-]{8,64}$'),
  purpose        text NOT NULL CHECK (purpose IN ('contribution','loan_repayment','registration')),
  member_id      uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  email          text NOT NULL,
  amount_kobo    bigint NOT NULL CHECK (amount_kobo > 0),
  loan_id        uuid REFERENCES public.loans(id) ON DELETE RESTRICT,
  month          text CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  window_id      uuid REFERENCES public.registration_windows(id) ON DELETE RESTRICT,
  details        jsonb NOT NULL DEFAULT '{}',
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','used','mismatch')),
  paid_at        timestamptz,
  expires_at     timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (purpose = 'registration' OR member_id IS NOT NULL),
  CHECK ((purpose = 'loan_repayment') = (loan_id IS NOT NULL)),
  CHECK ((purpose = 'contribution') = (month IS NOT NULL))
);
CREATE INDEX payment_intents_member_idx ON public.payment_intents (member_id);
CREATE INDEX payment_intents_open_idx   ON public.payment_intents (created_at) WHERE status = 'open';
COMMENT ON COLUMN public.payment_intents.status IS 'open: waiting for money. paid: money received. used: a registration payment spent on an account. mismatch: paid, but not as expected (see payment_cases).';

CREATE TABLE public.payment_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type   text NOT NULL,
  provider_id  text NOT NULL,
  reference    text,
  payload      jsonb NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (event_type, provider_id)
);
CREATE INDEX payment_events_todo_idx ON public.payment_events (received_at) WHERE processed_at IS NULL;

CREATE TABLE public.payment_cases (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_key    text NOT NULL UNIQUE,            -- the same problem never opens twice
  kind        text NOT NULL CHECK (kind IN ('unmatched_payment','owed_back','dispute','refund','payout_problem','daily_check')),
  reference   text,
  member_id   uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  loan_id     uuid REFERENCES public.loans(id) ON DELETE RESTRICT,
  amount_kobo bigint,
  reason      text NOT NULL,
  details     jsonb NOT NULL DEFAULT '{}',
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  opened_at   timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz,
  closed_by   text,
  resolution  text,
  CHECK (status = 'open' OR (closed_at IS NOT NULL AND resolution IS NOT NULL))
);
CREATE INDEX payment_cases_open_idx   ON public.payment_cases (opened_at) WHERE status = 'open';
CREATE INDEX payment_cases_member_idx ON public.payment_cases (member_id);

-- Same stance as every other table: no access except through the server.
ALTER TABLE public.money_settings  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_events  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_cases   ENABLE ROW LEVEL SECURITY;
