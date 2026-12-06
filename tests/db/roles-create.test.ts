import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDb, createUser, formPayload, session, SLUG_RE } from './helpers';

let db: PGlite;
beforeAll(async () => { db = await createDb(); });

const create = (uid: string, payload = formPayload()) => session(db, { uid }).rpc('forms_live_create', payload);

describe('роли и создание форм', () => {
  it('учитель создаёт форму и получает короткую ссылку', async () => {
    const uid = await createUser(db, { role: 'teacher' });
    const res = await create(uid);
    expect(res).toBeTruthy();
    const slug = await session(db, { uid }).rpc('forms_live_form_slug', res);
    expect(String(slug)).toMatch(SLUG_RE);
  });

  it('ученик, пользователь без роли и устаревшие tutor-роли создавать формы не могут', async () => {
    const cases = [
      await createUser(db, { role: 'student' }),
      await createUser(db, {}),
      await createUser(db, { tutorRole: 'tutor' }),
      await createUser(db, { tutorRole: 'admin' }),
      await createUser(db, { role: 'super_admin' }),
    ];
    for (const uid of cases) await expect(create(uid)).rejects.toThrow();
  });

  it('super_admin из super_admin_accounts может создавать формы', async () => {
    const uid = await createUser(db, { superAdmin: true });
    await expect(create(uid)).resolves.toBeTruthy();
  });

  it('закрытый шлюз обслуживания блокирует создание', async () => {
    const uid = await createUser(db, { role: 'teacher' });
    await db.exec("INSERT INTO cc_test_state (key, value) VALUES ('gate:forms', 'closed') ON CONFLICT (key) DO UPDATE SET value='closed'");
    await expect(create(uid)).rejects.toThrow(/service_access_required/);
    await db.exec("DELETE FROM cc_test_state WHERE key = 'gate:forms'");
  });

  it('повтор с тем же request_id идемпотентен', async () => {
    const uid = await createUser(db, { role: 'teacher' });
    const p = formPayload();
    const a = await create(uid, p);
    const b = await create(uid, p);
    expect(b).toBe(a);
  });

  it('анонимный вызов запрещён', async () => {
    await expect(session(db, 'anon').rpc('forms_live_create', formPayload())).rejects.toThrow();
  });
});
