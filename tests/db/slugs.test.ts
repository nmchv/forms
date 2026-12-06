import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDb, createUser, formPayload, session, SLUG_RE } from './helpers';

let db: PGlite;
beforeAll(async () => { db = await createDb(); });

describe('короткие ссылки', () => {
  it('генератор выдаёт только допустимый формат и покрывает все префиксы', async () => {
    const rows = (await db.query<{ s: string }>('SELECT public.forms_live__rand_slug() AS s FROM generate_series(1, 1500)')).rows;
    const prefixes = new Set<string>();
    for (const { s } of rows) {
      expect(s).toMatch(SLUG_RE);
      prefixes.add(s.replace(/[A-Z0-9]{3}$/, ''));
    }
    expect([...prefixes].sort()).toEqual(['ATLAS', 'GEO', 'GRID', 'MAP', 'TERRA']);
  });

  it('символы распределены равномерно', async () => {
    const rows = (await db.query<{ s: string }>('SELECT public.forms_live__rand_slug() AS s FROM generate_series(1, 4000)')).rows;
    const count = new Map<string, number>();
    for (const { s } of rows) for (const ch of s.slice(-3)) count.set(ch, (count.get(ch) ?? 0) + 1);
    expect(count.size).toBe(36);
    const expected = (4000 * 3) / 36;
    for (const n of count.values()) expect(Math.abs(n - expected)).toBeLessThan(expected * 0.4);
  });

  it('ссылки форм уникальны', async () => {
    const uid = await createUser(db, { role: 'teacher' });
    const s = session(db, { uid });
    const slugs = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const id = await s.rpc('forms_live_create', formPayload());
      slugs.add(await s.rpc('forms_live_form_slug', id));
    }
    expect(slugs.size).toBe(40);
  });

  it('формат закреплён ограничением БД', async () => {
    const uid = await createUser(db, { role: 'teacher' });
    await expect(db.query("INSERT INTO public.forms_forms (owner_id, title, slug) VALUES ($1, 't', 'LONG-UUID-LINK')", [uid])).rejects.toThrow();
  });

  it('при коллизии берётся другое значение, при исчерпании — slug_exhausted', async () => {
    const fresh = await createDb();
    const uid = await createUser(fresh, { role: 'teacher' });
    const a = await session(fresh, { uid }).rpc('forms_live_create', formPayload());
    const slugA = await session(fresh, { uid }).rpc('forms_live_form_slug', a);
    // генератор всегда возвращает уже занятую ссылку → исчерпание
    await fresh.exec(`CREATE OR REPLACE FUNCTION public.forms_live__rand_slug() RETURNS text LANGUAGE sql AS $$ SELECT '${slugA}'::text $$`);
    await expect(session(fresh, { uid }).rpc('forms_live_create', formPayload())).rejects.toThrow(/slug_exhausted/);
    // после неудачи форма не остаётся без ссылки (транзакция откатилась)
    const orphans = await fresh.query('SELECT 1 FROM public.forms_forms WHERE slug IS NULL');
    expect(orphans.rows).toHaveLength(0);
  });
});
