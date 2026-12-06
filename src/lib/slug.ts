// Короткие ссылки на формы: префикс + три символа из заглавных латинских букв и цифр, например GEO7K2.
// Формат совпадает с генератором и CHECK-ограничением в supabase/migrations/016_short_links.sql.
// Всего 5 префиксов × 36³ = 233 280 идентификаторов; длинные ссылки с UUID для участников не используются.

export const SLUG_PREFIXES = ['GEO', 'MAP', 'ATLAS', 'GRID', 'TERRA'] as const;
export const SLUG_PATTERN = new RegExp(`^(?:${SLUG_PREFIXES.join('|')})[A-Z0-9]{3}$`);
export const SLUG_CAPACITY = SLUG_PREFIXES.length * 36 ** 3;

/** Ссылки вводят с телефона и копируют из мессенджеров: регистр и пробелы не должны мешать. */
export function normalizeSlug(input: string): string {
  return String(input ?? '').trim().toUpperCase();
}

export function isValidSlug(input: string): boolean {
  return SLUG_PATTERN.test(normalizeSlug(input));
}

/** Основная ссылка для участников: только шапка и форма. */
export const formPath = (slug: string) => `/form/${normalizeSlug(slug)}`;

const FORM_PATH = /^\/(?:form|f)\/([^/]+)\/?$/;

/** Достаёт короткий идентификатор из пути /form/<slug> или /f/<slug>; null — путь не про форму. */
export function parseFormPath(pathname: string): string | null {
  const match = FORM_PATH.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
