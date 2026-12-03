-- ============================================================================
-- Baseline: DOMICOOP public schema on Neon
--
-- Generated from pg_dump of the Supabase project's public schema
-- (2026-12-01), minus what only made sense on Supabase:
--
--   - RLS policies: they keyed on auth.uid() for clients querying PostgREST
--     directly. On Neon only the server reaches the database, as the owner
--     role, so they were dead weight. RLS stays ENABLED with no policies, so
--     any role other than the owner (e.g. if the Data API is ever turned on)
--     sees nothing by default.
--   - is_admin() and handle_user_email_update(): only used by those policies
--     and by a trigger on auth.users.
--   - FKs from profiles/admin_profiles to auth.users: users now live in
--     Neon Auth (neon_auth."user", same UUIDs). The server deletes profile
--     rows itself when it deletes a user.
--   - handle_new_user(), a trigger on auth.users, becomes
--     provision_account(), which the server calls after creating a user.
--
-- The `-- @@ post-data @@` marker splits table definitions from indexes,
-- constraints and triggers, so scripts/neon/migrate-from-supabase.sh can
-- load data in between. Applied in one go, the file is an ordinary
-- migration.
-- ============================================================================

-- SQL-language function bodies reference tables created further down.
SET check_function_bodies = false;

-- FUNCTION: cleanup_old_notifications()
CREATE FUNCTION public.cleanup_old_notifications() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  deleted_count INTEGER;
BEGIN
  DELETE FROM public.notification_logs 
  WHERE created_at < NOW() - INTERVAL '60 days';
  
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  
  RETURN deleted_count;
END;
$$;

-- COMMENT: FUNCTION cleanup_old_notifications()
COMMENT ON FUNCTION public.cleanup_old_notifications() IS 'Deletes notification logs older than 60 days. Returns count of deleted records.';

-- FUNCTION: count_registration_application()
CREATE FUNCTION public.count_registration_application() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  -- The window is stamped by the gateway in a follow-up UPDATE (the trigger in
  -- §4 cannot set it), so both paths have to be observed.
  IF TG_OP = 'INSERT' THEN
    IF NEW.registration_window_id IS NOT NULL THEN
      UPDATE public.registration_windows
        SET applications_count = applications_count + 1
        WHERE id = NEW.registration_window_id;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.registration_window_id IS DISTINCT FROM OLD.registration_window_id THEN
    IF OLD.registration_window_id IS NOT NULL THEN
      UPDATE public.registration_windows
        SET applications_count = GREATEST(applications_count - 1, 0)
        WHERE id = OLD.registration_window_id;
    END IF;
    IF NEW.registration_window_id IS NOT NULL THEN
      UPDATE public.registration_windows
        SET applications_count = applications_count + 1
        WHERE id = NEW.registration_window_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- FUNCTION: generate_member_number()
CREATE FUNCTION public.generate_member_number() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  next_number INTEGER;
  member_number TEXT;
BEGIN
  IF NEW.status = 'active' AND NEW.member_no IS NULL AND 
     (OLD.status IS DISTINCT FROM NEW.status) THEN
    
    SELECT COALESCE(MAX(
      CAST(NULLIF(regexp_replace(member_no, '[^0-9]', '', 'g'), '') AS INTEGER)
    ), 0) + 1
    INTO next_number
    FROM public.profiles
    WHERE status = 'active' AND member_no IS NOT NULL;
    
    member_number := 'DOMICOP-' || LPAD(next_number::TEXT, 4, '0');
    
    WHILE EXISTS (
      SELECT 1 FROM public.profiles 
      WHERE member_no = member_number AND id != NEW.id
    ) LOOP
      next_number := next_number + 1;
      member_number := 'DOMICOP-' || LPAD(next_number::TEXT, 4, '0');
    END LOOP;
    
    NEW.member_no := member_number;
  END IF;
  
  RETURN NEW;
END;
$$;

-- FUNCTION: handle_new_notification_preferences()
CREATE FUNCTION public.handle_new_notification_preferences() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  INSERT INTO public.notification_preferences (member_id)
  VALUES (NEW.id)
  ON CONFLICT (member_id) DO NOTHING;

  RETURN NEW;
END;
$$;

