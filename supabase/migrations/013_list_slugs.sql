-- Список коротких ссылок на все формы (для предварительного рендеринга страниц при сборке).
CREATE OR REPLACE FUNCTION public.forms_live_list_slugs()
RETURNS TABLE (slug text, id uuid, title text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT f.slug, f.id, f.title
    FROM public.forms_forms f
    WHERE f.slug IS NOT NULL;
END $$;

GRANT EXECUTE ON FUNCTION public.forms_live_list_slugs() TO anon;

NOTIFY pgrst, 'reload schema';
