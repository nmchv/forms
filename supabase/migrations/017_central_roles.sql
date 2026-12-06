-- 017: централизованные роли NMCHV вместо tutor_user_roles; удаление форм.
--
-- Что было не так (миграции 004, 010–012):
--   * forms_live_create проверяла таблицу tutor_user_roles сервиса Tutor (роли student | tutor | admin).
--     У неё нет значения teacher, поэтому учитель из централизованной user_roles не мог создать форму,
--     хотя интерфейс показывал ему конструктор; значения tutor/admin при этом давали право создавать формы;
--   * проверка super_admin_accounts зависела от колонки singleton и дублировалась в каждой функции.
--
-- Теперь единый источник истины:
--   student | teacher  — public.user_roles (назначает Control Center);
--   super_admin        — public.super_admin_accounts (единственный главный администратор), записи
--                        в user_roles для него не требуются;
--   любое другое значение роли (в том числе super_admin в user_roles, tutor, admin) прав не даёт.
--
-- Зависимости центральной БД (должны быть применены раньше): user_roles, super_admin_accounts
-- (nmchv/account), cc_maintenance_gate (nmchv/admin, миграции 0006–0011).
-- Выполняется в Supabase Dashboard → SQL Editor после миграции 016.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.user_roles') IS NULL OR to_regclass('public.super_admin_accounts') IS NULL THEN
    RAISE EXCEPTION 'Нет таблиц user_roles / super_admin_accounts: сначала примените миграции центральной БД (репозиторий nmchv/account)';
  END IF;
  IF to_regprocedure('public.cc_maintenance_gate(text)') IS NULL THEN
    RAISE EXCEPTION 'Нет функции cc_maintenance_gate(text): сначала примените миграции Control Center (репозиторий nmchv/admin)';
  END IF;
  IF to_regprocedure('public.forms_live__assign_slug(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Сначала примените миграцию 016_short_links.sql';
  END IF;
END $$;

-- ---------- Роли ----------

CREATE OR REPLACE FUNCTION public.forms_live__is_super_admin(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_user IS NOT NULL AND EXISTS (SELECT 1 FROM public.super_admin_accounts s WHERE s.user_id = p_user)
$$;

-- Роль пользователя: 'super_admin' | 'teacher' | 'student' | NULL (роль не назначена или значение недопустимо).
CREATE OR REPLACE FUNCTION public.forms_live__role(p_user uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN p_user IS NULL THEN NULL
    WHEN public.forms_live__is_super_admin(p_user) THEN 'super_admin'
    ELSE (SELECT ur.role FROM public.user_roles ur WHERE ur.user_id = p_user AND ur.role IN ('student', 'teacher'))
  END
$$;

CREATE OR REPLACE FUNCTION public.forms_live__can_create(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(public.forms_live__role(p_user) IN ('teacher', 'super_admin'), false)
$$;

-- ---------- Создание формы ----------

CREATE OR REPLACE FUNCTION public.forms_live_create(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := forms_live__require_user();
  v_kind text := p ->> 'kind';
  v_title text := btrim(coalesce(p ->> 'title', ''), E' \t\r\n');
  v_closes timestamptz := (p ->> 'closes_at')::timestamptz;
  v_limit integer := (p ->> 'time_limit_minutes')::integer;
  v_request uuid := (p ->> 'request_id')::uuid;
  v_allow_anonymous boolean := coalesce((p ->> 'allow_anonymous')::boolean, false);
  v_form uuid; v_question uuid; v_option text;
  q jsonb; o jsonb; q_pos integer := 0; o_pos integer;
  q_type text; q_points integer; keys jsonb; correct_count integer; filled integer;
BEGIN
  -- Роль берётся из централизованной структуры NMCHV (user_roles + super_admin_accounts), а не из tutor_user_roles.
  IF NOT public.forms_live__can_create(me) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_request IS NULL THEN RAISE EXCEPTION 'invalid_data'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(me::text || v_request::text, 0));
  SELECT form_id INTO v_form FROM forms_live_settings WHERE owner_id = me AND request_id = v_request;
  IF FOUND THEN RETURN v_form; END IF;

  IF v_kind IS NULL OR v_kind NOT IN ('form', 'test') OR v_title = '' OR length(v_title) > 200
     OR length(coalesce(p ->> 'description', '')) > 2000
     OR jsonb_typeof(p -> 'questions') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p -> 'questions') NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid_data';
  END IF;
  IF v_closes IS NOT NULL AND v_closes <= now() THEN RAISE EXCEPTION 'closes_in_past'; END IF;
  IF v_kind = 'form' THEN v_limit := NULL; END IF;
  IF v_kind = 'test' THEN v_allow_anonymous := false; END IF;

  INSERT INTO forms_forms (title, description, form_type, status, owner_id)
  VALUES (v_title, btrim(coalesce(p ->> 'description', ''), E' \t\r\n'),
          CASE v_kind WHEN 'test' THEN 'quiz' ELSE 'survey' END, 'draft', me)
  RETURNING id INTO v_form;

  INSERT INTO forms_live_settings (form_id, owner_id, kind, closes_at, time_limit_minutes, request_id, allow_anonymous)
  VALUES (v_form, me, v_kind, v_closes, v_limit, v_request, v_allow_anonymous);

  FOR q IN SELECT * FROM jsonb_array_elements(p -> 'questions') LOOP
    q_type := q ->> 'type';
    q_points := CASE WHEN v_kind = 'test' THEN coalesce((q ->> 'points')::integer, 1) ELSE 1 END;
    IF q_type IS NULL OR q_type NOT IN ('short_text', 'long_text', 'single_choice', 'multiple_choice')
       OR btrim(coalesce(q ->> 'title', ''), E' \t\r\n') = '' OR length(q ->> 'title') > 1000
       OR q_points NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_data';
    END IF;

    EXECUTE format(
      'INSERT INTO forms_questions (form_id, section_id, title, description, type, position, is_required, points, settings)
       VALUES ($1, NULL, $2, $3, %L, $4, $5, $6, ''{}'') RETURNING id', q_type)
    INTO v_question
    USING v_form, btrim(q ->> 'title', E' \t\r\n'), coalesce(q ->> 'description', ''), q_pos,
          coalesce((q ->> 'required')::boolean, false), q_points;
    q_pos := q_pos + 1;
    keys := '[]'::jsonb;

    IF q_type IN ('single_choice', 'multiple_choice') THEN
      IF jsonb_typeof(q -> 'options') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid_data'; END IF;
      o_pos := 0; correct_count := 0;
      FOR o IN SELECT * FROM jsonb_array_elements(q -> 'options') LOOP
        IF btrim(coalesce(o ->> 'text', ''), E' \t\r\n') = '' OR length(o ->> 'text') > 500 THEN
          RAISE EXCEPTION 'invalid_data';
        END IF;
        INSERT INTO forms_question_options (question_id, text, position, settings)
        VALUES (v_question, btrim(o ->> 'text', E' \t\r\n'), o_pos, '{}')
        RETURNING id::text INTO v_option;
        o_pos := o_pos + 1;
        IF coalesce((o ->> 'correct')::boolean, false) THEN
          keys := keys || to_jsonb(v_option);
          correct_count := correct_count + 1;
        END IF;
      END LOOP;
      IF o_pos NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'invalid_data'; END IF;
      IF v_kind = 'test' AND (correct_count = 0 OR (q_type = 'single_choice' AND correct_count <> 1)) THEN
        RAISE EXCEPTION 'invalid_data';
      END IF;
    ELSIF q_type = 'short_text' AND v_kind = 'test' THEN
      IF jsonb_typeof(q -> 'accepted') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid_data'; END IF;
      SELECT coalesce(jsonb_agg(btrim(t, E' \t\r\n')), '[]'::jsonb), count(*) INTO keys, filled
      FROM jsonb_array_elements_text(q -> 'accepted') t WHERE forms_live__norm(t) <> '';
      IF filled = 0 THEN RAISE EXCEPTION 'invalid_data'; END IF;
    END IF;

    IF v_kind = 'test' AND q_type <> 'long_text' THEN
      INSERT INTO forms_live_keys (question_id, correct) VALUES (v_question, keys);
    END IF;
  END LOOP;

  -- Короткая ссылка: префикс + 3 символа [A-Z0-9], уникальность и повторы — в forms_live__assign_slug.
  PERFORM public.forms_live__assign_slug(v_form);

  RETURN v_form;
END $$;

-- ---------- Удаление формы ----------

-- Только владелец. Базовые таблицы forms_* принадлежат центральной БД, поэтому порядок удаления явный
-- и не зависит от того, какие у них внешние ключи (CASCADE или RESTRICT).
CREATE OR REPLACE FUNCTION public.forms_live_delete(p_form uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM forms_live__require_owner(p_form);
  DELETE FROM forms_live_attempts WHERE form_id = p_form;
  DELETE FROM forms_live_keys WHERE question_id IN (SELECT id FROM forms_questions WHERE form_id = p_form);
  DELETE FROM forms_question_options WHERE question_id IN (SELECT id FROM forms_questions WHERE form_id = p_form);
  DELETE FROM forms_questions WHERE form_id = p_form;
  DELETE FROM forms_live_settings WHERE form_id = p_form;
  DELETE FROM forms_forms WHERE id = p_form;
END $$;

-- ---------- Обращение в поддержку: только по своей форме ----------

CREATE OR REPLACE FUNCTION public.assistant_support_create(p_category text, p_title text, p_description text, p_form_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := auth.uid();
  v uuid;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  IF NOT public.cc_maintenance_gate('forms') THEN RAISE EXCEPTION 'service_access_required'; END IF;
  IF length(btrim(coalesce(p_category, ''))) = 0 OR length(p_category) > 100 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  IF length(btrim(coalesce(p_title, ''))) = 0 OR length(p_title) > 200 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  IF length(btrim(coalesce(p_description, ''))) = 0 OR length(p_description) > 4000 THEN RAISE EXCEPTION 'invalid_data'; END IF;
  -- чужой form_id не принимаем: иначе по ошибке внешнего ключа можно проверять существование чужих форм
  IF p_form_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.forms_live_settings s WHERE s.form_id = p_form_id AND s.owner_id = me
  ) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  INSERT INTO public.assistant_support_tickets (user_id, category, title, description, form_id)
  VALUES (me, p_category, p_title, p_description, p_form_id)
  RETURNING id INTO v;
  RETURN v;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
