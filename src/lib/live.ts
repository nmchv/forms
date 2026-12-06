// Общая часть для опубликованных анкет и тестов (функции из supabase/migrations/002_forms_live.sql)
import { supabase } from './supabase';
import { el } from './dom';
import { formPath } from './slug';

export type Kind = 'form' | 'test';
export type QuestionType = 'short_text' | 'long_text' | 'single_choice' | 'multiple_choice';
/** Текст ответа или список id выбранных вариантов */
export type Answer = string | string[];

export interface LiveQuestion {
  id: string;
  type: QuestionType;
  title: string;
  description: string;
  required: boolean;
  points: number;
  options: { id: string; text: string }[];
}

const ERRORS: Record<string, string> = {
  auth_required: 'Нужно войти в аккаунт.',
  forbidden: 'Создавать формы могут только учителя и суперадмины.',
  permission_denied: 'Недостаточно прав для этого действия.',
  service_access_required: 'У вас нет доступа к сервису Forms, либо он временно закрыт. Обратитесь к администратору.',
  not_found: 'Форма не найдена или у вас нет к ней доступа.',
  closed: 'Приём ответов уже закрыт. Ответы не отправлены.',
  not_started: 'Прохождение не начато. Обновите страницу.',
  required_missing: 'Ответьте на все обязательные вопросы.',
  invalid_data: 'Проверьте заполнение формы: сервер не принял данные.',
  closes_in_past: 'Дата закрытия должна быть в будущем.',
  slug_exhausted: 'Закончились свободные короткие ссылки. Сообщите об этом администратору.',
  network: 'Нет связи с сервером. Проверьте интернет и повторите попытку.',
};

export class LiveError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

interface RpcErrorLike { message?: string; code?: string }

/** Переводит ошибку Supabase в LiveError с понятным текстом. Ни одна ошибка не остаётся «тихой». */
export function toLiveError(error: RpcErrorLike): LiveError {
  const message = String(error?.message ?? '');
  const code = String(error?.code ?? '');
  if (code === 'PGRST202') {
    return new LiveError('no_migration', 'База ещё не настроена: примените миграции из supabase/migrations (см. README).');
  }
  if (code === 'PGRST301' || code === 'PGRST303' || /\bjwt\b/i.test(message)) {
    return new LiveError('auth_required', ERRORS.auth_required);
  }
  if (Object.prototype.hasOwnProperty.call(ERRORS, message)) return new LiveError(message, ERRORS[message]);
  if (code === '42501' || /permission denied/i.test(message)) {
    return new LiveError('permission_denied', ERRORS.permission_denied);
  }
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(message)) {
    return new LiveError('network', ERRORS.network);
  }
  return new LiveError('unknown', `Ошибка сервера: ${message || 'неизвестная ошибка'}`);
}

export async function rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  let result;
  try {
    result = await supabase.rpc(name, args);
  } catch (error) {
    throw toLiveError({ message: error instanceof Error ? error.message : String(error) });
  }
  if (result.error) throw toLiveError(result.error);
  return result.data as T;
}

export const formLink = (slug: string) => `${location.origin}${formPath(slug)}`;
export const resultsLink = (id: string) => `/results?id=${id}`;

export function formatDate(iso: string) {
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    .format(new Date(iso));
}

/** ISO → значение для <input type="datetime-local"> в часовом поясе пользователя */
export function toLocalInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function copyButton(text: string, label = 'Скопировать ссылку', className = 'btn btn-ghost btn-sm') {
  const button = el('button', { type: 'button', class: className }, label);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Ссылка скопирована';
      setTimeout(() => { button.textContent = label; }, 2000);
    } catch {
      window.prompt('Скопируйте ссылку:', text);
    }
  });
  return button;
}

/** Управление сроком приёма ответов (для автора) */
export function closingControl(formId: string, closesAt: string | null, isClosed: boolean, onChange: () => void) {
  const input = el('input', { type: 'datetime-local', class: 'fb-datetime', 'aria-label': 'Дата и время закрытия' });
  input.min = toLocalInput(new Date());
  if (closesAt && !isClosed) input.value = toLocalInput(new Date(closesAt));
  const error = el('p', { class: 'fb-error', role: 'alert', hidden: true });
  const buttons: HTMLButtonElement[] = [];

  const button = (label: string, run: () => { at: string | null; now: boolean } | string | null) => {
    const node = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, label);
    node.addEventListener('click', async () => {
      const next = run();
      if (next === null) return;
      error.hidden = typeof next !== 'string';
      if (typeof next === 'string') { error.textContent = next; return; }
      buttons.forEach((b) => { b.disabled = true; });
      try {
        await rpc('forms_live_set_closing', { p_form: formId, p_closes_at: next.at, p_close_now: next.now });
        onChange();
      } catch (err: any) {
        error.textContent = err?.message || String(err);
        error.hidden = false;
        buttons.forEach((b) => { b.disabled = false; });
      }
    });
    buttons.push(node);
    return node;
  };

  const status = isClosed ? `Приём ответов закрыт ${formatDate(closesAt!)}.`
    : closesAt ? `Ответы принимаются до ${formatDate(closesAt)}.` : 'Ответы принимаются без ограничения по времени.';

  const row = el('div', { class: 'lv-closing-row' }, input,
    button(isClosed ? 'Открыть до этой даты' : 'Установить срок', () => {
      if (!input.value) return 'Укажите дату и время.';
      const at = new Date(input.value);
      return at.getTime() > Date.now() ? { at: at.toISOString(), now: false } : 'Дата и время должны быть в будущем.';
    }),
  );
  if (closesAt) row.append(button(isClosed ? 'Открыть без срока' : 'Убрать срок', () => ({ at: null, now: false })));
  if (!isClosed) {
    row.append(button('Закрыть сейчас', () => (window.confirm('Закрыть приём ответов прямо сейчас? Начатые тесты будут сданы с уже сохранёнными ответами.')
      ? { at: null, now: true } : null)));
  }
  return el('div', { class: 'lv-closing' }, el('p', {}, status), row, error);
}
