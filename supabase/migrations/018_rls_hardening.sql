-- 018: RLS, права доступа, защита критичных полей, Storage.
--
-- Принцип: клиент (роли anon и authenticated) работает с данными Forms ТОЛЬКО через RPC-функции
-- (SECURITY DEFINER, проверка auth.uid() и владельца внутри функции). Прямой доступ к таблицам закрыт,
-- поэтому обойти ограничения, скрытые в интерфейсе, нельзя: запросом из консоли браузера или curl
-- пользователь не получит чужие формы и ответы и не сможет подменить user_id, owner_id и другие поля.
--
-- Что исправлено:
--   * RLS включается и права отзываются у ВСЕХ таблиц forms_* и assistant_*, а не только у перечисленных
--     в старых миграциях (в Supabase новые таблицы выдаются anon/authenticated «по умолчанию»);
--   * assistant_notifications / assistant_support_tickets: убрана прямая вставка (можно было создать себе
--     уведомление со своей ссылкой или обращение с произвольным статусом и датой) — только через RPC;
--   * функции forms_live_* и assistant_*: единые права (служебные — никому, публичные — только нужным ролям);
--     раньше новые функции получали EXECUTE для PUBLIC, и anon мог вызывать, например, forms_live__rand_slug;
--   * триггеры: owner_id, user_id, form_id, kind, request_id и другие критичные поля нельзя изменить даже
--     из SQL, отправленная попытка неизменяема, короткая ссылка после выдачи неизменяема;
--   * убрана политика, которую 001 создала на чужой таблице tutor_user_roles (сервис Tutor имеет свою);
--   * Storage: Forms файлы не хранит; на случай появления бакетов forms* они делаются приватными, а доступ
--     ограничивается папкой владельца (RESTRICTIVE-политика не позволяет случайно открыть бакет).
--
-- Выполняется в Supabase Dashboard → SQL Editor после миграции 017.
-- Новые таблицы forms_* / assistant_* в будущем: сразу включайте RLS и делайте REVOKE (см. README → «Миграции»).

BEGIN;

-- ---------- 1. RLS и права на таблицы ----------

DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND (c.relname LIKE 'forms\_%' OR c.relname LIKE 'assistant\_%')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t.relname);
  END LOOP;
END $$;

-- Ассистент: свои уведомления, свои обращения и активные инструкции читаются по RLS-политикам из 006.
-- Писать в эти таблицы клиент может только через RPC (assistant_support_create и др.).
DROP POLICY IF EXISTS assistant_notifications_own_insert ON public.assistant_notifications;
DROP POLICY IF EXISTS assistant_support_tickets_own_insert ON public.assistant_support_tickets;
GRANT SELECT ON public.assistant_notifications, public.assistant_support_tickets, public.assistant_instructions
  TO authenticated;

-- Политика из 001 лежит на таблице сервиса Tutor и дублирует его собственную (roles_own). Forms от неё
-- больше не зависит: роли берутся из user_roles и super_admin_accounts.
DO $$
BEGIN
  IF to_regclass('public.tutor_user_roles') IS NOT NULL THEN
    DROP POLICY IF EXISTS tutor_user_roles_own_select ON public.tutor_user_roles;
  END IF;
END $$;

-- ---------- 2. Защита критичных полей ----------

CREATE OR REPLACE FUNCTION public.forms_live__protect_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  col   text;
  old_j jsonb := to_jsonb(OLD);
  new_j jsonb := to_jsonb(NEW);
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF old_j -> col IS DISTINCT FROM new_j -> col THEN
      RAISE EXCEPTION 'immutable_field' USING ERRCODE = '42501', DETAIL = format('%s.%s', TG_TABLE_NAME, col);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- Короткая ссылка назначается один раз и больше не меняется (опубликованные ссылки не должны ломаться).
CREATE OR REPLACE FUNCTION public.forms_live__protect_slug()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.slug IS NOT NULL AND NEW.slug IS DISTINCT FROM OLD.slug THEN
    RAISE EXCEPTION 'immutable_field' USING ERRCODE = '42501', DETAIL = 'forms_forms.slug';
  END IF;
  RETURN NEW;
END $$;

