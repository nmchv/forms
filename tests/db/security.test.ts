import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDb, createUser, formPayload, newId, session, startAttempt, SLUG_RE } from './helpers';

let db: PGlite;
let teacher: string, other: string, student: string, student2: string;
let formId: string, testId: string, slug: string;

beforeAll(async () => {
  db = await createDb();
  teacher = await createUser(db, { role: 'teacher' });
  other = await createUser(db, { role: 'teacher' });
  student = await createUser(db, { role: 'student' });
  student2 = await createUser(db, { role: 'student' });
  formId = await session(db, { uid: teacher }).rpc('forms_live_create', formPayload('form'));
  testId = await session(db, { uid: teacher }).rpc('forms_live_create', formPayload('test'));
  slug = await session(db, { uid: teacher }).rpc('forms_live_form_slug', formId);
});

const tables = async () => (await db.query<{ relname: string }>(
  "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND (relname LIKE 'forms\\_%' OR relname LIKE 'assistant\\_%')"
)).rows.map((r) => r.relname);

describe('прямой доступ к таблицам закрыт', () => {
  it('на всех таблицах включён RLS', async () => {
    const rows = (await db.query<{ relname: string; relrowsecurity: boolean }>(
      "SELECT relname, relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND (relname LIKE 'forms\\_%' OR relname LIKE 'assistant\\_%')")).rows;
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.filter((r) => !r.relrowsecurity)).toEqual([]);
  });

  it('anon и authenticated не читают и не пишут forms_* напрямую', async () => {
    for (const t of (await tables()).filter((n) => n.startsWith('forms_'))) {
      for (const who of ['anon', { uid: student }] as const) {
        const s = session(db, who);
        await expect(s.query(`SELECT * FROM public.${t} LIMIT 1`), `select ${t}`).rejects.toThrow(/permission denied/);
        await expect(s.query(`DELETE FROM public.${t}`), `delete ${t}`).rejects.toThrow(/permission denied/);
        await expect(s.query(`INSERT INTO public.${t} DEFAULT VALUES`), `insert ${t}`).rejects.toThrow();
      }
    }
  });

  it('в assistant_* клиент напрямую ничего не вставляет', async () => {
    const s = session(db, { uid: student });
    for (const t of (await tables()).filter((n) => n.startsWith('assistant_'))) {
      await expect(s.query(`INSERT INTO public.${t} DEFAULT VALUES`), t).rejects.toThrow();
      await expect(s.query(`DELETE FROM public.${t}`), t).rejects.toThrow();
    }
  });

  it('служебные функции недоступны клиентам', async () => {
    for (const who of ['anon', { uid: teacher }] as const) {
      await expect(session(db, who).rpc('forms_live__rand_slug')).rejects.toThrow(/permission denied/);
      await expect(session(db, who).rpc('forms_live__role', teacher)).rejects.toThrow(/permission denied/);
    }
  });

  it('список ссылок больше не публикуется', async () => {
    await expect(session(db, 'anon').rpc('forms_live_list_slugs')).rejects.toThrow();
  });
});

