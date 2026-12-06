-- Упрощённая копия центральной БД NMCHV для тестов миграций Forms.
-- Это НЕ боевая схема: здесь только то, от чего зависят миграции supabase/migrations/*.
-- Сверяйте с репозиториями nmchv/account (profiles, user_roles, super_admin_accounts) и
-- nmchv/admin (cc_maintenance_gate, 0006–0011). Базовые таблицы forms_* создаются в центральной БД вне репозитория.

-- ---------- Роли и схемы Supabase ----------
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA public, extensions TO anon, authenticated, service_role;

-- Как в Supabase: новые таблицы и функции в public доступны anon/authenticated «по умолчанию».
-- Именно поэтому миграции обязаны явно отзывать права.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE auth.users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email        text,
  banned_until timestamptz
);

-- PostgREST кладёт claims запроса в настройки сессии; тесты делают то же самое.
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

-- ---------- Общие таблицы аккаунта ----------
CREATE TABLE public.profiles (
  id            uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username      text,
  display_name  text,
  avatar_config jsonb,
  role          text  -- регистрационная «заявка»: права не даёт
);

-- Фактическая роль, назначается в Control Center (cc_set_user_role допускает только teacher и student)
CREATE TABLE public.user_roles (
  user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role       text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Единственный главный администратор экосистемы
CREATE TABLE public.super_admin_accounts (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  user_id   uuid NOT NULL REFERENCES auth.users(id)
);

-- Устаревшая таблица ролей сервиса Tutor (Forms от неё больше не зависит)
CREATE TABLE public.tutor_user_roles (
  id      bigserial PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  role    text NOT NULL CHECK (role IN ('student', 'tutor', 'admin')),
  active  boolean NOT NULL DEFAULT true
);

-- ---------- Базовые таблицы Forms (созданы в центральной БД до миграций этого репозитория) ----------
CREATE TYPE public.forms_question_type AS ENUM ('short_text', 'long_text', 'single_choice', 'multiple_choice');

CREATE TABLE public.forms_forms (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL,
  description text,
  form_type   text,
  status      text,
  owner_id    uuid REFERENCES auth.users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.forms_questions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id     uuid NOT NULL REFERENCES public.forms_forms(id) ON DELETE CASCADE,
  section_id  uuid,
  title       text NOT NULL,
  description text,
  type        public.forms_question_type NOT NULL,
  position    integer NOT NULL,
  is_required boolean NOT NULL DEFAULT false,
  points      integer NOT NULL DEFAULT 1,
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE public.forms_question_options (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL REFERENCES public.forms_questions(id) ON DELETE CASCADE,
  text        text NOT NULL,
  position    integer NOT NULL,
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Ещё одна таблица семейства forms_* из центральной БД (на неё ссылается Control Center)
CREATE TABLE public.forms_submissions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id       uuid REFERENCES public.forms_forms(id) ON DELETE CASCADE,
  respondent_id uuid,
  started_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------- Заглушки Control Center ----------
CREATE TABLE public.cc_test_state (key text PRIMARY KEY, value text NOT NULL);

-- В боевой БД функция проверяет блокировки, технические работы и право forms.access.
-- Для тестов: пока нет записи gate:<slug> = closed, доступ открыт.
CREATE FUNCTION public.cc_maintenance_gate(p_slug text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT value FROM public.cc_test_state WHERE key = 'gate:' || p_slug), 'open') = 'open'
$$;

-- ---------- Заглушка Supabase Storage ----------
CREATE SCHEMA IF NOT EXISTS storage;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false);
CREATE TABLE storage.objects (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text NOT NULL REFERENCES storage.buckets(id),
  name      text NOT NULL,
  owner     uuid
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated;
-- Как в Supabase: путь без имени файла, разбитый на папки
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE parts text[];
BEGIN
  parts := string_to_array(name, '/');
  RETURN parts[1:array_length(parts, 1) - 1];
END $$;
