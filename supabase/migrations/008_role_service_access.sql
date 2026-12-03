begin;

create or replace function public.forms_live__require_user()
returns uuid
language plpgsql stable
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'auth_required';
  end if;
  if not public.cc_maintenance_gate('forms') then
    raise exception 'service_access_required';
  end if;
  return auth.uid();
end;
$$;

create or replace function public.assistant_notifications_list()
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then raise exception 'auth_required'; end if;
  if not public.cc_maintenance_gate('forms') then raise exception 'service_access_required'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', n.id, 'type', n.type, 'title', n.title, 'body', n.body,
      'link', n.link, 'read_at', n.read_at, 'created_at', n.created_at
    ) order by n.created_at desc), '[]'::jsonb)
    from public.assistant_notifications n
    where n.user_id = me
  );
end;
$$;

create or replace function public.assistant_notifications_mark_read(p_ids uuid[])
returns void
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then raise exception 'auth_required'; end if;
  if not public.cc_maintenance_gate('forms') then raise exception 'service_access_required'; end if;
  update public.assistant_notifications n
  set read_at = now()
  where n.id = any(p_ids) and n.user_id = me and n.read_at is null;
end;
$$;

create or replace function public.assistant_instructions_list()
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then raise exception 'auth_required'; end if;
  if not public.cc_maintenance_gate('forms') then raise exception 'service_access_required'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'category', i.category, 'title', i.title,
      'content', i.content, 'sort_order', i.sort_order
    ) order by i.sort_order asc, i.title asc), '[]'::jsonb)
    from public.assistant_instructions i
    where i.is_active
  );
end;
$$;

create or replace function public.assistant_support_create(p_category text, p_title text, p_description text, p_form_id uuid)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  v uuid;
begin
  if me is null then raise exception 'auth_required'; end if;
  if not public.cc_maintenance_gate('forms') then raise exception 'service_access_required'; end if;
  if length(btrim(p_category)) = 0 or length(p_category) > 100 then raise exception 'invalid_data'; end if;
  if length(btrim(p_title)) = 0 or length(p_title) > 200 then raise exception 'invalid_data'; end if;
  if length(btrim(p_description)) = 0 or length(p_description) > 4000 then raise exception 'invalid_data'; end if;
  insert into public.assistant_support_tickets (user_id, category, title, description, form_id)
  values (me, p_category, p_title, p_description, p_form_id)
  returning id into v;
  return v;
end;
$$;

notify pgrst, 'reload schema';
commit;
