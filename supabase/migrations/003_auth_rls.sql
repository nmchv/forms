-- RLS политики для таблиц авторизации (user_roles, super_admin_accounts).
-- Выполните в Supabase Dashboard → SQL Editor.

ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'user_roles' AND policyname = 'user_roles_own_select'
  ) THEN
    CREATE POLICY user_roles_own_select
    ON public.user_roles
    FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);
  END IF;
END $$;

GRANT SELECT ON public.user_roles TO authenticated;

ALTER TABLE public.super_admin_accounts ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'super_admin_accounts' AND policyname = 'super_admin_accounts_own_select'
  ) THEN
    CREATE POLICY super_admin_accounts_own_select
    ON public.super_admin_accounts
    FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);
  END IF;
END $$;

GRANT SELECT ON public.super_admin_accounts TO authenticated;
