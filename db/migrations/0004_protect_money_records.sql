-- ============================================================================
-- Keep every payment record
--
-- 1. transactions.amount is in kobo, but was numeric(10,2), which stops at
--    99,999,999.99 kobo. A payment of N1,000,000 or more failed to save after
--    the member had been charged. numeric(14,2) holds the kobo value of any
--    Naira amount the schema can store (numeric(12,2) at most).
--
-- 2. Deleting a profile also deleted the member's transactions, contributions,
--    loans and dividends. The delete is now refused while any of those exist.
--    No route deletes a profile, so this only affects direct SQL. To close an
--    account, change profiles.status instead.
--
-- Widening a numeric with the same scale does not rewrite the table.
--
-- Safe to run before or after a deploy: no code change goes with it.
-- ============================================================================

ALTER TABLE public.transactions
  ALTER COLUMN amount TYPE numeric(14,2);

ALTER TABLE public.transactions
  DROP CONSTRAINT transactions_member_id_fkey,
  ADD CONSTRAINT transactions_member_id_fkey
    FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE RESTRICT;

ALTER TABLE public.contributions
  DROP CONSTRAINT contributions_member_id_fkey,
  ADD CONSTRAINT contributions_member_id_fkey
    FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE RESTRICT;

ALTER TABLE public.loans
  DROP CONSTRAINT loans_member_id_fkey,
  ADD CONSTRAINT loans_member_id_fkey
    FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE RESTRICT;

ALTER TABLE public.dividends
  DROP CONSTRAINT dividends_member_id_fkey,
  ADD CONSTRAINT dividends_member_id_fkey
    FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE RESTRICT;
