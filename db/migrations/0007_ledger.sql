-- ============================================================================
-- The ledger: every movement of money, both sides, never edited
--
-- ledger_accounts  where money can be (Paystack, a member's savings, a loan)
-- ledger_entries   one real-world event = one entry (event_key is unique)
-- ledger_lines     the two or more sides of an entry; they must be equal
-- ledger_post()    the only way to write one
--
-- Amounts are whole kobo. Mistakes are fixed with a new entry, never an edit.
-- Apply before deploying the code that uses it. Undo: drop these objects.
-- ============================================================================

CREATE TABLE public.ledger_accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text NOT NULL UNIQUE,              -- '1000', '2000:<member id>', '1100:<loan id>'
  name       text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('asset','liability','equity','income','expense')),
  member_id  uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  loan_id    uuid REFERENCES public.loans(id)    ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_accounts_member_idx ON public.ledger_accounts (member_id);

CREATE TABLE public.ledger_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key   text NOT NULL UNIQUE,             -- one real-world event = one entry
  kind        text NOT NULL,
  happened_at timestamptz NOT NULL,
  note        text,
  details     jsonb NOT NULL DEFAULT '{}',
  actor       text NOT NULL,                    -- admin/member id, 'webhook' or 'job'
  approved_by uuid,
  reverses    uuid UNIQUE REFERENCES public.ledger_entries(id),
  lines_hash  text NOT NULL,
  txid        xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- How the code finds the entries of one payment or one contribution.
CREATE INDEX ledger_entries_reference_idx    ON public.ledger_entries ((details->>'reference'));
CREATE INDEX ledger_entries_refunded_idx     ON public.ledger_entries ((details->>'refunded'));
CREATE INDEX ledger_entries_contribution_idx ON public.ledger_entries ((details->>'contribution_id'));

CREATE TABLE public.ledger_lines (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id    uuid NOT NULL REFERENCES public.ledger_entries(id),
  account_id  uuid NOT NULL REFERENCES public.ledger_accounts(id),
  debit_kobo  bigint NOT NULL DEFAULT 0 CHECK (debit_kobo  >= 0),
  credit_kobo bigint NOT NULL DEFAULT 0 CHECK (credit_kobo >= 0),
  CHECK ((debit_kobo > 0) <> (credit_kobo > 0))
);
CREATE INDEX ledger_lines_entry_idx   ON public.ledger_lines (entry_id);
CREATE INDEX ledger_lines_account_idx ON public.ledger_lines (account_id);

-- Both sides must be equal when the transaction commits.
CREATE FUNCTION public.ledger_check_balanced() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE d numeric; c numeric; n int; v_entry uuid;
BEGIN
  v_entry := CASE WHEN TG_TABLE_NAME = 'ledger_entries' THEN NEW.id ELSE NULL END;
  IF v_entry IS NULL THEN v_entry := (to_jsonb(NEW) ->> 'entry_id')::uuid; END IF;
  SELECT coalesce(sum(debit_kobo),0), coalesce(sum(credit_kobo),0), count(*)
    INTO d, c, n FROM ledger_lines WHERE entry_id = v_entry;
  IF n < 2 OR d <> c THEN
    RAISE EXCEPTION 'ledger entry % does not balance: % debit, % credit, % lines', v_entry, d, c, n;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entry_balanced AFTER INSERT ON public.ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.ledger_check_balanced();
CREATE CONSTRAINT TRIGGER ledger_lines_balanced AFTER INSERT ON public.ledger_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.ledger_check_balanced();

-- A line may only be added while its entry is being created.
CREATE FUNCTION public.ledger_lines_same_tx() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF (SELECT txid FROM ledger_entries WHERE id = NEW.entry_id) IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'ledger entry % is closed', NEW.entry_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_lines_open BEFORE INSERT ON public.ledger_lines
  FOR EACH ROW EXECUTE FUNCTION public.ledger_lines_same_tx();

-- Nothing is ever edited or deleted.
CREATE FUNCTION public.ledger_refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% on % is not allowed; post a correcting entry', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER ledger_entries_locked BEFORE UPDATE OR DELETE ON public.ledger_entries
  FOR EACH ROW EXECUTE FUNCTION public.ledger_refuse_change();
