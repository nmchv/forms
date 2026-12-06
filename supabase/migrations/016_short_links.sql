-- 016: единый формат коротких ссылок и закрытие утечки списка форм.
--
-- Формат идентификатора: префикс (GEO | MAP | ATLAS | GRID | TERRA) + три символа [A-Z0-9], например GEO7K2.
-- Всего 5 × 36³ = 233 280 комбинаций. Длинные ссылки с UUID участникам не выдаются.
--
-- Что исправлено относительно 012–014:
--   * генератор брал байт по модулю (36 и 5 не делят 256 нацело) — часть символов выпадала чаще; теперь
--     используется выборка с отбраковкой, распределение равномерное;
--   * занятые комбинации обрабатываются единым образом (forms_live__assign_slug): проверка занятости,
--     повтор при гонке, понятная ошибка slug_exhausted вместо молчаливого пропуска при миграции;
--   * формат закреплён CHECK-ограничением, а слаг после выдачи неизменяем (триггер в 018);
--   * поиск по ссылке нечувствителен к регистру и пробелам;
--   * публичные функции не раскрывают название формы незарегистрированному посетителю, если форма
--     не предназначена для анонимных ответов; forms_live_list_slugs (список ВСЕХ форм для anon) удалена.
--
-- Выполняется в Supabase Dashboard → SQL Editor после миграции 015.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ---------- Генератор ----------

CREATE OR REPLACE FUNCTION public.forms_live__rand_slug()
RETURNS text LANGUAGE plpgsql VOLATILE SET search_path = public, pg_temp AS $$
DECLARE
  prefixes CONSTANT text[] := ARRAY['GEO', 'MAP', 'ATLAS', 'GRID', 'TERRA'];
  alphabet CONSTANT text   := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  pool     bytea := extensions.gen_random_bytes(32);
  pos      integer := 0;
  v        integer;
  prefix   text;
  suffix   text := '';
BEGIN
  LOOP
    IF pos >= length(pool) THEN
      pool := extensions.gen_random_bytes(32);
      pos := 0;
    END IF;
    v := get_byte(pool, pos);
    pos := pos + 1;
    IF prefix IS NULL THEN
      -- 255 = 5 × 51: байты 0..254 дают равномерный выбор префикса
      IF v < 255 THEN prefix := prefixes[1 + (v % 5)]; END IF;
    ELSIF v < 252 THEN
      -- 252 = 36 × 7: байты 0..251 дают равномерный выбор символа
      suffix := suffix || substr(alphabet, 1 + (v % 36), 1);
      EXIT WHEN length(suffix) = 3;
    END IF;
  END LOOP;
  RETURN prefix || suffix;
END $$;

-- ---------- Назначение уникальной ссылки форме ----------

-- Возвращает существующую ссылку формы или назначает новую. Занятые комбинации пропускаются,
-- гонка двух транзакций ловится уникальным индексом и приводит к повтору с другим значением.
CREATE OR REPLACE FUNCTION public.forms_live__assign_slug(p_form uuid)
RETURNS text LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_slug text;
  v_try  integer := 0;
BEGIN
  SELECT slug INTO v_slug FROM public.forms_forms WHERE id = p_form;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF v_slug IS NOT NULL THEN RETURN v_slug; END IF;

  LOOP
    v_try := v_try + 1;
    IF v_try > 200 THEN
      RAISE EXCEPTION 'slug_exhausted';
    END IF;
    v_slug := public.forms_live__rand_slug();
    IF EXISTS (SELECT 1 FROM public.forms_forms WHERE slug = v_slug) THEN
      CONTINUE;
    END IF;
    BEGIN
      UPDATE public.forms_forms SET slug = v_slug WHERE id = p_form AND slug IS NULL;
      IF FOUND THEN RETURN v_slug; END IF;
      SELECT slug INTO v_slug FROM public.forms_forms WHERE id = p_form;
      RETURN v_slug;
    EXCEPTION WHEN unique_violation THEN
      CONTINUE;
    END;
  END LOOP;
END $$;

-- ---------- Структура и существующие формы ----------

ALTER TABLE public.forms_forms ADD COLUMN IF NOT EXISTS slug text;
CREATE UNIQUE INDEX IF NOT EXISTS forms_forms_slug_uidx ON public.forms_forms (slug);

-- Всем формам без ссылки (в 012 цикл мог молча выйти по лимиту попыток) назначаем ссылку.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT id FROM public.forms_forms WHERE slug IS NULL ORDER BY created_at, id LOOP
    PERFORM public.forms_live__assign_slug(r.id);
  END LOOP;
END $$;

-- Формат ссылки. NOT VALID: новые и изменяемые строки проверяются сразу, а если в старых данных
-- вдруг окажется нестандартный слаг, миграция не упадёт (проверка тогда остаётся только для новых строк).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.forms_forms'::regclass AND conname = 'forms_forms_slug_format_chk'
  ) THEN
    ALTER TABLE public.forms_forms
      ADD CONSTRAINT forms_forms_slug_format_chk
      CHECK (slug IS NULL OR slug ~ '^(GEO|MAP|ATLAS|GRID|TERRA)[A-Z0-9]{3}$') NOT VALID;
  END IF;
  BEGIN
    ALTER TABLE public.forms_forms VALIDATE CONSTRAINT forms_forms_slug_format_chk;
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'forms_forms: есть ссылки в старом формате — ограничение действует только для новых строк';
  END;
END $$;

-- ---------- Публичные функции (anon) ----------

-- Название показываем только вошедшему пользователю или в форме обратной связи (она открыта всем).
-- Иначе перебор 233 280 ссылок раскрыл бы названия чужих тестов и анкет.
CREATE OR REPLACE FUNCTION public.forms_live_form_by_slug(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_slug text := upper(btrim(coalesce(p_slug, '')));
  r record;
BEGIN
  IF v_slug !~ '^(GEO|MAP|ATLAS|GRID|TERRA)[A-Z0-9]{3}$' THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  SELECT f.id, f.title, s.kind, s.allow_anonymous, s.closes_at INTO r
  FROM public.forms_forms f
  JOIN public.forms_live_settings s ON s.form_id = f.id
  WHERE f.slug = v_slug;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;

  RETURN jsonb_build_object(
    'id', r.id,
    'form_id', r.id,
    'title', CASE WHEN auth.uid() IS NOT NULL OR (r.kind = 'form' AND r.allow_anonymous) THEN r.title END,
    'kind', r.kind,
    'allow_anonymous', r.kind = 'form' AND r.allow_anonymous,
    'closes_at', r.closes_at
  );
END $$;

CREATE OR REPLACE FUNCTION public.forms_live_form_public(p_form uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'kind', s.kind,
    'allow_anonymous', s.kind = 'form' AND s.allow_anonymous,
    'title', CASE WHEN auth.uid() IS NOT NULL OR (s.kind = 'form' AND s.allow_anonymous) THEN f.title END
  )
  FROM public.forms_live_settings s
  JOIN public.forms_forms f ON f.id = s.form_id
  WHERE s.form_id = p_form;
$$;

-- Список всех ссылок вместе с названиями был доступен без входа (013) и не нужен: страницы форм
-- открываются по любой ссылке через 404-страницу, предварительная сборка не используется.
DROP FUNCTION IF EXISTS public.forms_live_list_slugs();

NOTIFY pgrst, 'reload schema';

COMMIT;
