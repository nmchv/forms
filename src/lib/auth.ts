// Аутентификация (кто вошёл) и определение роли. Права на действия проверяет permissions.ts,
// а на сервере — RPC и RLS: наличие сессии само по себе доступа к функциям сервиса не даёт.
import { isAuthApiError, isAuthRetryableFetchError, isAuthSessionMissingError } from '@supabase/supabase-js';
import type { Session } from '@supabase/supabase-js';
import { config } from './config';
import { parseStoredRole, type UserRole } from './roles';
import { supabase, type SessionUser } from './supabase';

export type AuthStatus = 'authenticated' | 'unauthenticated' | 'expired' | 'error';
export type AuthErrorCode = 'none' | 'profile_error' | 'role_missing' | 'role_error' | 'auth_error' | 'network_error';

export interface AuthResult {
  status: AuthStatus;
  user: SessionUser | null;
  error: string | null;
  code: AuthErrorCode;
}

export const UNAUTHENTICATED: AuthResult = { status: 'unauthenticated', user: null, error: null, code: 'none' };

/** Что именно случилось с сессией. «Нет сети» не должно разлогинивать пользователя. */
export type SessionFailure = 'missing' | 'expired' | 'network' | 'unknown';

export function classifyAuthError(error: unknown): SessionFailure {
  if (isAuthRetryableFetchError(error)) return 'network';
  if (isAuthSessionMissingError(error)) return 'missing';
  if (isAuthApiError(error) && [400, 401, 403, 404, 422].includes(error.status)) return 'expired';
  if (error instanceof TypeError) return 'network'; // fetch упал до ответа сервера
  return 'unknown';
}

interface RoleLookup {
  role: UserRole | null;
  code: AuthErrorCode;
  error: string | null;
}

interface RoleSources {
  superAdmin: { data: { user_id: string } | null; error: { message: string } | null };
  stored: { data: { role: unknown } | null; error: { message: string } | null };
}

/** Чистая функция: из ответов базы получает роль. super_admin — только из super_admin_accounts. */
export function deriveRole(userId: string, sources: RoleSources): RoleLookup {
  if (sources.superAdmin.error) {
    return { role: null, code: 'role_error', error: 'Не удалось загрузить роль' };
  }
  if (sources.superAdmin.data?.user_id === userId) {
    return { role: 'super_admin', code: 'none', error: null };
  }
  if (sources.stored.error) {
    return { role: null, code: 'role_error', error: 'Не удалось загрузить роль' };
  }
  if (!sources.stored.data) {
    return {
      role: null,
      code: 'role_missing',
      error: 'Роль не назначена. Обратитесь к администратору, чтобы получить доступ к функциям сервиса.',
    };
  }
  const parsed = parseStoredRole(sources.stored.data.role);
  if (parsed.ok) return { role: parsed.role, code: 'none', error: null };
  if (parsed.reason === 'empty') {
    return {
      role: null,
      code: 'role_missing',
      error: 'Роль не назначена. Обратитесь к администратору, чтобы получить доступ к функциям сервиса.',
    };
  }
  return { role: null, code: 'role_error', error: `Неизвестная роль пользователя: ${String(parsed.value)}` };
}

async function fetchIdentity(userId: string) {
  const [profile, superAdmin, stored] = await Promise.all([
    supabase.from('profiles').select('username, display_name').eq('id', userId).maybeSingle(),
    supabase.from('super_admin_accounts').select('user_id').eq('user_id', userId).maybeSingle(),
    supabase.from('user_roles').select('role').eq('user_id', userId).maybeSingle(),
  ]);
  return { profile, superAdmin, stored };
}

function buildUser(session: Session, profile: { username: string | null; display_name: string | null } | null, role: UserRole | null): SessionUser {
  const email = session.user.email ?? null;
  return {
    id: session.user.id,
    email,
    username: profile?.username ?? null,
    display_name: profile?.display_name || email || 'Пользователь',
    role,
  };
}

async function loadAuth(): Promise<AuthResult> {
  let session: Session | null = null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    session = data.session;
  } catch (error) {
    const kind = classifyAuthError(error);
    if (kind === 'network') {
      return { status: 'error', user: null, error: 'Нет связи с сервером. Проверьте интернет и повторите попытку.', code: 'network_error' };
    }
    if (kind === 'missing') return UNAUTHENTICATED;
    if (kind === 'expired') {
      return { status: 'expired', user: null, error: 'Сессия истекла. Войдите ещё раз.', code: 'auth_error' };
    }
    console.error('[Auth] getSession error:', error);
    return { status: 'error', user: null, error: 'Не удалось проверить сессию.', code: 'auth_error' };
  }

  if (!session?.user) return UNAUTHENTICATED;

  try {
    const { profile, superAdmin, stored } = await fetchIdentity(session.user.id);
    const lookup = deriveRole(session.user.id, { superAdmin: superAdmin, stored: stored });
    const user = buildUser(session, profile.data ?? null, lookup.role);

    if (lookup.code !== 'none') {
      return { status: 'authenticated', user, error: lookup.error, code: lookup.code };
    }
    if (profile.error) {
      console.error('[Auth] profile error:', profile.error);
      return { status: 'authenticated', user, error: 'Не удалось загрузить профиль', code: 'profile_error' };
    }
    return { status: 'authenticated', user, error: null, code: 'none' };
  } catch (error) {
    console.error('[Auth] identity error:', error);
    const user = buildUser(session, null, null);
    return { status: 'authenticated', user, error: 'Не удалось загрузить роль', code: 'role_error' };
  }
}