describe('изоляция данных', () => {
  it('результаты и управление доступны только владельцу', async () => {
    await expect(session(db, { uid: other }).rpc('forms_live_results', formId)).rejects.toThrow(/not_found/);
    await expect(session(db, { uid: student }).rpc('forms_live_results', formId)).rejects.toThrow();
    await expect(session(db, { uid: other }).rpc('forms_live_set_closing', formId, null, true)).rejects.toThrow();
    await expect(session(db, { uid: other }).rpc('forms_live_delete', formId)).rejects.toThrow();
    await expect(session(db, { uid: teacher }).rpc('forms_live_results', formId)).resolves.toBeTruthy();
  });

  it('ученик видит только свои попытки', async () => {
    const st = await startAttempt(db, student, testId);
    expect(st.status).toBe('active');
    const answers = Object.fromEntries(st.questions.filter((q) => q.type === 'short_text').map((q) => [q.id, 'Париж']));
    await session(db, { uid: student }).rpc('forms_live_submit', testId, answers);
    // forms_live_my — список форм автора: ученик и чужой учитель его содержимого не видят
    const owned = await session(db, { uid: teacher }).rpc('forms_live_my');
    expect(JSON.stringify(owned)).toContain(testId);
    for (const uid of [student, student2, other]) {
      expect(JSON.stringify(await session(db, { uid }).rpc('forms_live_my'))).not.toContain(testId);
    }
    // свою попытку ученик видит как отправленную, у другого ученика попытки нет
    expect((await startAttempt(db, student, testId)).status).toBe('submitted');
    const st2 = await session(db, { uid: student2 }).rpc('forms_live_state', testId, false);
    expect(st2.status).toBe('ready');
    const res = await session(db, { uid: teacher }).rpc('forms_live_results', testId);
    expect(res.responses).toHaveLength(1);
    expect(res.responses[0].score).toBe(2);
    expect(JSON.stringify(res)).not.toContain(student); // user_id участника наружу не отдаётся
  });

  it('отправленная попытка неизменяема', async () => {
    await expect(db.query("UPDATE public.forms_live_attempts SET answers='{}'::jsonb WHERE user_id=$1", [student])).rejects.toThrow(/attempt_locked/);
  });

  it('критичные поля нельзя подменить даже владельцем БД-триггеров', async () => {
    await expect(db.query('UPDATE public.forms_forms SET owner_id=$1 WHERE id=$2', [other, formId])).rejects.toThrow(/immutable_field/);
    await expect(db.query("UPDATE public.forms_forms SET slug='GEOAAA' WHERE id=$1", [formId])).rejects.toThrow(/immutable_field/);
    await expect(db.query('UPDATE public.forms_live_settings SET owner_id=$1 WHERE form_id=$2', [other, formId])).rejects.toThrow(/immutable_field/);
  });

  it('удаление формы владельцем убирает данные; чужая форма не удаляется', async () => {
    const id = await session(db, { uid: teacher }).rpc('forms_live_create', formPayload('form'));
    await session(db, { uid: teacher }).rpc('forms_live_delete', id);
    const left = await db.query('SELECT 1 FROM public.forms_forms WHERE id=$1', [id]);
    expect(left.rows).toHaveLength(0);
    await expect(session(db, { uid: teacher }).rpc('forms_live_delete', newId())).rejects.toThrow();
  });
});

describe('публичные данные', () => {
  it('аноним не видит название формы, где анонимные ответы выключены', async () => {
    const pub = await session(db, 'anon').rpc('forms_live_form_by_slug', slug.toLowerCase());
    expect(pub.title).toBeNull();
    expect(pub.allow_anonymous).toBe(false);
    const signed = await session(db, { uid: student }).rpc('forms_live_form_by_slug', ` ${slug} `);
    expect(signed.title).toBe('Анкета класса');
  });

  it('открытая форма показывает название анониму и принимает ответ', async () => {
    const id = await session(db, { uid: teacher }).rpc('forms_live_create', formPayload('form', { allow_anonymous: true }));
    const sl = await session(db, { uid: teacher }).rpc('forms_live_form_slug', id);
    const pub = await session(db, 'anon').rpc('forms_live_form_by_slug', sl);
    expect(pub.title).toBe('Анкета класса');
    const token = newId();
    const st = await session(db, 'anon').rpc('forms_live_state_anonymous', id, token, true);
    expect(st.status).toBe('active');
    const answers = Object.fromEntries(st.questions.filter((q: any) => q.type === 'short_text').map((q: any) => [q.id, 'x']));
    await session(db, 'anon').rpc('forms_live_submit_anonymous', id, token, 'a@example.test', answers);
  });

  it('аноним не отвечает в тест и не получает данные', async () => {
    await expect(session(db, 'anon').rpc('forms_live_state_anonymous', testId, newId(), true)).rejects.toThrow();
    await expect(session(db, 'anon').rpc('forms_live_results', formId)).rejects.toThrow();
  });

  it('неверная ссылка — not_found', async () => {
    for (const bad of ['', 'ABC123', 'GEO', 'GEO7K2X', newId(), "GEO'--"]) {
      await expect(session(db, 'anon').rpc('forms_live_form_by_slug', bad)).rejects.toThrow(/not_found/);
    }
    expect(slug).toMatch(SLUG_RE);
  });
});
