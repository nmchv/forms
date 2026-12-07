-- 019: окно помощника — удаление уведомлений и поддержка через форму, которую закрепляет суперадмин.
--
-- Что добавлено:
--   * assistant_notifications_delete(uuid[]) — пользователь удаляет свои уведомления (прямой DELETE закрыт 018);
--   * forms_support_config — какая именно форма служит формой поддержки (одна запись, назначает суперадмин);
--   * forms_support_get() — для окна помощника: описание закреплённой формы и данные автора (имя, почта);
--   * forms_support_submit(jsonb) — отправка обращения: id, имя, логин и почта автора подставляет СЕРВЕР
--     из сессии, пользователь их не вводит и подделать не может; не больше 5 обращений в час;
--   * forms_support_set(uuid) — суперадмин закрепляет свою форму (NULL — снять);
--   * forms_support_inbox() / forms_support_mark(uuid, boolean) — суперадмин читает обращения и отмечает обработанные.
--
-- Обращения хранятся отдельно от forms_live_attempts: там действует правило «одна попытка на человека»,
-- а в поддержку писать можно много раз. Тексты вопросов и ответов сохраняются как есть (items), поэтому
-- обращение остаётся читаемым, даже если закреплённую форму потом удалили или заменили.
-- Старая таблица assistant_support_tickets и функция assistant_support_create не удаляются, но окно помощника
-- ими больше не пользуется.
--
-- Выполняется в Supabase Dashboard → SQL Editor после миграции 018.

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.forms_live__is_super_admin(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Сначала примените миграцию 017_central_roles.sql';
  END IF;
  IF to_regprocedure('public.forms_live__protect_columns()') IS NULL THEN
    RAISE EXCEPTION 'Сначала примените миграцию 018_rls_hardening.sql';
  END IF;
END $$;

-- ---------- Уведомления: удаление ----------

CREATE OR REPLACE FUNCTION public.assistant_notifications_delete(p_ids uuid[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid(); n integer;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN RETURN 0; END IF;
  IF cardinality(p_ids) > 1000 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  DELETE FROM public.assistant_notifications WHERE user_id = me AND id = ANY (p_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- ---------- Поддержка: таблицы ----------

CREATE TABLE IF NOT EXISTS public.forms_support_config (
  singleton  boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  form_id    uuid REFERENCES public.forms_forms(id) ON DELETE SET NULL,
  set_by     uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.forms_support_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id         uuid REFERENCES public.forms_forms(id) ON DELETE SET NULL,
  form_title      text NOT NULL,
  user_id         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  author_name     text,
  author_username text,
  author_email    text,
  items           jsonb NOT NULL,   -- [{ "question": "...", "answer": "..." }]
  created_at      timestamptz NOT NULL DEFAULT now(),
  handled_at      timestamptz
);
CREATE INDEX IF NOT EXISTS forms_support_messages_created_idx ON public.forms_support_messages (created_at DESC);
CREATE INDEX IF NOT EXISTS forms_support_messages_user_idx ON public.forms_support_messages (user_id, created_at DESC);

ALTER TABLE public.forms_support_config   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forms_support_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.forms_support_config, public.forms_support_messages FROM PUBLIC, anon, authenticated;

-- После отправки менять можно только отметку «обработано». Исключение: form_id и user_id обнуляются сами
-- (ON DELETE SET NULL), когда удаляют форму или аккаунт, — само обращение при этом остаётся.
CREATE OR REPLACE FUNCTION public.forms_support__protect()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.form_title IS DISTINCT FROM OLD.form_title
     OR NEW.author_name IS DISTINCT FROM OLD.author_name
     OR NEW.author_username IS DISTINCT FROM OLD.author_username
     OR NEW.author_email IS DISTINCT FROM OLD.author_email
     OR NEW.items IS DISTINCT FROM OLD.items
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.form_id IS DISTINCT FROM OLD.form_id AND NEW.form_id IS NOT NULL)
     OR (NEW.user_id IS DISTINCT FROM OLD.user_id AND NEW.user_id IS NOT NULL) THEN
    RAISE EXCEPTION 'immutable_field' USING ERRCODE = '42501', DETAIL = 'forms_support_messages';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS forms_support_messages_protect ON public.forms_support_messages;
CREATE TRIGGER forms_support_messages_protect BEFORE UPDATE ON public.forms_support_messages
  FOR EACH ROW EXECUTE FUNCTION public.forms_support__protect();

-- ---------- Поддержка: функции ----------

-- Закреплённая форма и автор. Любой вошедший пользователь; form_id = NULL, если форма не закреплена.
CREATE OR REPLACE FUNCTION public.forms_support_get()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := auth.uid();
  v_form uuid; f record; u record;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF NOT public.cc_maintenance_gate('forms') THEN RAISE EXCEPTION 'service_access_required'; END IF;

  SELECT c.form_id INTO v_form FROM public.forms_support_config c WHERE c.singleton;
  SELECT coalesce(nullif(btrim(p.display_name), ''), nullif(btrim(p.username), '')) AS name, usr.email
  INTO u
  FROM auth.users usr LEFT JOIN public.profiles p ON p.id = usr.id
  WHERE usr.id = me;

  IF v_form IS NULL THEN
    RETURN jsonb_build_object('form_id', NULL, 'is_admin', public.forms_live__is_super_admin(me),
      'author', jsonb_build_object('name', u.name, 'email', u.email));
  END IF;

  SELECT title, description INTO f FROM public.forms_forms WHERE id = v_form;
  RETURN jsonb_build_object(
    'form_id', v_form, 'title', f.title, 'description', f.description,
    'is_admin', public.forms_live__is_super_admin(me),
    'author', jsonb_build_object('name', u.name, 'email', u.email),
    'questions', public.forms_live__questions(v_form));
END $$;

-- Суперадмин закрепляет СВОЮ форму-анкету (kind = 'form'); NULL снимает закрепление.
CREATE OR REPLACE FUNCTION public.forms_support_set(p_form uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid(); v_kind text;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF NOT public.forms_live__is_super_admin(me) THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF p_form IS NOT NULL THEN
    SELECT s.kind INTO v_kind FROM public.forms_live_settings s WHERE s.form_id = p_form AND s.owner_id = me;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
    IF v_kind <> 'form' THEN RAISE EXCEPTION 'invalid_data'; END IF;
  END IF;
  INSERT INTO public.forms_support_config (singleton, form_id, set_by, updated_at)
  VALUES (true, p_form, me, now())
  ON CONFLICT (singleton) DO UPDATE SET form_id = EXCLUDED.form_id, set_by = me, updated_at = now();
END $$;

-- Отправка обращения. Автора определяет сервер по сессии; ответы проверяются по вопросам закреплённой формы.
CREATE OR REPLACE FUNCTION public.forms_support_submit(p_answers jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := auth.uid();
  v_form uuid; v_title text; cleaned jsonb; v_items jsonb; v_id uuid; admin_id uuid;
  u record;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF NOT public.cc_maintenance_gate('forms') THEN RAISE EXCEPTION 'service_access_required'; END IF;

  SELECT c.form_id INTO v_form FROM public.forms_support_config c WHERE c.singleton;
  IF v_form IS NULL THEN RAISE EXCEPTION 'support_unavailable'; END IF;
  SELECT f.title INTO v_title FROM public.forms_forms f WHERE f.id = v_form;
  IF v_title IS NULL THEN RAISE EXCEPTION 'support_unavailable'; END IF;

  -- защита от спама: не больше 5 обращений в час с одного аккаунта
  PERFORM pg_advisory_xact_lock(hashtextextended('support:' || me::text, 0));
  IF (SELECT count(*) FROM public.forms_support_messages m
      WHERE m.user_id = me AND m.created_at > now() - interval '1 hour') >= 5 THEN
    RAISE EXCEPTION 'rate_limited';
  END IF;

  cleaned := public.forms_live__clean(v_form, p_answers);
  IF cleaned = '{}'::jsonb THEN RAISE EXCEPTION 'invalid_data'; END IF;
  IF EXISTS (SELECT 1 FROM public.forms_questions q WHERE q.form_id = v_form AND q.is_required AND NOT cleaned ? q.id::text) THEN
    RAISE EXCEPTION 'required_missing';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'question', q.title,
           'answer', CASE
             WHEN jsonb_typeof(cleaned -> q.id::text) = 'array' THEN
               (SELECT string_agg(o.text, ', ' ORDER BY o.position)
                FROM public.forms_question_options o
                WHERE o.question_id = q.id AND (cleaned -> q.id::text) ? o.id::text)
             ELSE cleaned ->> q.id::text
           END) ORDER BY q.position), '[]'::jsonb)
  INTO v_items
  FROM public.forms_questions q
  WHERE q.form_id = v_form AND cleaned ? q.id::text;

  SELECT coalesce(nullif(btrim(p.display_name), ''), nullif(btrim(p.username), '')) AS name, p.username, usr.email
  INTO u
  FROM auth.users usr LEFT JOIN public.profiles p ON p.id = usr.id
  WHERE usr.id = me;

  INSERT INTO public.forms_support_messages (form_id, form_title, user_id, author_name, author_username, author_email, items)
  VALUES (v_form, v_title, me, u.name, u.username, u.email, v_items)
  RETURNING id INTO v_id;

  -- уведомление суперадмину; сбой здесь не должен отменять само обращение
  SELECT s.user_id INTO admin_id FROM public.super_admin_accounts s LIMIT 1;
  IF admin_id IS NOT NULL AND admin_id <> me THEN
    BEGIN
      INSERT INTO public.assistant_notifications (user_id, type, title, body, link)
      VALUES (admin_id, 'support', 'Новое обращение в поддержку',
              left(coalesce(u.name, u.email, 'Пользователь'), 200), '/?assistant=support');
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  RETURN v_id;
END $$;

-- Обращения читает только суперадмин; последние 200.
CREATE OR REPLACE FUNCTION public.forms_support_inbox()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF NOT public.forms_live__is_super_admin(me) THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'form_title', m.form_title, 'user_id', m.user_id,
      'name', m.author_name, 'username', m.author_username, 'email', m.author_email,
      'items', m.items, 'created_at', m.created_at, 'handled_at', m.handled_at
    ) ORDER BY m.created_at DESC), '[]'::jsonb)
    FROM (SELECT * FROM public.forms_support_messages ORDER BY created_at DESC LIMIT 200) m
  );
END $$;

CREATE OR REPLACE FUNCTION public.forms_support_mark(p_id uuid, p_done boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := auth.uid();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF NOT public.forms_live__is_super_admin(me) THEN RAISE EXCEPTION 'forbidden'; END IF;
  UPDATE public.forms_support_messages SET handled_at = CASE WHEN p_done THEN now() ELSE NULL END WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
END $$;

-- ---------- Права ----------

DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature, p.proname
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (p.proname LIKE 'forms\_support\_%' OR p.proname = 'assistant_notifications_delete')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.signature);
    -- служебные функции (с «__» в имени, например триггеры) клиентам не выдаются
    IF f.proname NOT LIKE '%\_\_%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.signature);
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
