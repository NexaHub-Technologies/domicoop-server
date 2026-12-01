-- ============================================================================
-- Shared rate-limit counters
--
-- The auth rate limit (src/middleware/rateLimiter.ts) used to count requests
-- in process memory. That is correct for a single long-lived server, but on
-- Vercel each function instance would keep its own count, and N instances
-- would allow N times the limit. The counters now live here, so every
-- instance sees the same ones.
--
-- Server-only: called with the service-role key. RLS is on with no policies,
-- and the anon/authenticated roles get neither table nor function access.
--
-- Safe to run before or after the code that uses it ships. Without this
-- migration the server falls back to per-instance limiting and logs it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.rate_limits (
  key      text        PRIMARY KEY,
  count    integer     NOT NULL,
  reset_at timestamptz NOT NULL
);

ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rate_limits TO service_role;

COMMENT ON TABLE public.rate_limits IS
  'Fixed-window request counters for the API rate limiter. Server-only; rows expire at reset_at and are pruned by the daily cleanup cron.';

-- Count one hit against p_key and return the window's running total. A
-- window that has expired restarts at 1. Atomic: concurrent hits on the same
-- key serialize on the row, so none are lost.
CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_key text, p_window_ms integer)
RETURNS TABLE (hits integer, resets_at timestamptz)
LANGUAGE sql
SET search_path = ''
AS $$
  INSERT INTO public.rate_limits AS r (key, count, reset_at)
  VALUES (p_key, 1, now() + p_window_ms * interval '1 millisecond')
  ON CONFLICT (key) DO UPDATE
    SET count    = CASE WHEN r.reset_at <= now() THEN 1 ELSE r.count + 1 END,
        reset_at = CASE WHEN r.reset_at <= now() THEN EXCLUDED.reset_at ELSE r.reset_at END
  RETURNING r.count, r.reset_at;
$$;

-- Give back one hit in the current window. The limiter uses this for
-- requests that failed, which don't count by default (countFailedRequest).
CREATE OR REPLACE FUNCTION public.rate_limit_undo(p_key text)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  UPDATE public.rate_limits
     SET count = greatest(count - 1, 0)
   WHERE key = p_key
     AND reset_at > now();
$$;

-- Delete expired windows; returns how many went.
CREATE OR REPLACE FUNCTION public.prune_rate_limits()
RETURNS integer
LANGUAGE sql
SET search_path = ''
AS $$
  WITH gone AS (
    DELETE FROM public.rate_limits WHERE reset_at <= now() RETURNING 1
  )
  SELECT count(*)::integer FROM gone;
$$;

REVOKE ALL ON FUNCTION public.rate_limit_hit(text, integer)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rate_limit_undo(text)          FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prune_rate_limits()            FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.rate_limit_undo(text)         TO service_role;
GRANT EXECUTE ON FUNCTION public.prune_rate_limits()           TO service_role;