-- FUNCTION: provision_account(uuid, text, text, jsonb)
CREATE FUNCTION public.provision_account(p_id uuid, p_email text, p_account_type text, p_meta jsonb DEFAULT '{}'::jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $_$
DECLARE
  meta jsonb := COALESCE(p_meta, '{}'::jsonb);
BEGIN
  IF p_account_type = 'admin' THEN
    INSERT INTO public.admin_profiles (id, full_name, email, phone, avatar_url)
    VALUES (
      p_id,
      COALESCE(meta->>'full_name', meta->>'name', 'Admin'),
      p_email,
      meta->>'phone',
      meta->>'avatar_url'
    )
    ON CONFLICT (id) DO NOTHING;
    RETURN;
  END IF;

  INSERT INTO public.profiles (
    id, full_name, email, phone, address,
    bank_name, bank_account, bank_code, avatar_url, next_of_kin,
    sex, date_of_birth, whatsapp_number, marital_status, id_card_number,
    place_of_work, type_of_business, referred_by, monthly_subscription,
    status, role
  )
  VALUES (
    p_id,
    COALESCE(meta->>'full_name', meta->>'name', 'New Member'),
    p_email,
    COALESCE(meta->>'phone', ''),
    COALESCE(meta->>'address', ''),
    COALESCE(meta->>'bank_name', ''),
    COALESCE(meta->>'bank_account', ''),
    COALESCE(meta->>'bank_code', ''),
    meta->>'avatar_url',
    meta->>'next_of_kin',
    meta->>'sex',
    -- A malformed date from a client must not take down signup; NULLIF+cast
    -- would still raise, so parse defensively.
    CASE
      WHEN meta->>'date_of_birth' ~ '^\d{4}-\d{2}-\d{2}$'
        THEN (meta->>'date_of_birth')::DATE
      ELSE NULL
    END,
    meta->>'whatsapp_number',
    meta->>'marital_status',
    meta->>'id_card_number',
    meta->>'place_of_work',
    meta->>'type_of_business',
    meta->>'referred_by',
    CASE
      WHEN meta->>'monthly_subscription' ~ '^\d+(\.\d+)?$'
        THEN (meta->>'monthly_subscription')::NUMERIC
      ELSE NULL
    END,
    'pending',
    'member'
  )
  ON CONFLICT (id) DO NOTHING;
END;
$_$;

-- COMMENT: FUNCTION provision_account(uuid, text, text, jsonb)
COMMENT ON FUNCTION public.provision_account(uuid, text, text, jsonb) IS 'Creates the admin_profiles or profiles row for a new Neon Auth user, carrying the MEM registration fields from p_meta. The server calls it right after creating the user (it replaces the Supabase handle_new_user signup trigger). Never sets registration_* columns.';

-- FUNCTION: handle_updated_at()
CREATE FUNCTION public.handle_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

-- FUNCTION: log_profile_changes()
CREATE FUNCTION public.log_profile_changes() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO public.audit_log (actor_id, action, entity, entity_id, metadata)
    VALUES (
      NULL::uuid,  -- actor: the Supabase-era caller id was always NULL for the server
      'profile_status_change',
      'profiles',
      NEW.id,
      jsonb_build_object(
        'old_status', OLD.status,
        'new_status', NEW.status,
        'changed_at', NOW()
      )
    );
  END IF;
  
  RETURN NEW;
END;
$$;

-- FUNCTION: protect_contribution_columns()
CREATE FUNCTION public.protect_contribution_columns() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.payment_status IS DISTINCT FROM OLD.payment_status THEN
    RAISE EXCEPTION 'payment_status is set by payment verification, not by the member'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.shares IS DISTINCT FROM OLD.shares
     OR NEW.social IS DISTINCT FROM OLD.social
     OR NEW.savings IS DISTINCT FROM OLD.savings
     OR NEW.deposit IS DISTINCT FROM OLD.deposit THEN
    RAISE EXCEPTION 'contribution amounts and allocations are derived, not writable'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.transaction_ref IS DISTINCT FROM OLD.transaction_ref THEN
    RAISE EXCEPTION 'transaction_ref is immutable'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

-- FUNCTION: protect_loan_columns()
CREATE FUNCTION public.protect_loan_columns() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  -- Only constrain callers arriving through PostgREST as an end user.
  -- service_role (the gateway), postgres (migrations, cron) and any other role
  -- pass through untouched. Fail-open for privileged paths, closed for clients.
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- An application is a request, never a decision. Everything below is
    -- established by officers at sign-off, so it is stripped rather than
    -- rejected: a member submitting a well-formed application through the
    -- gateway should not be punished for a field they did not control.
    NEW.status            := 'pending';
    NEW.amount_approved   := NULL;
    NEW.interest_rate     := NULL;
    -- tenure_months is left alone: the term is what the member is asking for,
    -- and the schema already bounds it. Officers may revise it at sign-off.
    NEW.monthly_repayment := NULL;
    NEW.balance           := NULL;
    NEW.due_date          := NULL;
    NEW.disbursed_at      := NULL;
    NEW.approved_at       := NULL;
    NEW.bond_url          := NULL;
    NEW.bond_cancelled_at := NULL;
    NEW.paystack_transfer_ref := NULL;
    NEW.recipient_code    := NULL;
    NEW.transfer_code     := NULL;
    RETURN NEW;
  END IF;

  -- There is no member UPDATE policy on loans today, so this is belt and
  -- braces — but it means adding one later cannot silently reopen the hole.
  RAISE EXCEPTION 'loans are updated by the cooperative, not by the borrower'
    USING ERRCODE = '42501';
END;
$$;

-- FUNCTION: protect_profile_columns()
CREATE FUNCTION public.protect_profile_columns() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  -- Only constrain callers arriving through PostgREST as an end user.
  -- service_role (the gateway), postgres (migrations, cron) and any other role
  -- pass through untouched. Fail-open for privileged paths, closed for clients.
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  -- Admins may legitimately approve and suspend members.
  IF public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'status is set by an administrator, not by the member'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'role is not self-assignable'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.member_no IS DISTINCT FROM OLD.member_no THEN
    RAISE EXCEPTION 'member_no is assigned on approval and is immutable'
      USING ERRCODE = '42501';
  END IF;

  -- email is copied from the auth user at sign-up and never changes after.
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    RAISE EXCEPTION 'email is changed through the auth system, not directly'
      USING ERRCODE = '42501';
  END IF;

  -- Registration facts are established by verified payment, in
  -- src/services/memberRegistration.ts, using the service-role key.
  IF NEW.registration_fee_paid IS DISTINCT FROM OLD.registration_fee_paid
     OR NEW.registration_paid_at IS DISTINCT FROM OLD.registration_paid_at
     OR NEW.registration_ref IS DISTINCT FROM OLD.registration_ref THEN
    RAISE EXCEPTION 'registration payment status is set by payment verification, not by the member'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.registration_window_id IS DISTINCT FROM OLD.registration_window_id THEN
    RAISE EXCEPTION 'registration_window_id is assigned at application time and is immutable'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

-- FUNCTION: set_notification_delivered_at()
CREATE FUNCTION public.set_notification_delivered_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.status = 'delivered' AND OLD.status != 'delivered' THEN
    NEW.delivered_at = NOW();
  END IF;
  
  RETURN NEW;
END;
$$;

-- FUNCTION: uncount_registration_application()
CREATE FUNCTION public.uncount_registration_application() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF OLD.registration_window_id IS NOT NULL THEN
    UPDATE public.registration_windows
      SET applications_count = GREATEST(applications_count - 1, 0)
      WHERE id = OLD.registration_window_id;
  END IF;
  RETURN OLD;
END;
$$;

-- FUNCTION: unread_notification_counts(uuid[])
CREATE FUNCTION public.unread_notification_counts(user_ids uuid[]) RETURNS TABLE(member_id uuid, unread bigint)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT n.member_id, COUNT(*)
  FROM public.notifications n
  WHERE n.member_id = ANY(user_ids) AND n.read = false
  GROUP BY n.member_id;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

-- TABLE: admin_profiles
CREATE TABLE public.admin_profiles (
    id uuid NOT NULL,
    full_name text NOT NULL,
    email text,
    phone text,
    avatar_url text,
    is_super_admin boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    officer_role text,
    CONSTRAINT admin_profiles_officer_role_check CHECK ((officer_role = ANY (ARRAY['secretary'::text, 'president'::text])))
);

ALTER TABLE ONLY public.admin_profiles FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE admin_profiles
COMMENT ON TABLE public.admin_profiles IS 'Administrator accounts, separate from member profiles. A row here grants admin authorization.';

-- COMMENT: COLUMN admin_profiles.officer_role
COMMENT ON COLUMN public.admin_profiles.officer_role IS 'Cooperative office held, if any. Both offices must sign a loan for it to be approved.';

-- TABLE: announcements
CREATE TABLE public.announcements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    author_id uuid,
    published boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.announcements FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE announcements
COMMENT ON TABLE public.announcements IS 'System announcements for members';

-- TABLE: audit_log
CREATE TABLE public.audit_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_id uuid,
    action text NOT NULL,
    entity text NOT NULL,
    entity_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.audit_log FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE audit_log
COMMENT ON TABLE public.audit_log IS 'Audit trail for admin actions';

-- TABLE: contributions
CREATE TABLE public.contributions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    amount numeric(10,2) NOT NULL,
    month text NOT NULL,
    year integer NOT NULL,
    transaction_ref text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    member_no text,
    member_email text,
    payment_method text,
    payment_status text DEFAULT 'pending'::text,
    shares numeric(10,2),
    social numeric(10,2),
    savings numeric(10,2),
    deposit numeric(10,2),
    CONSTRAINT contributions_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT contributions_payment_status_check CHECK ((payment_status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text, 'abandoned'::text])))
);