-- Отправленная попытка — это результат: менять ответы, баллы и время нельзя.
CREATE OR REPLACE FUNCTION public.forms_live__protect_submitted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'attempt_locked' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.forms_live__protect_keys()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'immutable_field' USING ERRCODE = '42501', DETAIL = 'forms_live_keys';
END $$;

DROP TRIGGER IF EXISTS forms_forms_protect_columns ON public.forms_forms;
CREATE TRIGGER forms_forms_protect_columns BEFORE UPDATE ON public.forms_forms
  FOR EACH ROW EXECUTE FUNCTION public.forms_live__protect_columns('id', 'owner_id');

DROP TRIGGER IF EXISTS forms_forms_protect_slug ON public.forms_forms;
CREATE TRIGGER forms_forms_protect_slug BEFORE UPDATE ON public.forms_forms
  FOR EACH ROW EXECUTE FUNCTION public.forms_live__protect_slug();

-- После публикации менять можно только срок закрытия (closes_at).
DROP TRIGGER IF EXISTS forms_live_settings_protect_columns ON public.forms_live_settings;
CREATE TRIGGER forms_live_settings_protect_columns BEFORE UPDATE ON public.forms_live_settings
  FOR EACH ROW EXECUTE FUNCTION public.forms_live__protect_columns(
    'form_id', 'owner_id', 'kind', 'request_id', 'allow_anonymous', 'time_limit_minutes', 'created_at');

DROP TRIGGER IF EXISTS forms_live_attempts_protect_columns ON public.forms_live_attempts;
CREATE TRIGGER forms_live_attempts_protect_columns BEFORE UPDATE ON public.forms_live_attempts
  FOR EACH ROW EXECUTE FUNCTION public.forms_live__protect_columns('id', 'form_id', 'user_id', 'anon_token', 'started_at');

DROP TRIGGER IF EXISTS forms_live_attempts_protect_submitted ON public.forms_live_attempts;
CREATE TRIGGER forms_live_attempts_protect_submitted BEFORE UPDATE ON public.forms_live_attempts
  FOR EACH ROW EXECUTE FUNCTION public.forms_live__protect_submitted();

DROP TRIGGER IF EXISTS forms_live_keys_protect ON public.forms_live_keys;
CREATE TRIGGER forms_live_keys_protect BEFORE UPDATE ON public.forms_live_keys
  FOR EACH ROW EXECUTE FUNCTION public.forms_live__protect_keys();

-- ---------- 3. Права на функции ----------

DO $$
DECLARE
  f record;
  public_anon CONSTANT text[] := ARRAY[
    'forms_live_form_public', 'forms_live_form_by_slug',
    'forms_live_state_anonymous', 'forms_live_save_anonymous', 'forms_live_submit_anonymous'
  ];
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature, p.proname
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (p.proname LIKE 'forms\_live%' OR p.proname LIKE 'assistant\_%')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.signature);
    IF f.proname LIKE '%\_\_%' THEN
      CONTINUE; -- служебные функции (forms_live__*) вызываются только из других функций
    ELSIF f.proname = ANY (public_anon) THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO anon, authenticated', f.signature);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.signature);
    END IF;
  END LOOP;
END $$;

-- ---------- 4. Storage ----------

-- Forms не загружает файлы. Если бакеты forms* появятся (вложения, документы), они должны быть
-- приватными, а доступ — только владельцу своей папки <auth.uid()>/…
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NULL OR to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE 'Storage не установлен, шаг пропущен';
    RETURN;
  END IF;

  UPDATE storage.buckets SET public = false WHERE name LIKE 'forms%' AND public;

  DROP POLICY IF EXISTS forms_storage_owner_folder_only ON storage.objects;
  CREATE POLICY forms_storage_owner_folder_only ON storage.objects
    AS RESTRICTIVE FOR ALL TO anon, authenticated
    USING (
      bucket_id NOT LIKE 'forms%'
      OR (auth.uid() IS NOT NULL AND (storage.foldername(name))[1] = auth.uid()::text)
    )
    WITH CHECK (
      bucket_id NOT LIKE 'forms%'
      OR (auth.uid() IS NOT NULL AND (storage.foldername(name))[1] = auth.uid()::text)
    );
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Недостаточно прав для storage.objects: создайте политику forms_storage_owner_folder_only вручную (см. README)';
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
