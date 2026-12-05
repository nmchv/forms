-- forms_live_form_public вызывается без входа (роль anon), но была объявлена без SECURITY DEFINER.
-- У anon отозваны права на forms_live_settings (002) и forms_forms (012), поэтому функция
-- падала с "permission denied" (PostgREST отвечал 401), и любая форма показывалась как «не найдена».
CREATE OR REPLACE FUNCTION public.forms_live_form_public(p_form uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'kind', s.kind,
    'allow_anonymous', s.allow_anonymous,
    'title', f.title
  )
  FROM forms_live_settings s
  JOIN forms_forms f ON f.id = p_form
  WHERE s.form_id = p_form;
$$;

REVOKE ALL ON FUNCTION public.forms_live_form_public(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.forms_live_form_public(uuid) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