ALTER TABLE ONLY public.contributions FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE contributions
COMMENT ON TABLE public.contributions IS 'Member contributions/savings with Paystack payment details';

-- COMMENT: COLUMN contributions.amount
COMMENT ON COLUMN public.contributions.amount IS 'Contribution amount in Naira (NGN). For successful, allocated rows this equals shares + social + savings + deposit.';

-- COMMENT: COLUMN contributions.transaction_ref
COMMENT ON COLUMN public.contributions.transaction_ref IS 'Paystack transaction reference (trxref)';

-- COMMENT: COLUMN contributions.member_no
COMMENT ON COLUMN public.contributions.member_no IS 'Member number from profiles table';

-- COMMENT: COLUMN contributions.member_email
COMMENT ON COLUMN public.contributions.member_email IS 'Payer email from Paystack';

-- COMMENT: COLUMN contributions.payment_method
COMMENT ON COLUMN public.contributions.payment_method IS 'Payment channel (card, bank_transfer, etc.)';

-- COMMENT: COLUMN contributions.payment_status
COMMENT ON COLUMN public.contributions.payment_status IS 'Payment status from Paystack (success, failed, abandoned, pending)';

-- COMMENT: COLUMN contributions.shares
COMMENT ON COLUMN public.contributions.shares IS 'Fixed monthly amount allocated to Shares pool (₦4,000)';

-- COMMENT: COLUMN contributions.social
COMMENT ON COLUMN public.contributions.social IS 'Fixed monthly amount allocated to Social welfare pool (₦1,000)';

-- COMMENT: COLUMN contributions.savings
COMMENT ON COLUMN public.contributions.savings IS 'Flexible savings component, capped at ₦46,000/mo';

-- COMMENT: COLUMN contributions.deposit
COMMENT ON COLUMN public.contributions.deposit IS 'Overflow deposit beyond ₦51,000 ceiling';

-- TABLE: dividends
CREATE TABLE public.dividends (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    amount numeric(10,2) NOT NULL,
    year integer NOT NULL,
    paystack_transfer_ref text,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dividends_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT dividends_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'success'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.dividends FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE dividends
COMMENT ON TABLE public.dividends IS 'Dividend distributions to members';

-- TABLE: loan_approvals
CREATE TABLE public.loan_approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    loan_id uuid NOT NULL,
    officer_id uuid NOT NULL,
    officer_role text NOT NULL,
    action text NOT NULL,
    amount_approved numeric(12,2),
    interest_rate numeric(5,2),
    tenure_months integer,
    signature_url text,
    signed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT loan_approvals_action_check CHECK ((action = ANY (ARRAY['approve'::text, 'cancel_bond'::text]))),
    CONSTRAINT loan_approvals_officer_role_check CHECK ((officer_role = ANY (ARRAY['secretary'::text, 'president'::text])))
);

ALTER TABLE ONLY public.loan_approvals FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE loan_approvals
COMMENT ON TABLE public.loan_approvals IS 'Part C and the bond OFFICE USE ONLY blocks. A loan reaches `approved` only once both offices have an `approve` row; the bond is cancelled only once both have a `cancel_bond` row.';

-- TABLE: loan_guarantors
CREATE TABLE public.loan_guarantors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    loan_id uuid NOT NULL,
    "position" integer NOT NULL,
    full_name text NOT NULL,
    bank_name text NOT NULL,
    bank_account text NOT NULL,
    phone text NOT NULL,
    signature_url text,
    signed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT loan_guarantors_position_check CHECK ((("position" >= 1) AND ("position" <= 3)))
);

ALTER TABLE ONLY public.loan_guarantors FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE loan_guarantors
COMMENT ON TABLE public.loan_guarantors IS 'Part B of the loan application. Exactly three per loan, enforced by the API.';

