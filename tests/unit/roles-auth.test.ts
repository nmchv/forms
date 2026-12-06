import { describe, expect, it } from 'vitest';
import { deriveRole, UNAUTHENTICATED, type AuthResult } from '../../src/lib/auth';
import { authorize } from '../../src/lib/permissions';
import { canCreateForms, isUserRole, parseStoredRole, roleLabel } from '../../src/lib/roles';

const none = { data: null, error: null };
const ok = (role: unknown) => ({ data: { role }, error: null });

describe('роли', () => {
  it('допускает только student | teacher | super_admin', () => {
    expect(['student', 'teacher', 'super_admin'].every(isUserRole)).toBe(true);
    for (const old of ['tutor', 'admin', '', null, undefined, 1]) expect(isUserRole(old)).toBe(false);
  });

  it('parseStoredRole не принимает super_admin и мусор из user_roles', () => {
    expect(parseStoredRole('teacher')).toEqual({ ok: true, role: 'teacher' });
    expect(parseStoredRole('super_admin')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseStoredRole('tutor')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(parseStoredRole(null)).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('создавать формы могут только учитель и суперадмин', () => {
    expect(canCreateForms('teacher')).toBe(true);
    expect(canCreateForms('super_admin')).toBe(true);
    expect(canCreateForms('student')).toBe(false);
    expect(canCreateForms(null)).toBe(false);
    expect(roleLabel(null)).toBe('Роль не назначена');
  });
});

describe('deriveRole', () => {
  const uid = 'u1';
  it('главный админ получает super_admin автоматически, без записи в user_roles', () => {
    expect(deriveRole(uid, { superAdmin: { data: { user_id: uid }, error: null }, stored: none }).role).toBe('super_admin');
  });
  it('запись super_admin_accounts другого пользователя ничего не даёт', () => {
    expect(deriveRole(uid, { superAdmin: { data: { user_id: 'other' }, error: null }, stored: ok('student') }).role).toBe('student');
  });
  it('нет роли → role_missing, а не ученик по умолчанию', () => {
    expect(deriveRole(uid, { superAdmin: none, stored: none })).toMatchObject({ role: null, code: 'role_missing' });
  });
  it('неизвестное значение → role_error без приведения типа', () => {
    expect(deriveRole(uid, { superAdmin: none, stored: ok('tutor') })).toMatchObject({ role: null, code: 'role_error' });
    expect(deriveRole(uid, { superAdmin: none, stored: ok('super_admin') })).toMatchObject({ role: null, code: 'role_error' });
  });
  it('ошибка запроса → role_error', () => {
    expect(deriveRole(uid, { superAdmin: { data: null, error: { message: 'x' } }, stored: ok('teacher') }).code).toBe('role_error');
    expect(deriveRole(uid, { superAdmin: none, stored: { data: null, error: { message: 'x' } } }).code).toBe('role_error');
  });
});

describe('authorize (авторизация отдельно от аутентификации)', () => {
  const user = (role: any): AuthResult => ({
    status: 'authenticated', error: null, code: role ? 'none' : 'role_missing',
    user: { id: 'u', email: 'a@b.c', username: 'u', displayName: 'U', role } as any,
  });

  it('гость и истёкшая сессия получают отправку ко входу', () => {
    expect(authorize(UNAUTHENTICATED, 'forms.take')).toMatchObject({ allowed: false, action: 'login' });
    expect(authorize({ ...UNAUTHENTICATED, status: 'expired' }, 'forms.create')).toMatchObject({ allowed: false, action: 'login' });
  });
  it('сбой сети — повтор, а не выход', () => {
    expect(authorize({ status: 'error', user: null, error: 'x', code: 'network_error' }, 'forms.manage')).toMatchObject({ allowed: false, action: 'retry' });
  });
  it('любой вошедший может отвечать на формы, ученик создавать — нет', () => {
    expect(authorize(user('student'), 'forms.take')).toEqual({ allowed: true });
    expect(authorize(user(null), 'forms.take')).toEqual({ allowed: true });
    expect(authorize(user('student'), 'forms.create')).toMatchObject({ allowed: false, reason: 'forbidden_role' });
    expect(authorize(user(null), 'forms.manage')).toMatchObject({ allowed: false, reason: 'role_missing' });
    expect(authorize(user('teacher'), 'forms.create')).toEqual({ allowed: true });
    expect(authorize(user('super_admin'), 'forms.manage')).toEqual({ allowed: true });
  });
});