/* ---------- Общее состояние: один запрос на страницу, обновление по событиям Supabase Auth ---------- */

const CACHE_TTL_MS = 60_000;
let cache: { value: AuthResult; at: number } | null = null;
let inflight: Promise<AuthResult> | null = null;
const listeners = new Set<(result: AuthResult) => void>();
let subscribed = false;
let notifyTimer: ReturnType<typeof setTimeout> | undefined;

const cacheable = (r: AuthResult) =>
  r.status !== 'error' && r.code !== 'network_error' && r.code !== 'profile_error' && r.code !== 'role_error';

export function invalidateAuth() {
  cache = null;
  inflight = null;
}

/**
 * Определяет текущего пользователя и его роль. Параллельные вызовы делят один запрос;
 * результат живёт минуту или до смены состояния входа. `force` пропускает кэш.
 */
export function resolveAuth(options: { force?: boolean } = {}): Promise<AuthResult> {
  ensureSubscribed();
  if (!options.force) {
    if (cache && Date.now() - cache.at < CACHE_TTL_MS) return Promise.resolve(cache.value);
    if (inflight) return inflight;
  } else {
    inflight = null;
  }
  const request: Promise<AuthResult> = loadAuth()
    .then((value) => {
      if (inflight === request) {
        if (cacheable(value)) cache = { value, at: Date.now() };
        inflight = null;
      }
      return value;
    })
    .catch((error) => {
      if (inflight === request) inflight = null;
      throw error;
    });
  inflight = request;
  return request;
}

function emit(result: AuthResult) {
  listeners.forEach((listener) => {
    try { listener(result); } catch (error) { console.error('[Auth] listener failed', error); }
  });
}

function scheduleRefresh() {
  // не вызываем запросы внутри обработчика onAuthStateChange: библиотека держит блокировку
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => {
    resolveAuth({ force: true }).then(emit).catch((error) => console.error('[Auth] refresh failed', error));
  }, 0);
}

function ensureSubscribed() {
  if (subscribed) return;
  subscribed = true;
  supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION') return;
    if (event === 'SIGNED_OUT') {
      clearTimeout(notifyTimer);
      invalidateAuth();
      emit(UNAUTHENTICATED);
      return;
    }
    // supabase-js шлёт SIGNED_IN при возврате на вкладку и TOKEN_REFRESHED при обновлении токена:
    // если пользователь тот же, роль перезапрашивать не нужно.
    const sameUser = !!session?.user && cache?.value.user?.id === session.user.id;
    if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && sameUser) return;
    invalidateAuth();
    scheduleRefresh();
  });
}

/**
 * Подписка на изменения: колбэк вызывается сразу с текущим состоянием и затем при входе, выходе
 * и смене пользователя — во всех компонентах одинаково. Возвращает функцию отписки.
 */
export function observeAuth(listener: (result: AuthResult) => void): () => void {
  listeners.add(listener);
  ensureSubscribed();
  resolveAuth().then(listener).catch((error) => {
    console.error('[Auth] resolve failed', error);
    listener({ status: 'error', user: null, error: 'Не удалось проверить сессию.', code: 'auth_error' });
  });
  return () => { listeners.delete(listener); };
}

export async function getCurrentUser(): Promise<SessionUser | null> {
  const result = await resolveAuth();
  return result.code === 'none' ? result.user : null;
}

/* ---------- Выход ---------- */

function clearStoredSession() {
  const key = config.authStorageKey;
  try {
    for (const name of [key, `${key}-code-verifier`, `${key}-user`]) localStorage.removeItem(name);
  } catch { /* хранилище недоступно */ }
}

/**
 * Завершает сессию в этом браузере. Даже если сервер не ответил, локальная сессия удаляется,
 * а все подписчики узнают о выходе.
 */
export async function signOut(): Promise<void> {
  let failed = false;
  try {
    // при успехе supabase-js сам пошлёт SIGNED_OUT, и подписчики обновятся в ensureSubscribed()
    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) throw error;
  } catch (error) {
    failed = true;
    console.warn('[Auth] signOut не дошёл до сервера, очищаем сессию локально', error);
    clearStoredSession();
  }
  clearTimeout(notifyTimer);
  invalidateAuth();
  if (failed) emit(UNAUTHENTICATED);
}