-- TABLE: loan_installments
CREATE TABLE public.loan_installments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    loan_id uuid NOT NULL,
    installment_no integer NOT NULL,
    due_on date NOT NULL,
    amount numeric(12,2) NOT NULL,
    paid_amount numeric(12,2) DEFAULT 0 NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT loan_installments_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT loan_installments_installment_no_check CHECK ((installment_no > 0)),
    CONSTRAINT loan_installments_paid_amount_check CHECK ((paid_amount >= (0)::numeric)),
    CONSTRAINT loan_installments_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'paid'::text, 'late'::text])))
);

ALTER TABLE ONLY public.loan_installments FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE loan_installments
COMMENT ON TABLE public.loan_installments IS 'The dated month/amount rows of Part A item 8, generated at approval.';

-- TABLE: loans
CREATE TABLE public.loans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    amount_requested numeric(10,2) NOT NULL,
    amount_approved numeric(10,2),
    purpose text NOT NULL,
    type text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    interest_rate numeric(5,2) DEFAULT 5.0,
    tenure_months integer,
    monthly_repayment numeric(10,2),
    balance numeric(10,2) DEFAULT 0,
    disbursed_at timestamp with time zone,
    due_date timestamp with time zone,
    admin_notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    amount_in_words text,
    applicant_address text,
    applicant_bank_name text,
    applicant_bank_account text,
    applicant_phone text,
    borrower_signature_url text,
    bond_signature_url text,
    bond_signed_at timestamp with time zone,
    grace_months integer DEFAULT 1 NOT NULL,
    first_installment_on date,
    approved_at timestamp with time zone,
    bond_url text,
    bond_cancelled_at timestamp with time zone,
    paystack_transfer_ref text,
    recipient_code text,
    transfer_code text,
    CONSTRAINT loans_amount_requested_check CHECK ((amount_requested > (0)::numeric)),
    CONSTRAINT loans_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'under_review'::text, 'approved'::text, 'rejected'::text, 'disbursed'::text, 'repaying'::text, 'closed'::text, 'disbursement_failed'::text]))),
    CONSTRAINT loans_type_check CHECK ((type = ANY (ARRAY['emergency'::text, 'personal'::text, 'housing'::text, 'education'::text, 'business'::text])))
);

ALTER TABLE ONLY public.loans FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE loans
COMMENT ON TABLE public.loans IS 'Loan applications and tracking';

-- COMMENT: COLUMN loans.applicant_address
COMMENT ON COLUMN public.loans.applicant_address IS 'Snapshot taken at application time. Deliberately not a join to profiles — the bond must keep saying what the borrower signed.';

-- COMMENT: COLUMN loans.borrower_signature_url
COMMENT ON COLUMN public.loans.borrower_signature_url IS 'Object path in the private member-documents bucket, not a public URL.';

-- COMMENT: COLUMN loans.grace_months
COMMENT ON COLUMN public.loans.grace_months IS 'Months after disbursement before the first installment falls due. The cooperative lends on 1 month grace + (tenure - 1) equal installments.';

-- COMMENT: COLUMN loans.bond_url
COMMENT ON COLUMN public.loans.bond_url IS 'Object path of the generated Loan Bond PDF in member-documents.';

-- TABLE: message_replies
CREATE TABLE public.message_replies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    sender_id uuid NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.message_replies FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE message_replies
COMMENT ON TABLE public.message_replies IS 'Replies to support tickets';

-- TABLE: messages
CREATE TABLE public.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    subject text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT messages_status_check CHECK ((status = ANY (ARRAY['open'::text, 'in_progress'::text, 'resolved'::text, 'closed'::text])))
);

ALTER TABLE ONLY public.messages FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE messages
COMMENT ON TABLE public.messages IS 'Support tickets from members';

-- TABLE: notification_devices
CREATE TABLE public.notification_devices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    token text NOT NULL,
    platform text DEFAULT 'unknown'::text NOT NULL,
    device_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT notification_devices_platform_check CHECK ((platform = ANY (ARRAY['ios'::text, 'android'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.notification_devices FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE notification_devices
COMMENT ON TABLE public.notification_devices IS 'Expo push tokens per device; a token belongs to the member last registering it';

-- TABLE: notification_logs
CREATE TABLE public.notification_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    recipient_id uuid,
    type text NOT NULL,
    channel text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    data jsonb DEFAULT '{}'::jsonb,
    status text DEFAULT 'pending'::text,
    error_message text,
    created_at timestamp with time zone DEFAULT now(),
    delivered_at timestamp with time zone,
    CONSTRAINT notification_logs_channel_check CHECK ((channel = ANY (ARRAY['push'::text, 'websocket'::text]))),
    CONSTRAINT notification_logs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sent'::text, 'delivered'::text, 'failed'::text]))),
    CONSTRAINT notification_logs_type_check CHECK ((type = ANY (ARRAY['loan'::text, 'contribution'::text, 'dividend'::text, 'security'::text, 'meeting'::text, 'system'::text])))
);

ALTER TABLE ONLY public.notification_logs FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE notification_logs
COMMENT ON TABLE public.notification_logs IS 'Audit log of all notifications sent';

-- TABLE: notification_preferences
CREATE TABLE public.notification_preferences (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid,
    updated_at timestamp with time zone DEFAULT now(),
    push_enabled boolean DEFAULT true NOT NULL,
    loan_enabled boolean DEFAULT true NOT NULL,
    contribution_enabled boolean DEFAULT true NOT NULL,
    dividend_enabled boolean DEFAULT true NOT NULL,
    meeting_enabled boolean DEFAULT true NOT NULL
);

ALTER TABLE ONLY public.notification_preferences FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE notification_preferences
COMMENT ON TABLE public.notification_preferences IS 'User notification preferences by type';

-- TABLE: notifications
CREATE TABLE public.notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    type text NOT NULL,
    read boolean DEFAULT false NOT NULL,
    data jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    action jsonb,
    CONSTRAINT notifications_type_check CHECK ((type = ANY (ARRAY['loan'::text, 'contribution'::text, 'dividend'::text, 'security'::text, 'meeting'::text])))
);

ALTER TABLE ONLY public.notifications FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE notifications
COMMENT ON TABLE public.notifications IS 'User notifications';

-- COMMENT: COLUMN notifications.action
COMMENT ON COLUMN public.notifications.action IS 'Optional CTA: { "label": text, "url": in-app expo-router path }';

-- TABLE: payment_attempts
CREATE TABLE public.payment_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    paystack_ref text NOT NULL,
    status text NOT NULL,
    error_message text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payment_attempts_status_check CHECK ((status = ANY (ARRAY['initiated'::text, 'success'::text, 'cancelled'::text, 'failed'::text, 'retry'::text])))
);

ALTER TABLE ONLY public.payment_attempts FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE payment_attempts
COMMENT ON TABLE public.payment_attempts IS 'Log of payment attempts for debugging';

-- TABLE: profiles
CREATE TABLE public.profiles (
    id uuid NOT NULL,
    full_name text NOT NULL,
    phone text,
    address text,
    bank_name text,
    bank_account text,
    bank_code text,
    next_of_kin text,
    role text DEFAULT 'member'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    avatar_url text,
    member_no text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    expo_push_token text,
    push_notifications_enabled boolean DEFAULT true,
    email text,
    sex text,
    date_of_birth date,
    whatsapp_number text,
    marital_status text,
    id_card_number text,
    place_of_work text,
    type_of_business text,
    referred_by text,
    signature_url text,
    monthly_subscription numeric(12,2),
    registration_window_id uuid,
    registration_fee_paid boolean DEFAULT false NOT NULL,
    registration_paid_at timestamp with time zone,
    registration_ref text,
    CONSTRAINT profiles_role_check CHECK ((role = ANY (ARRAY['member'::text, 'admin'::text]))),
    CONSTRAINT profiles_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'suspended'::text])))
);

