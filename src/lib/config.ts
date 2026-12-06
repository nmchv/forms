// Единая точка конфигурации Forms. Все адреса и ключи приходят из переменных окружения сборки
// (PUBLIC_*), поэтому их можно менять через GitHub Actions Variables без правки кода.
// Значения по умолчанию совпадают с тем, что разрешено в Edge Function `nmchv-sso`
// (список redirect_uri в репозитории nmchv/account): там перечислены адреса вида https://www.<сервис>.nmchv.ru/.

/** Приводит значение к origin без завершающего слэша; при ошибке возвращает запасное значение. */
export function normalizeOrigin(value: string | undefined | null, fallback: string): string {
  const raw = (value ?? '').trim();
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return fallback;
    return url.origin;
  } catch {
    return fallback;
  }
}

const env = import.meta.env;

export const DEFAULT_ORIGINS = {
  site: 'https://www.forms.nmchv.ru',
  login: 'https://www.login.nmchv.ru',
  admin: 'https://www.admin.nmchv.ru',
  avatar: 'https://www.avatar.nmchv.ru',
  main: 'https://www.nmchv.ru',
} as const;

export const config = {
  supabaseUrl: String(env.PUBLIC_SUPABASE_URL ?? '').trim(),
  supabaseAnonKey: String(env.PUBLIC_SUPABASE_ANON_KEY ?? '').trim(),
  /** Канонический адрес сервиса: на него перенаправляются другие варианты хоста (с www и без). */
  siteOrigin: normalizeOrigin(env.PUBLIC_SITE_URL, DEFAULT_ORIGINS.site),
  loginOrigin: normalizeOrigin(env.PUBLIC_SSO_LOGIN_URL, DEFAULT_ORIGINS.login),
  adminOrigin: normalizeOrigin(env.PUBLIC_ADMIN_URL, DEFAULT_ORIGINS.admin),
  avatarOrigin: normalizeOrigin(env.PUBLIC_AVATAR_URL, DEFAULT_ORIGINS.avatar),
  mainOrigin: normalizeOrigin(env.PUBLIC_MAIN_URL, DEFAULT_ORIGINS.main),
  /** Ключ localStorage с сессией: общий для supabase-js, скрипта единого входа и maintenance.js. */
  authStorageKey: 'nmchv-forms-auth',
  /** Код сервиса в Control Center. */
  serviceSlug: 'forms',
} as const;

export type AppConfig = typeof config;
