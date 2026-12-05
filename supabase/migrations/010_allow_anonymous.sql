-- Разделение форм по доступности для незарегистрированных пользователей.
-- allow_anonymous = true — форму может заполнять любой, указав почту.
-- allow_anonymous = false — только авторизованные пользователи экосистемы.

ALTER TABLE public.forms_live_settings
  ADD COLUMN IF NOT EXISTS allow_anonymous boolean NOT NULL DEFAULT false;

-- Публичная информация о форме без авторизации (для проверки анонимного доступа).
CREATE OR REPLACE FUNCTION public.forms_live_form_public(p_form uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'kind', s.kind,
    'allow_anonymous', s.allow_anonymous,
    'title', f.title
  )
  FROM forms_live_settings s
  JOIN forms_forms f ON f.id = p_form
  WHERE s.form_id = p_form;
$$;

GRANT EXECUTE ON FUNCTION public.forms_live_form_public(uuid) TO anon;

-- Обновить создание формы: принимать и сохранять allow_anonymous.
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
  IF NOT EXISTS (SELECT 1 FROM tutor_user_roles WHERE user_id = me AND role::text IN ('tutor', 'admin')) THEN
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

  RETURN v_form;
END $$;

NOTIFY pgrst, 'reload schema';
