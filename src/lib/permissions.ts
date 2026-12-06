// Авторизация: может ли этот пользователь выполнить действие. Не путать с аутентификацией (auth.ts):
// действующая сессия сама по себе ничего не разрешает. Это проверка для интерфейса; настоящие
// ограничения выполняют RPC и RLS в Supabase (миграции 016–018), поэтому обход интерфейса ничего не даёт.
import type { AuthResult } from './auth';
import { canCreateForms } from './roles';

export type Permission =
  /** отвечать на анкеты и проходить тесты: нужен только вход, доступ к сервису проверяет сервер */
  | 'forms.take'
  /** создавать анкеты, тесты и формы обратной связи */
  | 'forms.create'
  /** смотреть список своих форм, результаты, менять срок и удалять */
  | 'forms.manage';

export type DenialReason =
  | 'unauthenticated'
  | 'expired'
  | 'network'
  | 'role_missing'
  | 'role_error'
  | 'forbidden_role';

export type DenialAction = 'login' | 'retry' | 'home';

export type Access =
  | { allowed: true }
  | { allowed: false; reason: DenialReason; title: string; message: string; action: DenialAction };

const deny = (reason: DenialReason, title: string, message: string, action: DenialAction): Access => ({
  allowed: false, reason, title, message, action,
});

export function authorize(auth: AuthResult, permission: Permission): Access {
  if (auth.status === 'unauthenticated') {
    return deny('unauthenticated', 'Нужно войти', 'Войдите в аккаунт nmchv, чтобы продолжить.', 'login');
  }
  if (auth.status === 'expired') {
    return deny('expired', 'Сессия истекла', 'Войдите ещё раз: данные на странице сохранены.', 'login');
  }
  if (auth.status === 'error' || !auth.user) {
    return deny('network', 'Не удалось проверить доступ', auth.error || 'Проверьте соединение и повторите попытку.', 'retry');
  }

  if (permission === 'forms.take') return { allowed: true };

  // создавать формы и управлять ими могут учителя и главный администратор
  if (canCreateForms(auth.user.role)) return { allowed: true };
  if (auth.code === 'role_error') {
    return deny('role_error', 'Не удалось определить роль', auth.error || 'Повторите попытку позже.', 'retry');
  }
  if (auth.user.role === null) {
    return deny(
      'role_missing',
      'Роль не назначена',
      'Администратор экосистемы ещё не назначил вам роль. Без неё создавать формы нельзя.',
      'home',
    );
  }
  return deny('forbidden_role', 'Недостаточно прав', 'Создавать формы и смотреть результаты могут только учителя и суперадмины.', 'home');
}
