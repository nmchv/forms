import { describe, expect, it } from 'vitest';
import { normalizeOrigin } from '../../src/lib/config';
import { toLiveError } from '../../src/lib/live';
import { formPath, isValidSlug, normalizeSlug, parseFormPath, SLUG_CAPACITY } from '../../src/lib/slug';

describe('короткие ссылки', () => {
  it('формат: префикс + три символа', () => {
    for (const ok of ['GEO7K2', 'MAP000', 'ATLASZZZ', 'GRID1A2', 'TERRA9X9']) expect(isValidSlug(ok)).toBe(true);
    for (const bad of ['', 'GEO', 'GEO12', 'GEO1234', 'ABC123', 'GEO-12', '550e8400-e29b-41d4-a716-446655440000']) expect(isValidSlug(bad)).toBe(false);
    expect(SLUG_CAPACITY).toBe(233_280);
  });
  it('регистр и пробелы не мешают', () => {
    expect(normalizeSlug(' geo7k2 ')).toBe('GEO7K2');
    expect(isValidSlug('geo7k2')).toBe(true);
    expect(formPath('geo7k2')).toBe('/form/GEO7K2');
  });
  it('parseFormPath понимает /form/ и /f/', () => {
    expect(parseFormPath('/form/GEO7K2')).toBe('GEO7K2');
    expect(parseFormPath('/f/GEO7K2/')).toBe('GEO7K2');
    expect(parseFormPath('/my')).toBeNull();
    expect(parseFormPath('/form/a/b')).toBeNull();
  });
});

describe('домен', () => {
  it('приводит адрес к origin без слэша и www-вариантов', () => {
    expect(normalizeOrigin('https://forms.nmchv.ru/', 'x')).toBe('https://forms.nmchv.ru');
    expect(normalizeOrigin('https://www.forms.nmchv.ru/path?q=1', 'x')).toBe('https://www.forms.nmchv.ru');
  });
  it('небезопасные и пустые значения → запасной адрес', () => {
    for (const v of ['', undefined, 'not a url', 'http://forms.nmchv.ru', 'javascript:alert(1)']) expect(normalizeOrigin(v as any, 'FALLBACK')).toBe('FALLBACK');
    expect(normalizeOrigin('http://localhost:4321', 'x')).toBe('http://localhost:4321');
  });
});

describe('ошибки Supabase', () => {
  it('сопоставляются с понятными кодами', () => {
    expect(toLiveError({ message: 'forbidden' }).code).toBe('forbidden');
    expect(toLiveError({ message: 'service_access_required' }).code).toBe('service_access_required');
    expect(toLiveError({ code: 'PGRST202', message: 'x' }).code).toBe('no_migration');
    expect(toLiveError({ code: 'PGRST301', message: 'x' }).code).toBe('auth_required');
    expect(toLiveError({ message: 'JWT expired' }).code).toBe('auth_required');
    expect(toLiveError({ code: '42501', message: 'x' }).code).toBe('permission_denied');
    expect(toLiveError({ message: 'TypeError: Failed to fetch' }).code).toBe('network');
    expect(toLiveError({ message: 'toString' }).code).toBe('unknown');
  });
});
