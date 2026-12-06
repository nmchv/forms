// Тесты миграций выполняются на настоящем PostgreSQL (PGlite, WASM): роли anon/authenticated, RLS и триггеры
// работают так же, как в Supabase. Центральная БД заменена упрощённой копией (fixtures/central-schema.sql).
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MIGRATIONS_DIR = join(root, 'supabase', 'migrations');

export async function createDb(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(readFileSync(join(root, 'tests', 'db', 'fixtures', 'central-schema.sql'), 'utf8'));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    try {
      await db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    } catch (error) {
      throw new Error(`Миграция ${file} не применилась: ${(error as Error).message}`);
    }
  }
  return db;
}

export interface UserSpec {
  /** Роль в public.user_roles (центральная структура) */
  role?: string;
  /** Запись в public.super_admin_accounts */
  superAdmin?: boolean;
  /** Запись в устаревшей tutor_user_roles */
  tutorRole?: 'student' | 'tutor' | 'admin';
  email?: string;
}

/** Создаёт пользователя от имени владельца БД (как это делают сервисные функции Supabase). */
export async function createUser(db: PGlite, spec: UserSpec = {}): Promise<string> {
  const id = randomUUID();
  const email = spec.email ?? `${id.slice(0, 8)}@example.test`;
  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  await db.query('INSERT INTO public.profiles (id, username, display_name) VALUES ($1, $2, $3)', [id, id.slice(0, 8), `User ${id.slice(0, 4)}`]);
  if (spec.role) await db.query('INSERT INTO public.user_roles (user_id, role) VALUES ($1, $2)', [id, spec.role]);
  if (spec.superAdmin) await db.query('INSERT INTO public.super_admin_accounts (user_id) VALUES ($1)', [id]);
  if (spec.tutorRole) await db.query('INSERT INTO public.tutor_user_roles (user_id, role) VALUES ($1, $2)', [id, spec.tutorRole]);
  return id;
}

export type Who = { uid: string } | 'anon';

/** Выполняет SQL так, как это делает PostgREST: под ролью anon/authenticated и с claims запроса. */
export function session(db: PGlite, who: Who) {
  const enter = async () => {
    const sub = who === 'anon' ? '' : who.uid;
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [sub]);
    await db.exec(`SET ROLE ${who === 'anon' ? 'anon' : 'authenticated'}`);
  };
  const leave = async () => {
    await db.exec('RESET ROLE');
    await db.query("SELECT set_config('request.jwt.claim.sub', '', false)");
  };
  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    await enter();
    try {
      return (await db.query<T>(sql, params)).rows;
    } finally {
      await leave();
    }
  };
  /** Вызов RPC-функции как из supabase.rpc(name, args) */
  const rpc = async <T = any>(name: string, ...args: unknown[]): Promise<T> => {
    const placeholders = args.map((_, i) => `$${i + 1}`).join(', ');
    const rows = await query<{ result: T }>(`SELECT public.${name}(${placeholders}) AS result`, args);
    return rows[0].result;
  };
  return { query, rpc };
}

export const newId = () => randomUUID();

export type Kind = 'form' | 'test';

/** Корректное описание формы для forms_live_create */
export function formPayload(kind: Kind = 'form', over: Record<string, unknown> = {}) {
  const isTest = kind === 'test';
  return {
    kind,
    allow_anonymous: false,
    request_id: randomUUID(),
    title: isTest ? 'Тест по географии' : 'Анкета класса',
    description: 'Описание',
    closes_at: null,
    time_limit_minutes: null,
    questions: [
      { type: 'short_text', title: 'Столица Франции?', description: '', required: true, points: 2, options: [], accepted: isTest ? ['Париж'] : [] },
      {
        type: 'single_choice', title: 'Самая длинная река?', description: '', required: false, points: 1, accepted: [],
        options: [{ text: 'Нил', correct: isTest }, { text: 'Дон', correct: false }],
      },
    ],
    ...over,
  };
}

export const SLUG_RE = /^(GEO|MAP|ATLAS|GRID|TERRA)[A-Z0-9]{3}$/;

/** Состояние формы глазами участника: id вопросов и вариантов нужны, чтобы собрать ответы */
export async function startAttempt(db: PGlite, uid: string, formId: string) {
  const state = await session(db, { uid }).rpc('forms_live_state', formId, true);
  return state as { status: string; questions: { id: string; type: string; options: { id: string; text: string }[] }[] };
}
