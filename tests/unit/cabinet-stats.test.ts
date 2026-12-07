import { describe, expect, it } from 'vitest';
import { cabinetStats, type CabinetForm } from '../../src/lib/cabinet-stats';

const form = (id: string, extra: Partial<CabinetForm> = {}): CabinetForm => ({
  id, slug: id, title: id, kind: 'form', created_at: '2026-12-01T10:00:00Z', is_closed: false, responses: 0, ...extra,
});

describe('статистика личного кабинета', () => {
  it('без форм даёт нули', () => {
    expect(cabinetStats([])).toMatchObject({ total: 0, responses: 0, open: 0, average: 0, popular: [], recent: [] });
  });

  it('считает ответы, виды и порядок', () => {
    const stats = cabinetStats([
      form('a', { responses: 2 }),
      form('b', { kind: 'test', responses: 5, is_closed: true, created_at: '2026-12-03T10:00:00Z' }),
      form('c', { allow_anonymous: true, created_at: '2026-12-02T10:00:00Z' }),
    ]);
    expect(stats).toMatchObject({ total: 3, responses: 7, open: 2, average: 2.3 });
    expect(stats.byVariant).toEqual({
      form: { forms: 1, responses: 2 },
      test: { forms: 1, responses: 5 },
      feedback: { forms: 1, responses: 0 },
    });
    expect(stats.popular.map((f) => f.id)).toEqual(['b', 'a']);
    expect(stats.recent.map((f) => f.id)).toEqual(['b', 'c', 'a']);
  });
});
