-- Анкеты и тесты: публикация, прохождение, таймеры, проверка, результаты.
-- Запускается один раз в Supabase Dashboard → SQL Editor (повторный запуск безопасен).
--
-- Клиент работает ТОЛЬКО через функции forms_live_*. Новые таблицы закрыты RLS без политик,
-- поэтому ученик не может прочитать правильные ответы или изменить время напрямую.

BEGIN;

-- Предварительная проверка структуры существующих таблиц
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(t.name, ', ') INTO bad
  FROM (VALUES ('forms_forms'), ('forms_questions'), ('forms_question_options')) AS t(name)
  WHERE to_regclass('public.' || t.name) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Не найдены таблицы: %', bad;
  END IF;

  SELECT string_agg(table_name || '.' || column_name || ' = ' || data_type, ', ') INTO bad
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name IN ('forms_forms', 'forms_questions')
    AND column_name = 'id' AND data_type <> 'uuid';
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Ожидались id типа uuid, а найдено: %', bad;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.forms_live_settings (
  form_id            uuid PRIMARY KEY REFERENCES public.forms_forms(id) ON DELETE CASCADE,
  owner_id           uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('form', 'test')),
  closes_at          timestamptz,
  time_limit_minutes integer CHECK (time_limit_minutes BETWEEN 1 AND 600),
  request_id         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, request_id),
  CHECK (kind = 'test' OR time_limit_minutes IS NULL)
);

CREATE TABLE IF NOT EXISTS public.forms_live_keys (
  question_id uuid PRIMARY KEY REFERENCES public.forms_questions(id) ON DELETE CASCADE,
  correct     jsonb NOT NULL  -- id вариантов или допустимые текстовые ответы
);

CREATE TABLE IF NOT EXISTS public.forms_live_attempts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id      uuid NOT NULL REFERENCES public.forms_live_settings(form_id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  answers      jsonb NOT NULL DEFAULT '{}'::jsonb,
  submitted_at timestamptz,
  timed_out    boolean NOT NULL DEFAULT false,
  score        numeric,
  max_score    numeric,
  UNIQUE (form_id, user_id)  -- одна попытка на человека
);

ALTER TABLE public.forms_live_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forms_live_keys     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forms_live_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.forms_live_settings, public.forms_live_keys, public.forms_live_attempts FROM anon, authenticated;

-- ---------- Внутренние функции (клиенту недоступны) ----------

-- Крайний срок попытки: что наступит раньше — конец лимита или закрытие формы. NULL — без срока.
CREATE OR REPLACE FUNCTION public.forms_live__deadline(s public.forms_live_settings, started timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT LEAST(s.closes_at, started + make_interval(mins => s.time_limit_minutes))  -- LEAST пропускает NULL
$$;

CREATE OR REPLACE FUNCTION public.forms_live__norm(t text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT translate(lower(btrim(regexp_replace(coalesce(t, ''), '\s+', ' ', 'g'))), 'ёЁ', 'ее')
$$;

CREATE OR REPLACE FUNCTION public.forms_live__questions(p_form uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', q.id, 'type', q.type::text, 'title', q.title, 'description', q.description,
    'required', q.is_required, 'points', q.points,
    'options', coalesce((SELECT jsonb_agg(jsonb_build_object('id', o.id::text, 'text', o.text) ORDER BY o.position)
                         FROM forms_question_options o WHERE o.question_id = q.id), '[]'::jsonb)
  ) ORDER BY q.position), '[]'::jsonb)
  FROM forms_questions q WHERE q.form_id = p_form
$$;

