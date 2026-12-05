-- ============================================================================
-- Closing an account: access ends, every record stays
--
-- profiles.status may be 'closed'. A closed account never opens again, and
-- nothing new can be started on it (loan, expected payment, dividend share).
-- Money that arrives late is still recorded.
--
-- account_closure_requests   a member asks, an admin closes or says no
--
-- Apply before deploying the code that uses it. Older code keeps working.
-- Undo: drop the *_closed_guard triggers and their three functions, give closed
-- profiles another status, put back profiles_status_check from 0001, and drop
-- the table. That loses who asked and who closed, so keep a copy first.
-- ============================================================================

ALTER TABLE public.profiles DROP CONSTRAINT profiles_status_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_status_check CHECK (
  status = ANY (ARRAY['pending','active','suspended','closed']));

CREATE TABLE public.account_closure_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id      uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  reason         text CHECK (length(reason) <= 500),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','cancelled','rejected','closed')),
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  admin_note     text,
  ended_sessions text[] NOT NULL DEFAULT '{}',
  CONSTRAINT account_closure_decided CHECK (
    (status = 'pending') = (decided_by IS NULL) AND (decided_by IS NULL) = (decided_at IS NULL))
);
COMMENT ON COLUMN public.account_closure_requests.ended_sessions IS 'SHA-256 of each session that closing ended, so those devices are told "closed" and not "expired".';
CREATE UNIQUE INDEX account_closure_one_pending ON public.account_closure_requests (member_id) WHERE status = 'pending';
CREATE INDEX account_closure_member_idx         ON public.account_closure_requests (member_id, requested_at DESC);
CREATE INDEX account_closure_ended_sessions_idx ON public.account_closure_requests USING gin (ended_sessions);

-- What was asked never changes, and a decision is final.
CREATE FUNCTION public.account_closure_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'closure requests are never deleted'; END IF;
  IF OLD.status <> 'pending'
     OR (NEW.member_id, NEW.reason, NEW.requested_at) IS DISTINCT FROM (OLD.member_id, OLD.reason, OLD.requested_at) THEN
    RAISE EXCEPTION 'a closure request cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER account_closure_guard BEFORE UPDATE OR DELETE ON public.account_closure_requests
  FOR EACH ROW EXECUTE FUNCTION public.account_closure_guard();
CREATE TRIGGER account_closure_no_truncate BEFORE TRUNCATE ON public.account_closure_requests
  FOR EACH STATEMENT EXECUTE FUNCTION public.append_only_guard();

CREATE FUNCTION public.profiles_closed_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.money_maintenance() THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'a closed account cannot be opened again';
END $$;
CREATE TRIGGER profiles_closed_guard BEFORE UPDATE ON public.profiles
  FOR EACH ROW WHEN (OLD.status = 'closed' AND NEW.status <> 'closed')
  EXECUTE FUNCTION public.profiles_closed_guard();

-- Taking the lock makes this wait for a closing that is under way, so nothing
-- slips in between its checks and its end.
CREATE FUNCTION public.closed_account_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_status text;
BEGIN
  IF NEW.member_id IS NULL OR public.money_maintenance() THEN RETURN NEW; END IF;
  SELECT status INTO v_status FROM profiles WHERE id = NEW.member_id FOR KEY SHARE;
  IF v_status = 'closed' THEN RAISE EXCEPTION 'this account is closed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER loans_closed_guard BEFORE INSERT ON public.loans
  FOR EACH ROW EXECUTE FUNCTION public.closed_account_guard();
CREATE TRIGGER payment_intents_closed_guard BEFORE INSERT ON public.payment_intents
  FOR EACH ROW EXECUTE FUNCTION public.closed_account_guard();
CREATE TRIGGER dividend_items_closed_guard BEFORE INSERT ON public.dividend_items
  FOR EACH ROW EXECUTE FUNCTION public.closed_account_guard();
CREATE TRIGGER account_closure_closed_guard BEFORE INSERT ON public.account_closure_requests
  FOR EACH ROW EXECUTE FUNCTION public.closed_account_guard();

-- Same stance as every other table: no access except through the server.
ALTER TABLE public.account_closure_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY app_access ON public.account_closure_requests TO domicoop_app USING (true) WITH CHECK (true);
REVOKE DELETE ON public.account_closure_requests FROM domicoop_app;
