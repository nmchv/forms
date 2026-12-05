-- Короткие ссылки на формы (forms.nmchv.ru/f/<slug>).
-- Хранение: колонка slug непосредственно в public.forms_forms — одна форма = один
-- постоянный короткий идентификатор, уникальность гарантирует индекс БД.
-- Выполняется в Supabase Dashboard → SQL Editor после миграции 011.

-- pgcrypto нужен для криптографически стойкой генерации идентификаторов.
-- В Supabase расширение ставится в схему extensions; функции вызываем с квалификацией схемы.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ---------- Структура ----------

ALTER TABLE public.forms_forms
  ADD COLUMN IF NOT EXISTS slug text;

-- slug уникален там, где задан (NULL допускает несколько — формы без 아직 сгенерированной ссылки).
CREATE UNIQUE INDEX IF NOT EXISTS forms_forms_slug_uidx
  ON public.forms_forms (slug);

-- ---------- RLS ----------

ALTER TABLE public.forms_forms ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'forms_forms' AND policyname = 'forms_forms_own_select'
  ) THEN
    CREATE POLICY forms_forms_own_select
    ON public.forms_forms
    FOR SELECT
    TO authenticated
    USING (auth.uid() = owner_id);
  END IF;
END $$;

-- Клиентская часть работает только через RPC-функции; прямого доступа к таблице не выдаём.
REVOKE ALL ON public.forms_forms FROM anon, authenticated;

-- ---------- Генератор коротких идентификаторов (сервер, криптостойкий генератор) ----------

-- 5 префиксов × 36^3 комбинаций = 233 280 возможных идентификаторов.
CREATE OR REPLACE FUNCTION public.forms_live__rand_slug()
RETURNS text LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  prefixes text[] := ARRAY['GEO', 'MAP', 'ATLAS', 'GRID', 'TERRA'];
  chars    text[] := ARRAY[
    'A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T','U','V','W','X','Y','Z',
    '0','1','2','3','4','5','6','7','8','9'
  ];
  b        bytea := extensions.gen_random_bytes(8);
  slug     text := '';
  i        integer;
BEGIN
  slug := prefixes[1 + (get_byte(b, 1) % 5)];
  FOR i IN 2..4 LOOP
    slug := slug || chars[1 + (get_byte(b, i) % 36)];
  END LOOP;
  RETURN slug;
END $$;

-- ---------- Миграция существующих форм ----------

-- Автоматически назначаем уникальные короткие идентификаторы всем уже созданным формам.
-- Формы, вопросы, ответы и идентификаторы форм не меняются.
DO $$
DECLARE
  r        record;
  v_slug   text;
  v_try    integer := 0;
BEGIN
  FOR r IN SELECT id FROM public.forms_forms WHERE slug IS NULL ORDER BY id LOOP
    v_try := 0;
    LOOP
      v_try := v_try + 1;
      IF v_try > 2000 THEN
        EXIT; -- на практике не достигается: 233 280 комбинаций
      END IF;
      v_slug := public.forms_live__rand_slug();
      BEGIN
        UPDATE public.forms_forms
        SET slug = v_slug
        WHERE id = r.id AND slug IS NULL;
        IF FOUND THEN
          EXIT;
        END IF;
      EXCEPTION WHEN unique_violation THEN
        CONTINUE;
      END;
    END LOOP;
  END LOOP;
END $$;

-- ---------- Публичное разрешение ссылки (без авторизации) ----------