-- Оставляет только ответы на вопросы этой формы в допустимом формате
CREATE OR REPLACE FUNCTION public.forms_live__clean(p_form uuid, p_answers jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE q record; v jsonb; picked jsonb; result jsonb := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(p_answers) IS DISTINCT FROM 'object' THEN RETURN result; END IF;
  FOR q IN SELECT id, type::text AS type FROM forms_questions WHERE form_id = p_form LOOP
    v := p_answers -> q.id::text;
    IF v IS NULL THEN CONTINUE; END IF;
    IF q.type IN ('single_choice', 'multiple_choice') THEN
      IF jsonb_typeof(v) <> 'array' THEN CONTINUE; END IF;
      SELECT jsonb_agg(o.id::text ORDER BY o.position) INTO picked
      FROM forms_question_options o
      WHERE o.question_id = q.id AND v ? o.id::text;
      IF picked IS NULL OR (q.type = 'single_choice' AND jsonb_array_length(picked) > 1) THEN CONTINUE; END IF;
      result := result || jsonb_build_object(q.id::text, picked);
    ELSIF jsonb_typeof(v) = 'string' AND btrim(v #>> '{}', E' \t\r\n') <> '' THEN
      result := result || jsonb_build_object(q.id::text, left(v #>> '{}', 5000));
    END IF;
  END LOOP;
  RETURN result;
END $$;

-- true/false для вопросов с автопроверкой, NULL — если автопроверки нет
CREATE OR REPLACE FUNCTION public.forms_live__is_correct(q_type text, correct jsonb, answer jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN correct IS NULL THEN NULL
    WHEN answer IS NULL THEN false
    WHEN q_type = 'short_text' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(correct) c
      WHERE public.forms_live__norm(c) = public.forms_live__norm(answer #>> '{}'))
    ELSE answer @> correct AND correct @> answer
  END
$$;

-- Завершает попытку и считает баллы
CREATE OR REPLACE FUNCTION public.forms_live__finish(p_attempt uuid, p_at timestamptz, p_timed_out boolean)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE a forms_live_attempts; k text; got numeric; total numeric;
BEGIN
  SELECT * INTO a FROM forms_live_attempts WHERE id = p_attempt FOR UPDATE;
  IF NOT FOUND OR a.submitted_at IS NOT NULL THEN RETURN; END IF;
  SELECT kind INTO k FROM forms_live_settings WHERE form_id = a.form_id;
  IF k = 'test' THEN
    SELECT coalesce(sum(q.points) FILTER (WHERE forms_live__is_correct(q.type::text, key.correct, a.answers -> q.id::text)), 0),
           coalesce(sum(q.points), 0)
    INTO got, total
    FROM forms_questions q JOIN forms_live_keys key ON key.question_id = q.id
    WHERE q.form_id = a.form_id;
  END IF;
  UPDATE forms_live_attempts
  SET submitted_at = p_at, timed_out = p_timed_out, score = got, max_score = total
  WHERE id = p_attempt;
END $$;

-- Тесты с истёкшим временем сдаются с тем, что успели сохранить.
-- Анкеты не отправляются без участия человека.
CREATE OR REPLACE FUNCTION public.forms_live__expire(p_form uuid, p_user uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT a.id, forms_live__deadline(s, a.started_at) AS deadline
    FROM forms_live_attempts a JOIN forms_live_settings s ON s.form_id = a.form_id
    WHERE a.form_id = p_form AND s.kind = 'test' AND a.submitted_at IS NULL
      AND (p_user IS NULL OR a.user_id = p_user)
      AND now() > forms_live__deadline(s, a.started_at) + interval '15 seconds'  -- запас на доставку
  LOOP
    PERFORM forms_live__finish(r.id, r.deadline, true);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.forms_live__require_user()
RETURNS uuid LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'auth_required'; END IF;
  RETURN auth.uid();
END $$;

CREATE OR REPLACE FUNCTION public.forms_live__require_owner(p_form uuid)
RETURNS public.forms_live_settings LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE s forms_live_settings;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form AND owner_id = forms_live__require_user();
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  RETURN s;
END $$;

-- ---------- Функции для клиента ----------

-- Создаёт и публикует анкету или тест одной транзакцией
CREATE OR REPLACE FUNCTION public.forms_live_create(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := forms_live__require_user();
  v_kind text := p ->> 'kind';
  v_title text := btrim(coalesce(p ->> 'title', ''), E' \t\r\n');
  v_closes timestamptz := (p ->> 'closes_at')::timestamptz;
  v_limit integer := (p ->> 'time_limit_minutes')::integer;
  v_request uuid := (p ->> 'request_id')::uuid;
  v_form uuid; v_question uuid; v_option text;
  q jsonb; o jsonb; q_pos integer := 0; o_pos integer;
  q_type text; q_points integer; keys jsonb; correct_count integer; filled integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tutor_user_roles WHERE user_id = me AND role::text IN ('tutor', 'admin')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_request IS NULL THEN RAISE EXCEPTION 'invalid_data'; END IF;

  -- повтор того же запроса (например, после обрыва связи) не создаёт дубликат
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

  INSERT INTO forms_forms (title, description, form_type, status, owner_id)
  VALUES (v_title, btrim(coalesce(p ->> 'description', ''), E' \t\r\n'),
          CASE v_kind WHEN 'test' THEN 'quiz' ELSE 'survey' END, 'draft', me)
  RETURNING id INTO v_form;

  INSERT INTO forms_live_settings (form_id, owner_id, kind, closes_at, time_limit_minutes, request_id)
  VALUES (v_form, me, v_kind, v_closes, v_limit, v_request);

  FOR q IN SELECT * FROM jsonb_array_elements(p -> 'questions') LOOP
    q_type := q ->> 'type';
    q_points := CASE WHEN v_kind = 'test' THEN coalesce((q ->> 'points')::integer, 1) ELSE 1 END;
    IF q_type IS NULL OR q_type NOT IN ('short_text', 'long_text', 'single_choice', 'multiple_choice')
       OR btrim(coalesce(q ->> 'title', ''), E' \t\r\n') = '' OR length(q ->> 'title') > 1000
       OR q_points NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'invalid_data';
    END IF;

    -- тип подставляется литералом, чтобы подошёл и text, и enum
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

  RETURN v_form;
END $$;

-- Состояние формы для проходящего. p_start = true начинает попытку (и запускает таймер).
CREATE OR REPLACE FUNCTION public.forms_live_state(p_form uuid, p_start boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := forms_live__require_user();
  s forms_live_settings; f record; a forms_live_attempts;
  is_closed boolean; result jsonb; review jsonb;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT title, description INTO f FROM forms_forms WHERE id = p_form;
  is_closed := s.closes_at IS NOT NULL AND now() >= s.closes_at;

  PERFORM forms_live__expire(p_form, me);

  IF p_start AND NOT is_closed THEN
    INSERT INTO forms_live_attempts (form_id, user_id) VALUES (p_form, me)
    ON CONFLICT (form_id, user_id) DO NOTHING;
  END IF;
  SELECT * INTO a FROM forms_live_attempts WHERE form_id = p_form AND user_id = me;

  result := jsonb_build_object(
    'title', f.title, 'description', f.description, 'kind', s.kind,
    'closes_at', s.closes_at, 'time_limit_minutes', s.time_limit_minutes, 'server_now', now(),
    'question_count', (SELECT count(*) FROM forms_questions WHERE form_id = p_form));

  IF a.submitted_at IS NOT NULL THEN
    IF s.kind = 'test' THEN
      SELECT jsonb_agg(item || jsonb_build_object(
               'answer', a.answers -> (item ->> 'id'),
               'correct', key.correct,
               'is_correct', forms_live__is_correct(item ->> 'type', key.correct, a.answers -> (item ->> 'id'))
             ) ORDER BY n)
      INTO review
      FROM jsonb_array_elements(forms_live__questions(p_form)) WITH ORDINALITY AS x(item, n)
      LEFT JOIN forms_live_keys key ON key.question_id = (item ->> 'id')::uuid;
    END IF;
    RETURN result || jsonb_build_object('status', 'submitted', 'submitted_at', a.submitted_at,
      'timed_out', a.timed_out, 'score', a.score, 'max_score', a.max_score, 'review', review);
  END IF;

  IF is_closed THEN
    -- в пределах запаса попытка теста ещё досылается
    IF a.id IS NOT NULL AND s.kind = 'test' AND now() <= s.closes_at + interval '15 seconds' THEN
      NULL;
    ELSE
      RETURN result || jsonb_build_object('status', 'closed');
    END IF;
  END IF;

  IF a.id IS NULL THEN
    RETURN result || jsonb_build_object('status', 'ready');  -- вопросы до начала не отдаются
  END IF;

  RETURN result || jsonb_build_object('status', 'active',
    'deadline', forms_live__deadline(s, a.started_at),
    'answers', a.answers, 'questions', forms_live__questions(p_form));
END $$;

-- Промежуточное сохранение во время прохождения
CREATE OR REPLACE FUNCTION public.forms_live_save(p_form uuid, p_answers jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := forms_live__require_user(); s forms_live_settings;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  UPDATE forms_live_attempts a SET answers = forms_live__clean(p_form, p_answers)
  WHERE a.form_id = p_form AND a.user_id = me AND a.submitted_at IS NULL
    AND (forms_live__deadline(s, a.started_at) IS NULL OR now() <= forms_live__deadline(s, a.started_at));
  RETURN FOUND;
END $$;

-- Отправка ответов. Сроки и обязательные вопросы проверяются здесь, а не в браузере.
CREATE OR REPLACE FUNCTION public.forms_live_submit(p_form uuid, p_answers jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  me uuid := forms_live__require_user();
  s forms_live_settings; a forms_live_attempts;
  deadline timestamptz; expired boolean; cleaned jsonb;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT * INTO a FROM forms_live_attempts WHERE form_id = p_form AND user_id = me FOR UPDATE;
  IF NOT FOUND THEN
    IF s.closes_at IS NOT NULL AND now() >= s.closes_at THEN RAISE EXCEPTION 'closed'; END IF;
    RAISE EXCEPTION 'not_started';
  END IF;
  IF a.submitted_at IS NOT NULL THEN RETURN forms_live_state(p_form); END IF;

  deadline := forms_live__deadline(s, a.started_at);
  expired := deadline IS NOT NULL AND now() >= deadline;

  IF expired AND s.kind = 'form' THEN RAISE EXCEPTION 'closed'; END IF;
  IF expired AND now() > deadline + interval '15 seconds' THEN
    -- опоздавшие ответы не принимаются: засчитывается сохранённое вовремя
    PERFORM forms_live__finish(a.id, deadline, true);
    RETURN forms_live_state(p_form);
  END IF;

  cleaned := forms_live__clean(p_form, p_answers);
  IF NOT expired AND EXISTS (
    SELECT 1 FROM forms_questions WHERE form_id = p_form AND is_required AND NOT cleaned ? id::text
  ) THEN
    RAISE EXCEPTION 'required_missing';
  END IF;

  UPDATE forms_live_attempts SET answers = cleaned WHERE id = a.id;
  PERFORM forms_live__finish(a.id, now(), expired);
  RETURN forms_live_state(p_form);
END $$;

CREATE OR REPLACE FUNCTION public.forms_live_my()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := forms_live__require_user(); r record;
BEGIN
  FOR r IN SELECT form_id FROM forms_live_settings WHERE owner_id = me LOOP
    PERFORM forms_live__expire(r.form_id);
  END LOOP;
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', s.form_id, 'title', f.title, 'kind', s.kind, 'created_at', s.created_at,
      'closes_at', s.closes_at, 'time_limit_minutes', s.time_limit_minutes,
      'is_closed', s.closes_at IS NOT NULL AND now() >= s.closes_at,
      'responses', (SELECT count(*) FROM forms_live_attempts a WHERE a.form_id = s.form_id AND a.submitted_at IS NOT NULL)
    ) ORDER BY s.created_at DESC), '[]'::jsonb)
    FROM forms_live_settings s JOIN forms_forms f ON f.id = s.form_id
    WHERE s.owner_id = me);
END $$;

CREATE OR REPLACE FUNCTION public.forms_live_results(p_form uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s forms_live_settings := forms_live__require_owner(p_form);
BEGIN
  PERFORM forms_live__expire(p_form);
  RETURN jsonb_build_object(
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
        'name', coalesce(nullif(pr.display_name, ''), nullif(pr.username, ''), u.email, 'Без имени'),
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

-- Меняет дату закрытия: будущая дата, NULL (без срока) или p_close_now = true
CREATE OR REPLACE FUNCTION public.forms_live_set_closing(p_form uuid, p_closes_at timestamptz, p_close_now boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM forms_live__require_owner(p_form);
  -- сначала фиксируем попытки, истёкшие по старому сроку, чтобы продление их не оживило
  PERFORM forms_live__expire(p_form);
  IF NOT p_close_now AND p_closes_at <= now() THEN RAISE EXCEPTION 'closes_in_past'; END IF;
  UPDATE forms_live_settings SET closes_at = CASE WHEN p_close_now THEN now() ELSE p_closes_at END
  WHERE form_id = p_form;
END $$;

-- ---------- Права ----------
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature, p.proname
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'forms\_live\_%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.signature);
    IF f.proname NOT LIKE 'forms\_live\_\_%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.signature);
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
