-- Анкета обратной связи: поддержка анонимных ответов с указанием почты.
-- Незарегистрированный пользователь указывает почту, затем заполняет форму.
-- Автор формы видит все ответы (включая почту анонима) на странице результатов.

ALTER TABLE public.forms_live_attempts
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS email text;

ALTER TABLE public.forms_live_attempts
  DROP CONSTRAINT IF EXISTS forms_live_attempts_form_id_user_id_key;
-- Одна попытка на пользователя. Обычный (не частичный) уникальный индекс: строки анонимов с user_id NULL
-- между собой не конфликтуют, а ON CONFLICT (form_id, user_id) в forms_live_state продолжает работать.
CREATE UNIQUE INDEX IF NOT EXISTS forms_live_attempts_one_per_user
  ON public.forms_live_attempts (form_id, user_id);

-- Состояние формы для анонима (без входа в аккаунт).
CREATE OR REPLACE FUNCTION public.forms_live_state_anonymous(p_form uuid, p_start boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s forms_live_settings; f record; a forms_live_attempts;
  is_closed boolean; result jsonb;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT title, description INTO f FROM forms_forms WHERE id = p_form;
  is_closed := s.closes_at IS NOT NULL AND now() >= s.closes_at;

  PERFORM forms_live__expire(p_form);

  IF p_start AND NOT is_closed THEN
    INSERT INTO forms_live_attempts (form_id, user_id, started_at)
    VALUES (p_form, NULL, now())
    ON CONFLICT DO NOTHING;
  END IF;

  SELECT * INTO a FROM forms_live_attempts
  WHERE form_id = p_form AND user_id IS NULL AND email IS NULL AND submitted_at IS NULL
  ORDER BY started_at DESC LIMIT 1;

  result := jsonb_build_object(
    'title', f.title, 'description', f.description, 'kind', s.kind,
    'closes_at', s.closes_at, 'time_limit_minutes', s.time_limit_minutes, 'server_now', now(),
    'question_count', (SELECT count(*) FROM forms_questions WHERE form_id = p_form));

  IF a.submitted_at IS NOT NULL THEN
    RETURN result || jsonb_build_object('status', 'submitted', 'submitted_at', a.submitted_at,
      'timed_out', a.timed_out, 'score', null, 'max_score', null, 'review', null);
  END IF;

  IF is_closed THEN
    RETURN result || jsonb_build_object('status', 'closed');
  END IF;

  IF a.id IS NULL THEN
    RETURN result || jsonb_build_object('status', 'ready');
  END IF;

  RETURN result || jsonb_build_object('status', 'active',
    'deadline', forms_live__deadline(s, a.started_at),
    'answers', a.answers, 'questions', forms_live__questions(p_form));
END $$;

-- Промежуточное сохранение для анонима.
CREATE OR REPLACE FUNCTION public.forms_live_save_anonymous(p_form uuid, p_answers jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s forms_live_settings; a forms_live_attempts;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT * INTO a FROM forms_live_attempts
  WHERE form_id = p_form AND user_id IS NULL AND email IS NULL AND submitted_at IS NULL
  ORDER BY started_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE forms_live_attempts SET answers = forms_live__clean(p_form, p_answers)
  WHERE id = a.id
    AND (forms_live__deadline(s, a.started_at) IS NULL OR now() <= forms_live__deadline(s, a.started_at));
  RETURN FOUND;
END $$;

-- Отправка для анонима с указанием почты.
CREATE OR REPLACE FUNCTION public.forms_live_submit_anonymous(p_form uuid, p_email text, p_answers jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s forms_live_settings; a forms_live_attempts;
  deadline timestamptz; expired boolean; cleaned jsonb;
BEGIN
  SELECT * INTO s FROM forms_live_settings WHERE form_id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF s.closes_at IS NOT NULL AND now() >= s.closes_at THEN RAISE EXCEPTION 'closed'; END IF;

  SELECT * INTO a FROM forms_live_attempts
  WHERE form_id = p_form AND user_id IS NULL AND email IS NULL AND submitted_at IS NULL
  ORDER BY started_at DESC LIMIT 1;

  IF a.id IS NULL THEN
    INSERT INTO forms_live_attempts (form_id, user_id, email, started_at)
    VALUES (p_form, NULL, p_email, now()) RETURNING * INTO a;
  ELSE
    UPDATE forms_live_attempts SET email = p_email WHERE id = a.id;
  END IF;

  deadline := forms_live__deadline(s, a.started_at);
  expired := deadline IS NOT NULL AND now() >= deadline;

  IF expired THEN
    PERFORM forms_live__finish(a.id, deadline, true);
    RETURN forms_live_state_anonymous(p_form);
  END IF;

  cleaned := forms_live__clean(p_form, p_answers);
  IF EXISTS (
    SELECT 1 FROM forms_questions WHERE form_id = p_form AND is_required AND NOT cleaned ? id::text
  ) THEN
    RAISE EXCEPTION 'required_missing';
  END IF;

  UPDATE forms_live_attempts
  SET answers = cleaned, submitted_at = now(), timed_out = expired
  WHERE id = a.id;
  RETURN forms_live_state_anonymous(p_form);
END $$;

GRANT EXECUTE ON FUNCTION public.forms_live_state_anonymous(uuid, boolean) TO anon;
GRANT EXECUTE ON FUNCTION public.forms_live_save_anonymous(uuid, jsonb) TO anon;
GRANT EXECUTE ON FUNCTION public.forms_live_submit_anonymous(uuid, text, jsonb) TO anon;

-- Результаты: показываем почту анонима вместо «Без имени».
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