ALTER TABLE ONLY public.profiles FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE profiles
COMMENT ON TABLE public.profiles IS 'Member profiles; id is the member''s Neon Auth user id (neon_auth."user".id)';

-- COMMENT: COLUMN profiles.expo_push_token
COMMENT ON COLUMN public.profiles.expo_push_token IS 'Expo Push Notification token for mobile app';

-- COMMENT: COLUMN profiles.push_notifications_enabled
COMMENT ON COLUMN public.profiles.push_notifications_enabled IS 'Whether user wants to receive push notifications';

-- COMMENT: COLUMN profiles.email
COMMENT ON COLUMN public.profiles.email IS 'User email address, copied from the auth user at sign-up';

-- COMMENT: COLUMN profiles.signature_url
COMMENT ON COLUMN public.profiles.signature_url IS 'Object path in the private member-documents bucket, not a public URL. Read via signed URL.';

-- COMMENT: COLUMN profiles.monthly_subscription
COMMENT ON COLUMN public.profiles.monthly_subscription IS 'Subscription the member declared on the MEM form. Informational; contributions are validated separately.';

-- COMMENT: COLUMN profiles.registration_ref
COMMENT ON COLUMN public.profiles.registration_ref IS 'Paystack reference for the registration + social fee charge. Mirrors transactions.paystack_ref.';

-- TABLE: registration_windows
CREATE TABLE public.registration_windows (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    opens_at timestamp with time zone NOT NULL,
    closes_at timestamp with time zone NOT NULL,
    state text DEFAULT 'draft'::text NOT NULL,
    capacity integer,
    applications_count integer DEFAULT 0 NOT NULL,
    registration_fee numeric(12,2) DEFAULT 20000 NOT NULL,
    social_fee numeric(12,2) DEFAULT 1000 NOT NULL,
    min_monthly_subscription numeric(12,2) DEFAULT 5000 NOT NULL,
    max_monthly_subscription numeric(12,2) DEFAULT 50000 NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT registration_windows_capacity_check CHECK (((capacity IS NULL) OR (capacity > 0))),
    CONSTRAINT registration_windows_min_monthly_subscription_check CHECK ((min_monthly_subscription > (0)::numeric)),
    CONSTRAINT registration_windows_period_valid CHECK ((closes_at > opens_at)),
    CONSTRAINT registration_windows_registration_fee_check CHECK ((registration_fee >= (0)::numeric)),
    CONSTRAINT registration_windows_social_fee_check CHECK ((social_fee >= (0)::numeric)),
    CONSTRAINT registration_windows_state_check CHECK ((state = ANY (ARRAY['draft'::text, 'open'::text, 'closed'::text]))),
    CONSTRAINT registration_windows_subscription_range CHECK ((max_monthly_subscription >= min_monthly_subscription))
);

ALTER TABLE ONLY public.registration_windows FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE registration_windows
COMMENT ON TABLE public.registration_windows IS 'Time-boxed membership intakes. Openness is derived (state + clock + capacity), never stored.';

-- COMMENT: COLUMN registration_windows.state
COMMENT ON COLUMN public.registration_windows.state IS 'Manual override only: draft | open | closed. An open window is still shut outside [opens_at, closes_at] or at capacity.';

-- COMMENT: COLUMN registration_windows.applications_count
COMMENT ON COLUMN public.registration_windows.applications_count IS 'Maintained by the count_registration_application trigger on profiles.';

-- TABLE: transactions
CREATE TABLE public.transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    member_id uuid NOT NULL,
    paystack_ref text NOT NULL,
    amount numeric(10,2) NOT NULL,
    type text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    channel text,
    description text,
    contribution_id uuid,
    loan_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT transactions_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT transactions_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text, 'reversed'::text]))),
    CONSTRAINT transactions_type_check CHECK ((type = ANY (ARRAY['contribution'::text, 'loan_repayment'::text, 'levy'::text, 'dividend'::text, 'registration'::text])))
);

