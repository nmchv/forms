-- Три вида форм:
--   анкета           — kind = 'form', allow_anonymous = false — только для пользователей экосистемы;
--   тест             — kind = 'test'                          — только для пользователей экосистемы;
--   обратная связь   — kind = 'form', allow_anonymous = true  — без регистрации, по электронной почте.
--
-- Исправления анонимного прохождения:
--  1) Раньше все анонимы одной формы делили одну незавершённую попытку (user_id IS NULL AND email IS NULL),
--     поэтому ответы разных людей смешивались. Теперь у каждого посетителя свой случайный токен,
--     который браузер хранит у себя; попытка ищется по (form_id, anon_token).
--  2) После отправки состояние искало попытку с email IS NULL AND submitted_at IS NULL, не находило её
--     и возвращало status = 'ready' — сайт показывал экран «Начать тест». Теперь возвращается 'submitted'.
--  3) Анонимные функции не проверяли тип формы: через API можно было анонимно пройти тест или анкету.
--     Теперь они работают только для форм обратной связи (kind = 'form' AND allow_anonymous).

ALTER TABLE public.forms_live_attempts
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS anon_token uuid;

-- «Одна попытка на пользователя»: в 009 ограничение было записано с синтаксической ошибкой.
-- Нужен обычный уникальный индекс (form_id, user_id): с ним работает ON CONFLICT в forms_live_state,
-- а строки анонимов (user_id NULL) друг другу не мешают. Частичный индекс для ON CONFLICT не подходит.
DO $$
DECLARE has_full boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = 'public.forms_live_attempts'::regclass AND i.indisunique AND i.indpred IS NULL
      AND i.indkey::int2[] = ARRAY[
        (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.forms_live_attempts'::regclass AND attname = 'form_id'),
        (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.forms_live_attempts'::regclass AND attname = 'user_id')]::int2[]
  ) INTO has_full;
  IF has_full THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM public.forms_live_attempts WHERE user_id IS NOT NULL
    GROUP BY form_id, user_id HAVING count(*) > 1
  ) THEN
    RAISE WARNING 'У некоторых пользователей несколько попыток одной формы — индекс не создан, проверьте forms_live_attempts';
    RETURN;
  END IF;
  DROP INDEX IF EXISTS public.forms_live_attempts_one_per_user;
  CREATE UNIQUE INDEX forms_live_attempts_one_per_user ON public.forms_live_attempts (form_id, user_id);
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS forms_live_attempts_anon_token_uidx
  ON public.forms_live_attempts (form_id, anon_token) WHERE anon_token IS NOT NULL;

DROP FUNCTION IF EXISTS public.forms_live_state_anonymous(uuid, boolean);
DROP FUNCTION IF EXISTS public.forms_live_save_anonymous(uuid, jsonb);
DROP FUNCTION IF EXISTS public.forms_live_submit_anonymous(uuid, text, jsonb);

-- Проверка, что форму можно заполнять без входа.
CREATE OR REPLACE FUNCTION public.forms_live__require_feedback(p_form uuid)
RETURNS public.forms_live_settings LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE s forms_live_settings;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF s.kind <> 'form' OR NOT s.allow_anonymous THEN RAISE EXCEPTION 'auth_required'; END IF;
  RETURN s;
END $$;

CREATE OR REPLACE FUNCTION public.forms_live_state_anonymous(p_form uuid, p_token uuid, p_start boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s forms_live_settings := forms_live__require_feedback(p_form);
  f record; a forms_live_attempts; is_closed boolean; result jsonb;
BEGIN
  IF p_token IS NULL THEN RAISE EXCEPTION 'invalid_data'; END IF;
  SELECT title, description INTO f FROM forms_forms WHERE id = p_form;
  is_closed := s.closes_at IS NOT NULL AND now() >= s.closes_at;

  IF p_start AND NOT is_closed THEN
    INSERT INTO forms_live_attempts (form_id, user_id, anon_token, started_at)
    VALUES (p_form, NULL, p_token, now())
    ON CONFLICT DO NOTHING;
  END IF;

  SELECT * INTO a FROM forms_live_attempts WHERE form_id = p_form AND anon_token = p_token;

  result := jsonb_build_object(
    'title', f.title, 'description', f.description, 'kind', s.kind, 'allow_anonymous', true,
    'closes_at', s.closes_at, 'time_limit_minutes', NULL, 'server_now', now(),
    'question_count', (SELECT count(*) FROM forms_questions WHERE form_id = p_form));

  IF a.submitted_at IS NOT NULL THEN
    RETURN result || jsonb_build_object('status', 'submitted', 'submitted_at', a.submitted_at,
      'timed_out', false, 'score', NULL, 'max_score', NULL, 'review', NULL);
  END IF;
  IF is_closed THEN RETURN result || jsonb_build_object('status', 'closed'); END IF;
  IF a.id IS NULL THEN RETURN result || jsonb_build_object('status', 'ready'); END IF;

  RETURN result || jsonb_build_object('status', 'active',
    'deadline', s.closes_at, 'answers', a.answers, 'questions', forms_live__questions(p_form));
END $$;

CREATE OR REPLACE FUNCTION public.forms_live_save_anonymous(p_form uuid, p_token uuid, p_answers jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s forms_live_settings := forms_live__require_feedback(p_form);
BEGIN
  IF s.closes_at IS NOT NULL AND now() >= s.closes_at THEN RETURN false; END IF;
  UPDATE forms_live_attempts SET answers = forms_live__clean(p_form, p_answers)
  WHERE form_id = p_form AND anon_token = p_token AND submitted_at IS NULL;
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.forms_live_submit_anonymous(p_form uuid, p_token uuid, p_email text, p_answers jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s forms_live_settings := forms_live__require_feedback(p_form);
  a forms_live_attempts; cleaned jsonb; v_email text := lower(btrim(coalesce(p_email, '')));
BEGIN
  IF p_token IS NULL OR length(v_email) > 320 OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN
    RAISE EXCEPTION 'invalid_data';
  END IF;
  IF s.closes_at IS NOT NULL AND now() >= s.closes_at THEN RAISE EXCEPTION 'closed'; END IF;

  INSERT INTO forms_live_attempts (form_id, user_id, anon_token, started_at)
  VALUES (p_form, NULL, p_token, now())
  ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM forms_live_attempts WHERE form_id = p_form AND anon_token = p_token FOR UPDATE;
  IF a.submitted_at IS NOT NULL THEN RETURN forms_live_state_anonymous(p_form, p_token); END IF;

  cleaned := forms_live__clean(p_form, p_answers);
  IF EXISTS (SELECT 1 FROM forms_questions WHERE form_id = p_form AND is_required AND NOT cleaned ? id::text) THEN
    RAISE EXCEPTION 'required_missing';
  END IF;

  UPDATE forms_live_attempts
  SET answers = cleaned, email = v_email, submitted_at = now(), timed_out = false
  WHERE id = a.id;
  RETURN forms_live_state_anonymous(p_form, p_token);
END $$;

REVOKE ALL ON FUNCTION public.forms_live__require_feedback(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.forms_live_state_anonymous(uuid, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.forms_live_save_anonymous(uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.forms_live_submit_anonymous(uuid, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.forms_live_state_anonymous(uuid, uuid, boolean) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forms_live_save_anonymous(uuid, uuid, jsonb) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forms_live_submit_anonymous(uuid, uuid, text, jsonb) TO anon, authenticated;

-- Публичная информация о форме: тип для страницы прохождения (обратная связь отличается от анкеты).
CREATE OR REPLACE FUNCTION public.forms_live_form_public(p_form uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'kind', s.kind,
    'allow_anonymous', s.kind = 'form' AND s.allow_anonymous,
    'title', f.title
  )
  FROM forms_live_settings s
  JOIN forms_forms f ON f.id = p_form
  WHERE s.form_id = p_form;
$$;
REVOKE ALL ON FUNCTION public.forms_live_form_public(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.forms_live_form_public(uuid) TO anon, authenticated;

-- Список «Мои формы»: отдаём признак формы обратной связи, чтобы показать её тип.
CREATE OR REPLACE FUNCTION public.forms_live_my()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := forms_live__require_user(); r record;
BEGIN
  FOR r IN SELECT form_id FROM forms_live_settings WHERE owner_id = me LOOP
    PERFORM forms_live__expire(r.form_id);
  END LOOP;
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', s.form_id, 'slug', f.slug, 'title', f.title, 'kind', s.kind, 'created_at', s.created_at,
      'allow_anonymous', s.kind = 'form' AND s.allow_anonymous,
      'closes_at', s.closes_at, 'time_limit_minutes', s.time_limit_minutes,
      'is_closed', s.closes_at IS NOT NULL AND now() >= s.closes_at,
      'responses', (SELECT count(*) FROM forms_live_attempts a WHERE a.form_id = s.form_id AND a.submitted_at IS NOT NULL)
    ) ORDER BY s.created_at DESC), '[]'::jsonb)
    FROM forms_live_settings s JOIN forms_forms f ON f.id = s.form_id
    WHERE s.owner_id = me);
END $$;

NOTIFY pgrst, 'reload schema';
