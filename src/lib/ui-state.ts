// Единые состояния интерфейса: загрузка, ошибка, пусто, нет доступа. Текст вставляется только через textContent.
import { el } from './dom';
import { initiateSSO } from './sso';
import type { Access } from './permissions';

type Denied = Extract<Access, { allowed: false }>;

interface StateOptions {
  title?: string;
  text: string;
  /** error — сообщается программам экранного доступа сразу, info — вежливо */
  tone?: 'info' | 'error';
  actions?: Node[];
}

export function stateBlock({ title, text, tone = 'info', actions = [] }: StateOptions): HTMLElement {
  const box = el('section', { class: 'fb-sheet fb-pv-head lv-message', tabindex: -1, role: tone === 'error' ? 'alert' : 'status' });
  if (title) box.append(el('h2', {}, title));
  box.append(el('p', { class: 'fb-pv-text' }, text));
  if (actions.length) box.append(el('div', { class: 'lv-actions' }, ...actions));
  return box;
}

export function loadingBlock(text = 'Загружаем…'): HTMLElement {
  return el('div', { class: 'loading-row', role: 'status' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('p', {}, text));
}

export function actionButton(label: string, run: () => void, ghost = false): HTMLButtonElement {
  const button = el('button', { type: 'button', class: ghost ? 'btn btn-ghost' : 'btn' }, label);
  button.addEventListener('click', run);
  return button;
}

/** Блок «нет доступа» с подходящим действием: войти, повторить или вернуться на главную. */
export function deniedBlock(access: Denied, retry: () => void): HTMLElement {
  const action = access.action === 'login' ? actionButton('Войти через nmchv', initiateSSO)
    : access.action === 'retry' ? actionButton('Попробовать ещё раз', retry)
      : el('a', { href: '/', class: 'btn' }, 'На главную');
  return stateBlock({
    title: access.title,
    text: access.message,
    tone: access.reason === 'network' || access.reason === 'role_error' ? 'error' : 'info',
    actions: [action],
  });
}