ALTER TABLE ONLY public.transactions FORCE ROW LEVEL SECURITY;

-- COMMENT: TABLE transactions
COMMENT ON TABLE public.transactions IS 'Payment transactions via Paystack';


--
-- PostgreSQL database dump complete
--

-- @@ post-data @@

-- CONSTRAINT: admin_profiles admin_profiles_pkey
ALTER TABLE ONLY public.admin_profiles
    ADD CONSTRAINT admin_profiles_pkey PRIMARY KEY (id);

-- CONSTRAINT: announcements announcements_pkey
ALTER TABLE ONLY public.announcements
    ADD CONSTRAINT announcements_pkey PRIMARY KEY (id);

-- CONSTRAINT: audit_log audit_log_pkey
ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);

-- CONSTRAINT: contributions contributions_pkey
ALTER TABLE ONLY public.contributions
    ADD CONSTRAINT contributions_pkey PRIMARY KEY (id);

-- CONSTRAINT: dividends dividends_pkey
ALTER TABLE ONLY public.dividends
    ADD CONSTRAINT dividends_pkey PRIMARY KEY (id);

-- CONSTRAINT: loan_approvals loan_approvals_one_per_office
ALTER TABLE ONLY public.loan_approvals
    ADD CONSTRAINT loan_approvals_one_per_office UNIQUE (loan_id, officer_role, action);

-- CONSTRAINT: loan_approvals loan_approvals_pkey
ALTER TABLE ONLY public.loan_approvals
    ADD CONSTRAINT loan_approvals_pkey PRIMARY KEY (id);

-- CONSTRAINT: loan_guarantors loan_guarantors_pkey
ALTER TABLE ONLY public.loan_guarantors
    ADD CONSTRAINT loan_guarantors_pkey PRIMARY KEY (id);

-- CONSTRAINT: loan_guarantors loan_guarantors_unique_position
ALTER TABLE ONLY public.loan_guarantors
    ADD CONSTRAINT loan_guarantors_unique_position UNIQUE (loan_id, "position");

-- CONSTRAINT: loan_installments loan_installments_pkey
ALTER TABLE ONLY public.loan_installments
    ADD CONSTRAINT loan_installments_pkey PRIMARY KEY (id);

-- CONSTRAINT: loan_installments loan_installments_unique_no
ALTER TABLE ONLY public.loan_installments
    ADD CONSTRAINT loan_installments_unique_no UNIQUE (loan_id, installment_no);

-- CONSTRAINT: loans loans_pkey
ALTER TABLE ONLY public.loans
    ADD CONSTRAINT loans_pkey PRIMARY KEY (id);

-- CONSTRAINT: message_replies message_replies_pkey
ALTER TABLE ONLY public.message_replies
    ADD CONSTRAINT message_replies_pkey PRIMARY KEY (id);

-- CONSTRAINT: messages messages_pkey
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

-- CONSTRAINT: notification_devices notification_devices_pkey
ALTER TABLE ONLY public.notification_devices
    ADD CONSTRAINT notification_devices_pkey PRIMARY KEY (id);

-- CONSTRAINT: notification_devices notification_devices_token_key
ALTER TABLE ONLY public.notification_devices
    ADD CONSTRAINT notification_devices_token_key UNIQUE (token);

-- CONSTRAINT: notification_logs notification_logs_pkey
ALTER TABLE ONLY public.notification_logs
    ADD CONSTRAINT notification_logs_pkey PRIMARY KEY (id);

-- CONSTRAINT: notification_preferences notification_preferences_member_id_key
ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_member_id_key UNIQUE (member_id);

-- CONSTRAINT: notification_preferences notification_preferences_pkey
ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_pkey PRIMARY KEY (id);

-- CONSTRAINT: notifications notifications_pkey
ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);

-- CONSTRAINT: payment_attempts payment_attempts_pkey
ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_pkey PRIMARY KEY (id);

-- CONSTRAINT: profiles profiles_member_no_key
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_member_no_key UNIQUE (member_no);

-- CONSTRAINT: profiles profiles_pkey
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (id);

-- CONSTRAINT: registration_windows registration_windows_pkey
ALTER TABLE ONLY public.registration_windows
    ADD CONSTRAINT registration_windows_pkey PRIMARY KEY (id);

-- CONSTRAINT: transactions transactions_paystack_ref_key
ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_paystack_ref_key UNIQUE (paystack_ref);

-- CONSTRAINT: transactions transactions_pkey
ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_pkey PRIMARY KEY (id);

-- INDEX: idx_admin_profiles_email
CREATE INDEX idx_admin_profiles_email ON public.admin_profiles USING btree (email);

-- INDEX: idx_admin_profiles_one_per_office
CREATE UNIQUE INDEX idx_admin_profiles_one_per_office ON public.admin_profiles USING btree (officer_role) WHERE (officer_role IS NOT NULL);

-- INDEX: idx_audit_log_actor_id
CREATE INDEX idx_audit_log_actor_id ON public.audit_log USING btree (actor_id);

-- INDEX: idx_audit_log_created_at
CREATE INDEX idx_audit_log_created_at ON public.audit_log USING btree (created_at);

-- INDEX: idx_audit_log_entity
CREATE INDEX idx_audit_log_entity ON public.audit_log USING btree (entity, entity_id);

-- INDEX: idx_contributions_member_id
CREATE INDEX idx_contributions_member_id ON public.contributions USING btree (member_id);

-- INDEX: idx_contributions_member_no
CREATE INDEX idx_contributions_member_no ON public.contributions USING btree (member_no);

-- INDEX: idx_contributions_payment_status
CREATE INDEX idx_contributions_payment_status ON public.contributions USING btree (payment_status);

-- INDEX: idx_contributions_transaction_ref
CREATE INDEX idx_contributions_transaction_ref ON public.contributions USING btree (transaction_ref);

-- INDEX: idx_contributions_year_month
CREATE INDEX idx_contributions_year_month ON public.contributions USING btree (year, month);