CREATE OR REPLACE FUNCTION public.forms_live_form_by_slug(p_slug text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
BEGIN
  SELECT jsonb_build_object(
           'id', f.id,
           'form_id', f.id,
           'title', f.title,
           'kind', s.kind,
           'allow_anonymous', s.allow_anonymous,
           'closes_at', s.closes_at
         ) INTO result
  FROM public.forms_forms f
  JOIN public.forms_live_settings s ON s.form_id = f.id
  WHERE f.slug = p_slug;

  IF result IS NULL THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  RETURN result;
END $$;

GRANT EXECUTE ON FUNCTION public.forms_live_form_by_slug(text) TO anon;

-- ---------- Ссылка автора на собственную форму ----------

CREATE OR REPLACE FUNCTION public.forms_live_form_slug(p_form uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := forms_live__require_user();
  s text;
BEGIN
  SELECT f.slug INTO s
  FROM public.forms_forms f
  JOIN public.forms_live_settings s2 ON s2.form_id = f.id
  WHERE f.id = p_form AND s2.owner_id = me;

  IF NOT FOUND OR s IS NULL THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  RETURN s;
END $$;

GRANT EXECUTE ON FUNCTION public.forms_live_form_slug(uuid) TO authenticated;

-- ---------- Создание формы: автоматическая генерация короткой ссылки ----------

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
  v_slug text; v_try integer := 0;
  q jsonb; o jsonb; q_pos integer := 0; o_pos integer;
  q_type text; q_points integer; keys jsonb; correct_count integer; filled integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tutor_user_roles WHERE user_id = me AND role::text IN ('tutor', 'admin'))
     AND NOT EXISTS (SELECT 1 FROM super_admin_accounts WHERE user_id = me AND singleton = true) THEN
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

  -- Короткий идентификатор: генерация на сервере, проверка уникальности в БД, повтор при конфликте.
  LOOP
    v_try := v_try + 1;
    IF v_try > 2000 THEN RAISE EXCEPTION 'slug_exhausted'; END IF;
    v_slug := public.forms_live__rand_slug();
    BEGIN
      UPDATE public.forms_forms SET slug = v_slug WHERE id = v_form;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      CONTINUE;
    END;
  END LOOP;

  RETURN v_form;
END $$;

-- ---------- Список форм автора: короткая ссылка ----------

CREATE OR REPLACE FUNCTION public.forms_live_my()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := forms_live__require_user(); r record;
BEGIN
  FOR r IN SELECT form_id FROM forms_live_settings WHERE owner_id = me LOOP
    PERFORM forms_live__expire(r.form_id);
  END LOOP;
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', s.form_id, 'slug', f.slug, 'title', f.title, 'kind', s.kind, 'created_at', s.created_at,
      'closes_at', s.closes_at, 'time_limit_minutes', s.time_limit_minutes,
      'is_closed', s.closes_at IS NOT NULL AND now() >= s.closes_at,
      'responses', (SELECT count(*) FROM forms_live_attempts a WHERE a.form_id = s.form_id AND a.submitted_at IS NOT NULL)
    ) ORDER BY s.created_at DESC), '[]'::jsonb)
    FROM forms_live_settings s JOIN forms_forms f ON f.id = s.form_id
    WHERE s.owner_id = me);
END $$;

-- ---------- Результаты: короткая ссылка в шапке ----------

CREATE OR REPLACE FUNCTION public.forms_live_results(p_form uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s forms_live_settings := forms_live__require_owner(p_form);
BEGIN
  PERFORM forms_live__expire(p_form);
  RETURN jsonb_build_object(
    'slug', (SELECT f.slug FROM forms_forms f WHERE f.id = p_form),
    'title', (SELECT title FROM forms_forms WHERE id = p_form),
    'kind', s.kind, 'closes_at', s.closes_at, 'time_limit_minutes', s.time_limit_minutes,
    'questions', (
      SELECT coalesce(jsonb_agg(item || jsonb_build_object('correct', key.correct) ORDER BY n), '[]'::jsonb)
      FROM jsonb_array_elements(forms_live__questions(p_form)) WITH ORDINALITY AS x(item, n)
      LEFT JOIN forms_live_keys key ON key.question_id = (item ->> 'id')::uuid),
    'in_progress', (SELECT count(*) FROM forms_live_attempts WHERE form_id = p_form AND submitted_at IS NULL),
    'responses', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', a.id,
        'name', coalesce(nullif(pr.display_name, ''), nullif(pr.username, ''), nullif(a.email, ''), u.email, 'Без имени'),
        'email', a.email,
        'started_at', a.started_at, 'submitted_at', a.submitted_at, 'timed_out', a.timed_out,
        'score', a.score, 'max_score', a.max_score,
        'answers', a.answers,
        'marks', (SELECT coalesce(jsonb_object_agg(q.id, forms_live__is_correct(q.type::text, key.correct, a.answers -> q.id::text)), '{}'::jsonb)
                  FROM forms_questions q JOIN forms_live_keys key ON key.question_id = q.id WHERE q.form_id = p_form)
      ) ORDER BY a.submitted_at DESC), '[]'::jsonb)
      FROM forms_live_attempts a
      LEFT JOIN profiles pr ON pr.id = a.user_id
      LEFT JOIN auth.users u ON u.id = a.user_id
      WHERE a.form_id = p_form AND a.submitted_at IS NOT NULL));
END $$;

NOTIFY pgrst, 'reload schema';
