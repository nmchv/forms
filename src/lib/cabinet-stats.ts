// Статистика личного кабинета. Считается из ответа forms_live_my, поэтому новых миграций не нужно.
import type { Kind } from './live';

export interface CabinetForm {
  id: string;
  slug: string;
  title: string;
  kind: Kind;
  created_at: string;
  allow_anonymous?: boolean;
  is_closed: boolean;
  responses: number;
}

export type Variant = 'form' | 'test' | 'feedback';

export const variantOf = (f: Pick<CabinetForm, 'kind' | 'allow_anonymous'>): Variant =>
  f.kind === 'test' ? 'test' : f.allow_anonymous ? 'feedback' : 'form';

export interface CabinetStats {
  total: number;
  responses: number;
  open: number;
  /** среднее число ответов на форму, один знак после запятой */
  average: number;
  byVariant: Record<Variant, { forms: number; responses: number }>;
  /** формы с ответами, самые популярные первыми */
  popular: CabinetForm[];
  /** последние созданные */
  recent: CabinetForm[];
}

export function cabinetStats(forms: CabinetForm[], limit = 5): CabinetStats {
  const byVariant: CabinetStats['byVariant'] = {
    form: { forms: 0, responses: 0 },
    test: { forms: 0, responses: 0 },
    feedback: { forms: 0, responses: 0 },
  };
  let responses = 0;
  let open = 0;
  for (const f of forms) {
    const group = byVariant[variantOf(f)];
    group.forms += 1;
    group.responses += f.responses;
    responses += f.responses;
    if (!f.is_closed) open += 1;
  }
  return {
    total: forms.length,
    responses,
    open,
    average: forms.length ? Math.round((responses / forms.length) * 10) / 10 : 0,
    byVariant,
    popular: forms.filter((f) => f.responses > 0).sort((a, b) => b.responses - a.responses).slice(0, limit),
    recent: [...forms].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, limit),
  };
}