-- INDEX: idx_loan_approvals_loan
CREATE INDEX idx_loan_approvals_loan ON public.loan_approvals USING btree (loan_id);

-- INDEX: idx_loan_guarantors_loan
CREATE INDEX idx_loan_guarantors_loan ON public.loan_guarantors USING btree (loan_id);

-- INDEX: idx_loan_installments_due
CREATE INDEX idx_loan_installments_due ON public.loan_installments USING btree (due_on) WHERE (status <> 'paid'::text);

-- INDEX: idx_loan_installments_loan
CREATE INDEX idx_loan_installments_loan ON public.loan_installments USING btree (loan_id);

-- INDEX: idx_loans_member_id
CREATE INDEX idx_loans_member_id ON public.loans USING btree (member_id);

-- INDEX: idx_loans_status
CREATE INDEX idx_loans_status ON public.loans USING btree (status);

-- INDEX: idx_messages_member_id
CREATE INDEX idx_messages_member_id ON public.messages USING btree (member_id);

-- INDEX: idx_messages_status
CREATE INDEX idx_messages_status ON public.messages USING btree (status);

-- INDEX: idx_notification_devices_member
CREATE INDEX idx_notification_devices_member ON public.notification_devices USING btree (member_id);

-- INDEX: idx_notification_logs_created_at
CREATE INDEX idx_notification_logs_created_at ON public.notification_logs USING btree (created_at);

-- INDEX: idx_notification_logs_recipient
CREATE INDEX idx_notification_logs_recipient ON public.notification_logs USING btree (recipient_id);

-- INDEX: idx_notification_logs_status
CREATE INDEX idx_notification_logs_status ON public.notification_logs USING btree (status);

-- INDEX: idx_notifications_member_id
CREATE INDEX idx_notifications_member_id ON public.notifications USING btree (member_id);

-- INDEX: idx_notifications_read
CREATE INDEX idx_notifications_read ON public.notifications USING btree (read);

-- INDEX: idx_profiles_email
CREATE INDEX idx_profiles_email ON public.profiles USING btree (email);

-- INDEX: idx_profiles_expo_token
CREATE INDEX idx_profiles_expo_token ON public.profiles USING btree (expo_push_token) WHERE (expo_push_token IS NOT NULL);

-- INDEX: idx_profiles_member_no
CREATE INDEX idx_profiles_member_no ON public.profiles USING btree (member_no);

-- INDEX: idx_profiles_registration_window
CREATE INDEX idx_profiles_registration_window ON public.profiles USING btree (registration_window_id) WHERE (registration_window_id IS NOT NULL);

-- INDEX: idx_profiles_role
CREATE INDEX idx_profiles_role ON public.profiles USING btree (role);

-- INDEX: idx_profiles_status
CREATE INDEX idx_profiles_status ON public.profiles USING btree (status);

-- INDEX: idx_registration_windows_closes_at
CREATE INDEX idx_registration_windows_closes_at ON public.registration_windows USING btree (closes_at DESC);

-- INDEX: idx_registration_windows_single_live
CREATE UNIQUE INDEX idx_registration_windows_single_live ON public.registration_windows USING btree ((true)) WHERE (state <> 'closed'::text);

-- INDEX: idx_transactions_member_id
CREATE INDEX idx_transactions_member_id ON public.transactions USING btree (member_id);

-- INDEX: idx_transactions_paystack_ref
CREATE INDEX idx_transactions_paystack_ref ON public.transactions USING btree (paystack_ref);

-- INDEX: idx_transactions_status
CREATE INDEX idx_transactions_status ON public.transactions USING btree (status);

-- INDEX: uq_contributions_transaction_ref
CREATE UNIQUE INDEX uq_contributions_transaction_ref ON public.contributions USING btree (transaction_ref) WHERE (transaction_ref IS NOT NULL);

-- TRIGGER: profiles count_registration_application
CREATE TRIGGER count_registration_application AFTER INSERT OR UPDATE OF registration_window_id ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.count_registration_application();

-- TRIGGER: admin_profiles handle_admin_profiles_updated_at
CREATE TRIGGER handle_admin_profiles_updated_at BEFORE UPDATE ON public.admin_profiles FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: announcements handle_announcements_updated_at
CREATE TRIGGER handle_announcements_updated_at BEFORE UPDATE ON public.announcements FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: contributions handle_contributions_updated_at
CREATE TRIGGER handle_contributions_updated_at BEFORE UPDATE ON public.contributions FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: loan_installments handle_loan_installments_updated_at
CREATE TRIGGER handle_loan_installments_updated_at BEFORE UPDATE ON public.loan_installments FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: loans handle_loans_updated_at
CREATE TRIGGER handle_loans_updated_at BEFORE UPDATE ON public.loans FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: messages handle_messages_updated_at
CREATE TRIGGER handle_messages_updated_at BEFORE UPDATE ON public.messages FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: profiles handle_profiles_updated_at
CREATE TRIGGER handle_profiles_updated_at BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: registration_windows handle_registration_windows_updated_at
CREATE TRIGGER handle_registration_windows_updated_at BEFORE UPDATE ON public.registration_windows FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- TRIGGER: profiles on_member_approved
CREATE TRIGGER on_member_approved BEFORE UPDATE ON public.profiles FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) AND (new.status = 'active'::text))) EXECUTE FUNCTION public.generate_member_number();

-- TRIGGER: notification_logs on_notification_status_change
CREATE TRIGGER on_notification_status_change BEFORE UPDATE ON public.notification_logs FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION public.set_notification_delivered_at();

-- TRIGGER: profiles on_profile_create_preferences
CREATE TRIGGER on_profile_create_preferences AFTER INSERT ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.handle_new_notification_preferences();

-- COMMENT: TRIGGER on_profile_create_preferences ON profiles
COMMENT ON TRIGGER on_profile_create_preferences ON public.profiles IS 'Auto-creates default notification preferences for new users';

