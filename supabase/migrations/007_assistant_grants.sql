-- Исправление прав доступа для функций ассистента.
-- Выполните в Supabase Dashboard → SQL Editor.

GRANT EXECUTE ON FUNCTION public.assistant_notifications_list() TO authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_notifications_mark_read(uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_instructions_list() TO authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_support_create(text, text, text, uuid) TO authenticated;

-- Также убедимся, что таблицы доступны для чтения/записи
GRANT SELECT, INSERT ON public.assistant_notifications TO authenticated;
GRANT SELECT ON public.assistant_instructions TO authenticated;
GRANT SELECT, INSERT ON public.assistant_support_tickets TO authenticated;

NOTIFY pgrst, 'reload schema';
