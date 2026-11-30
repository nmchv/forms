import { supabase, type SessionUser, type UserRole } from './supabase';

export type AuthStatus = 'checking' | 'authenticated' | 'unauthenticated' | 'expired';
export type AuthErrorCode = 'none' | 'profile_error' | 'role_missing' | 'role_error' | 'auth_error';

export interface AuthResult {
  status: AuthStatus;
  user: SessionUser | null;
  error: string | null;
  code: AuthErrorCode;
}

function buildUser(
  user: { id: string; email: string | null },
  profile: { username: string | null; display_name: string | null } | null,
  role: UserRole | null,
): SessionUser {
  return {
    id: user.id,
    email: user.email,
    username: profile?.username ?? null,
    display_name: profile?.display_name ?? user.email ?? 'Пользователь',
    role,
  };
}

async function fetchProfile(userId: string) {
  const { data, error } = await supabase
    .from('profiles')
    .select('username, display_name')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    return { profile: null, error: error.message };
  }

  return { profile: data ?? null, error: null };
}

async function fetchRole(userId: string) {
  // 1. Сначала проверяем, является ли пользователь главным супер-администратором.
  const { data: superAdmin, error: superAdminError } = await supabase
    .from('super_admin_accounts')
    .select('user_id')
    .eq('singleton', true)
    .maybeSingle();

  if (superAdminError) {
    return { role: null, missing: false, error: superAdminError.message };
  }

  if (superAdmin?.user_id === userId) {
    return {
      role: 'super_admin' as UserRole,
      missing: false,
      error: null,
    };
  }

  // 2. Если пользователь не супер-администратор, получаем его центральную роль.
  const { data, error } = await supabase
    .from('user_roles')
    .select('role')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    return { role: null, missing: false, error: error.message };
  }

  if (!data) {
    return { role: null, missing: true, error: null };
  }

  const allowedRoles: UserRole[] = ['student', 'teacher', 'super_admin'];

  if (!allowedRoles.includes(data.role as UserRole)) {
    return {
      role: null,
      missing: false,
      error: `Неизвестная роль пользователя: ${data.role}`,
    };
  }

  return {
    role: data.role as UserRole,
    missing: false,
    error: null,
  };
}

export async function resolveAuth(): Promise<AuthResult> {
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();

  if (sessionError) {
    console.error('[Auth] getSession error:', sessionError);
  }

  if (sessionError || !session?.user) {
    return {
      status: 'unauthenticated',
      user: null,
      error: 'Активная сессия не найдена',
      code: 'auth_error',
    };
  }

  const { data: { user }, error: userError } = await supabase.auth.getUser();

  if (userError) {
    console.error('[Auth] getUser error:', userError);
  }

  if (userError || !user) {
    return {
      status: 'expired',
      user: null,
      error: userError?.message || 'Сессия истекла',
      code: 'auth_error',
    };
  }

  const { profile, error: profileError } = await fetchProfile(user.id);

  if (profileError) {
    return {
      status: 'authenticated',
      user: buildUser(user, null, null),
      error: 'Не удалось загрузить профиль',
      code: 'profile_error',
    };
  }

  const { role, missing, error: roleError } = await fetchRole(user.id);

  if (roleError) {
    return {
      status: 'authenticated',
      user: buildUser(user, profile, null),
      error: 'Не удалось загрузить роль',
      code: 'role_error',
    };
  }

  const sessionUser = buildUser(user, profile, role);

  if (missing) {
    return {
      status: 'authenticated',
      user: sessionUser,
      error: 'Роль не назначена. Обратитесь к администратору, чтобы получить доступ к формам.',
      code: 'role_missing',
    };
  }

  return {
    status: 'authenticated',
    user: sessionUser,
    error: null,
    code: 'none',
  };
}

export async function getCurrentUser(): Promise<SessionUser | null> {
  const result = await resolveAuth();
  return result.code === 'none' ? result.user : null;
}

export async function signOut() {
  await supabase.auth.signOut();
}
