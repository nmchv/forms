-- Цифровой помощник учителя (nmchv Assistant).
-- Таблицы: уведомления, инструкции, обращения в поддержку.
-- Выполните в Supabase Dashboard → SQL Editor.

-- ---------- Уведомления ассистента ----------

CREATE TABLE IF NOT EXISTS public.assistant_notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  type         text NOT NULL DEFAULT 'info' CHECK (length(btrim(type)) > 0 AND length(type) <= 50),
  title        text NOT NULL CHECK (length(btrim(title)) > 0 AND length(title) <= 200),
  body         text CHECK (length(body) <= 1000),
  link         text,
  read_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.assistant_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.assistant_notifications FROM anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='assistant_notifications' AND policyname='assistant_notifications_own_select'
  ) THEN
    CREATE POLICY assistant_notifications_own_select
    ON public.assistant_notifications FOR SELECT TO authenticated
    USING (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='assistant_notifications' AND policyname='assistant_notifications_own_insert'
  ) THEN
    CREATE POLICY assistant_notifications_own_insert
    ON public.assistant_notifications FOR INSERT TO authenticated
    WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

GRANT SELECT, INSERT ON public.assistant_notifications TO authenticated;

-- ---------- Инструкции ассистента (база знаний) ----------

CREATE TABLE IF NOT EXISTS public.assistant_instructions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category    text NOT NULL CHECK (length(btrim(category)) > 0 AND length(category) <= 100),
  title       text NOT NULL CHECK (length(btrim(title)) > 0 AND length(title) <= 200),
  content     text NOT NULL CHECK (length(btrim(content)) > 0),
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.assistant_instructions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.assistant_instructions FROM anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='assistant_instructions' AND policyname='assistant_instructions_own_select'
  ) THEN
    CREATE POLICY assistant_instructions_own_select
    ON public.assistant_instructions FOR SELECT TO authenticated
    USING (is_active);
  END IF;
END $$;

GRANT SELECT ON public.assistant_instructions TO authenticated;

-- ---------- Обращения в поддержку ----------

CREATE TABLE IF NOT EXISTS public.assistant_support_tickets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  category    text NOT NULL CHECK (length(btrim(category)) > 0 AND length(category) <= 100),
  title       text NOT NULL CHECK (length(btrim(title)) > 0 AND length(title) <= 200),
  description text NOT NULL CHECK (length(btrim(description)) > 0 AND length(description) <= 4000),
  form_id     uuid REFERENCES public.forms_forms(id) ON DELETE SET NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.assistant_support_tickets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.assistant_support_tickets FROM anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='assistant_support_tickets' AND policyname='assistant_support_tickets_own_select'
  ) THEN
    CREATE POLICY assistant_support_tickets_own_select
    ON public.assistant_support_tickets FOR SELECT TO authenticated
    USING (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='assistant_support_tickets' AND policyname='assistant_support_tickets_own_insert'
  ) THEN
    CREATE POLICY assistant_support_tickets_own_insert
    ON public.assistant_support_tickets FOR INSERT TO authenticated
    WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

GRANT SELECT, INSERT ON public.assistant_support_tickets TO authenticated;

-- ---------- RPC для клиента ----------

CREATE OR REPLACE FUNCTION public.assistant_notifications_list()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', n.id, 'type', n.type, 'title', n.title, 'body', n.body,
      'link', n.link, 'read_at', n.read_at, 'created_at', n.created_at
    ) ORDER BY n.created_at DESC), '[]'::jsonb)
    FROM public.assistant_notifications n
    WHERE n.user_id = me
  );
END $$;

CREATE OR REPLACE FUNCTION public.assistant_notifications_mark_read(p_ids uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  UPDATE public.assistant_notifications n
  SET read_at = now()
  WHERE n.id = ANY(p_ids) AND n.user_id = me AND n.read_at IS NULL;
END $$;

CREATE OR REPLACE FUNCTION public.assistant_instructions_list()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'category', i.category, 'title', i.title,
      'content', i.content, 'sort_order', i.sort_order
    ) ORDER BY i.sort_order ASC, i.title ASC), '[]'::jsonb)
    FROM public.assistant_instructions i
    WHERE i.is_active
  );
END $$;

CREATE OR REPLACE FUNCTION public.assistant_support_create(p_category text, p_title text, p_description text, p_form_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid(); v uuid;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF length(btrim(p_category)) = 0 OR length(p_category) > 100 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  IF length(btrim(p_title)) = 0 OR length(p_title) > 200 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  IF length(btrim(p_description)) = 0 OR length(p_description) > 4000 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  INSERT INTO public.assistant_support_tickets (user_id, category, title, description, form_id)
  VALUES (me, p_category, p_title, p_description, p_form_id)
  RETURNING id INTO v;
  RETURN v;
END $$;

-- Права на выполнение функций
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'assistant\_%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.signature);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
