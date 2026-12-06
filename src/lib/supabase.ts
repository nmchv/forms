import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { config } from './config';
import type { UserRole } from './roles';

if (!config.supabaseUrl || !config.supabaseAnonKey) {
  throw new Error('Отсутствуют PUBLIC_SUPABASE_URL или PUBLIC_SUPABASE_ANON_KEY. См. .env.example');
}

export const supabase: SupabaseClient = createClient(config.supabaseUrl, config.supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    storageKey: config.authStorageKey,
    detectSessionInUrl: false,
  },
});

export type { UserRole } from './roles';

export interface SessionUser {
  id: string;
  email: string | null;
  username: string | null;
  display_name: string;
  role: UserRole | null;
}