CREATE TRIGGER ledger_lines_locked BEFORE UPDATE OR DELETE ON public.ledger_lines
  FOR EACH ROW EXECUTE FUNCTION public.ledger_refuse_change();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON public.ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.ledger_refuse_change();
CREATE TRIGGER ledger_lines_no_truncate BEFORE TRUNCATE ON public.ledger_lines
  FOR EACH STATEMENT EXECUTE FUNCTION public.ledger_refuse_change();

-- The only way in. p_lines: [{"account":"1000","debit":1960000},{"account":"2000:…","credit":…}]
-- Same event twice with the same lines: returns the first entry.
-- Same event with different lines: refused.
CREATE FUNCTION public.ledger_post(
  p_event_key text, p_kind text, p_happened_at timestamptz, p_actor text, p_lines jsonb,
  p_note text DEFAULT NULL, p_details jsonb DEFAULT '{}', p_reverses uuid DEFAULT NULL,
  p_approved_by uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; v_hash text := md5(p_lines::text); v_old text; v_want int; v_got int;
BEGIN
  INSERT INTO ledger_entries (event_key, kind, happened_at, actor, note, details, reverses, approved_by, lines_hash)
  VALUES (p_event_key, p_kind, p_happened_at, p_actor, p_note, p_details, p_reverses, p_approved_by, v_hash)
  ON CONFLICT (event_key) DO NOTHING RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT id, lines_hash INTO v_id, v_old FROM ledger_entries WHERE event_key = p_event_key;
    IF v_old <> v_hash THEN
      RAISE EXCEPTION 'event % was already posted with different amounts', p_event_key;
    END IF;
    RETURN v_id;
  END IF;

  INSERT INTO ledger_lines (entry_id, account_id, debit_kobo, credit_kobo)
  SELECT v_id, a.id, coalesce((l->>'debit')::bigint, 0), coalesce((l->>'credit')::bigint, 0)
    FROM jsonb_array_elements(p_lines) l
    JOIN ledger_accounts a ON a.code = l->>'account';
  GET DIAGNOSTICS v_got = ROW_COUNT;
  v_want := jsonb_array_length(p_lines);
  IF v_got <> v_want THEN
    RAISE EXCEPTION 'event %: % lines sent, % matched an account', p_event_key, v_want, v_got;
  END IF;
  RETURN v_id;
END $$;

-- Assets and expenses grow with debits; everything else grows with credits.
CREATE VIEW public.ledger_balances AS
SELECT a.id, a.code, a.name, a.kind, a.member_id, a.loan_id,
       (CASE WHEN a.kind IN ('asset','expense') THEN 1 ELSE -1 END
         * coalesce(sum(l.debit_kobo - l.credit_kobo), 0))::bigint AS balance_kobo
  FROM public.ledger_accounts a LEFT JOIN public.ledger_lines l ON l.account_id = a.id
 GROUP BY a.id;

REVOKE EXECUTE ON FUNCTION public.ledger_post(text, text, timestamptz, text, jsonb, text, jsonb, uuid, uuid) FROM PUBLIC;

INSERT INTO public.ledger_accounts (code, name, kind) VALUES
  ('1000', 'Paystack balance',            'asset'),
  ('1010', 'Bank account',                'asset'),
  ('1020', 'Cash in hand',                'asset'),
  ('1200', 'Payouts on the way',          'asset'),
  ('1300', 'Refunds and disputes to sort out', 'asset'),
  ('2100', 'Unmatched payments',          'liability'),
  ('2300', 'Social fund',                 'liability'),
  ('3100', 'Surplus',                     'equity'),
  ('3900', 'Opening balances',            'equity'),
  ('4000', 'Loan interest earned',        'income'),
  ('4010', 'Registration fees',           'income'),
  ('5000', 'Paystack fees',               'expense'),
  ('5010', 'Transfer fees',               'expense'),
  ('5020', 'Loans written off',           'expense');
-- Made when first needed: 1100:<loan> owed, 2000:<member> savings,
-- 2010:<member> deposit, 2110:<member> owed back, 2200:<member> dividends to
-- pay, 2400:<loan> interest not yet earned, 3000:<member> shares.

CREATE TABLE public.reconciliation_runs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at   timestamptz,
  ok         boolean,
  checks     jsonb NOT NULL DEFAULT '[]',
  error      text
);

ALTER TABLE public.ledger_accounts     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_lines        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciliation_runs ENABLE ROW LEVEL SECURITY;
