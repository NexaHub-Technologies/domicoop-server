-- ============================================================================
-- The cooperative has two admins: the secretary and the president.
--
-- Both must still sign every loan and dividend list, and one of them may now
-- press pay. Turn the rule back on in Money > Settings once there is a third
-- admin.
--
-- Undo: SET DEFAULT true, and set the column to true.
-- ============================================================================

ALTER TABLE public.money_settings ALTER COLUMN payer_must_not_sign SET DEFAULT false;
UPDATE public.money_settings SET payer_must_not_sign = false;