-- TRIGGER: profiles on_profile_status_change
CREATE TRIGGER on_profile_status_change AFTER UPDATE ON public.profiles FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION public.log_profile_changes();

-- TRIGGER: contributions protect_contribution_columns
CREATE TRIGGER protect_contribution_columns BEFORE UPDATE ON public.contributions FOR EACH ROW EXECUTE FUNCTION public.protect_contribution_columns();

-- TRIGGER: loans protect_loan_columns
CREATE TRIGGER protect_loan_columns BEFORE INSERT OR UPDATE ON public.loans FOR EACH ROW EXECUTE FUNCTION public.protect_loan_columns();

-- COMMENT: TRIGGER protect_loan_columns ON loans
COMMENT ON TRIGGER protect_loan_columns ON public.loans IS 'Forces end-user INSERTs to a pending application with no decided terms, and blocks end-user UPDATEs entirely. Raises 42501, which PostgREST maps to HTTP 403. See SYSTEM_ARCHITECTURE.md §5.';

-- TRIGGER: profiles protect_profile_columns
CREATE TRIGGER protect_profile_columns BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.protect_profile_columns();

-- COMMENT: TRIGGER protect_profile_columns ON profiles
COMMENT ON TRIGGER protect_profile_columns ON public.profiles IS 'Blocks end-user writes to status/role/member_no/email and the registration_* columns. Raises 42501, which PostgREST maps to HTTP 403. See SYSTEM_ARCHITECTURE.md §5.';

-- TRIGGER: profiles uncount_registration_application
CREATE TRIGGER uncount_registration_application AFTER DELETE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.uncount_registration_application();

-- FK CONSTRAINT: audit_log audit_log_actor_id_fkey
ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES public.profiles(id) ON DELETE SET NULL;

-- FK CONSTRAINT: contributions contributions_member_id_fkey
ALTER TABLE ONLY public.contributions
    ADD CONSTRAINT contributions_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: dividends dividends_member_id_fkey
ALTER TABLE ONLY public.dividends
    ADD CONSTRAINT dividends_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: loan_approvals loan_approvals_loan_id_fkey
ALTER TABLE ONLY public.loan_approvals
    ADD CONSTRAINT loan_approvals_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES public.loans(id) ON DELETE CASCADE;

-- FK CONSTRAINT: loan_approvals loan_approvals_officer_id_fkey
ALTER TABLE ONLY public.loan_approvals
    ADD CONSTRAINT loan_approvals_officer_id_fkey FOREIGN KEY (officer_id) REFERENCES public.admin_profiles(id) ON DELETE RESTRICT;

-- FK CONSTRAINT: loan_guarantors loan_guarantors_loan_id_fkey
ALTER TABLE ONLY public.loan_guarantors
    ADD CONSTRAINT loan_guarantors_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES public.loans(id) ON DELETE CASCADE;

-- FK CONSTRAINT: loan_installments loan_installments_loan_id_fkey
ALTER TABLE ONLY public.loan_installments
    ADD CONSTRAINT loan_installments_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES public.loans(id) ON DELETE CASCADE;

-- FK CONSTRAINT: loans loans_member_id_fkey
ALTER TABLE ONLY public.loans
    ADD CONSTRAINT loans_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: message_replies message_replies_message_id_fkey
ALTER TABLE ONLY public.message_replies
    ADD CONSTRAINT message_replies_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

-- FK CONSTRAINT: message_replies message_replies_sender_id_fkey
ALTER TABLE ONLY public.message_replies
    ADD CONSTRAINT message_replies_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: messages messages_member_id_fkey
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: notification_devices notification_devices_member_id_fkey
ALTER TABLE ONLY public.notification_devices
    ADD CONSTRAINT notification_devices_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: notification_logs notification_logs_recipient_id_fkey
ALTER TABLE ONLY public.notification_logs
    ADD CONSTRAINT notification_logs_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES public.profiles(id) ON DELETE SET NULL;

-- FK CONSTRAINT: notification_preferences notification_preferences_member_id_fkey
ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: notifications notifications_member_id_fkey
ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: payment_attempts payment_attempts_member_id_fkey
ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- FK CONSTRAINT: profiles profiles_registration_window_id_fkey
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_registration_window_id_fkey FOREIGN KEY (registration_window_id) REFERENCES public.registration_windows(id) ON DELETE SET NULL;

-- FK CONSTRAINT: registration_windows registration_windows_created_by_fkey
ALTER TABLE ONLY public.registration_windows
    ADD CONSTRAINT registration_windows_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.admin_profiles(id) ON DELETE SET NULL;

-- FK CONSTRAINT: transactions transactions_contribution_id_fkey
ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_contribution_id_fkey FOREIGN KEY (contribution_id) REFERENCES public.contributions(id) ON DELETE SET NULL;

-- FK CONSTRAINT: transactions transactions_loan_id_fkey
ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES public.loans(id) ON DELETE SET NULL;

-- FK CONSTRAINT: transactions transactions_member_id_fkey
ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_member_id_fkey FOREIGN KEY (member_id) REFERENCES public.profiles(id) ON DELETE CASCADE;

-- ROW SECURITY: admin_profiles
ALTER TABLE public.admin_profiles ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: announcements
ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: audit_log
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: contributions
ALTER TABLE public.contributions ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: dividends
ALTER TABLE public.dividends ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: loan_approvals
ALTER TABLE public.loan_approvals ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: loan_guarantors
ALTER TABLE public.loan_guarantors ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: loan_installments
ALTER TABLE public.loan_installments ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: loans
ALTER TABLE public.loans ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: message_replies
ALTER TABLE public.message_replies ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: messages
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: notification_devices
ALTER TABLE public.notification_devices ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: notification_logs
ALTER TABLE public.notification_logs ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: notification_preferences
ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: notifications
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: payment_attempts
ALTER TABLE public.payment_attempts ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: profiles
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: registration_windows
ALTER TABLE public.registration_windows ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: transactions
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;

--
-- PostgreSQL database dump complete
--

