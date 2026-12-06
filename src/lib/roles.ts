// Роли экосистемы NMCHV: student | teacher | super_admin.
//  - student и teacher назначаются в Control Center и хранятся в public.user_roles;
//  - super_admin определяется только по public.super_admin_accounts (единственный главный администратор).
// Старые роли сервиса Tutor (student | tutor | admin, таблица tutor_user_roles) Forms больше не использует.

export const USER_ROLES = ['student', 'teacher', 'super_admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Роли, которые вправе лежать в public.user_roles. */
export const STORED_ROLES = ['student', 'teacher'] as const;
export type StoredRole = (typeof STORED_ROLES)[number];

export const ROLE_LABELS: Record<UserRole, string> = {
  student: 'Ученик',
  teacher: 'Учитель',
  super_admin: 'Суперадмин',
};

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

export function isStoredRole(value: unknown): value is StoredRole {
  return typeof value === 'string' && (STORED_ROLES as readonly string[]).includes(value);
}

export type RoleParse =
  | { ok: true; role: StoredRole }
  | { ok: false; reason: 'empty' | 'invalid'; value: unknown };

/**
 * Проверяет значение роли, полученное из базы. Значение приводится к типу только после проверки;
 * `super_admin` из user_roles не принимается: он выдаётся исключительно через super_admin_accounts.
 */
export function parseStoredRole(value: unknown): RoleParse {
  if (value === null || value === undefined || value === '') return { ok: false, reason: 'empty', value };
  if (isStoredRole(value)) return { ok: true, role: value };
  return { ok: false, reason: 'invalid', value };
}

export function roleLabel(role: UserRole | null | undefined): string {
  return role ? ROLE_LABELS[role] : 'Роль не назначена';
}

export function canCreateForms(role: UserRole | null | undefined): boolean {
  return role === 'teacher' || role === 'super_admin';
}
