/// <reference path="../.astro/types.d.ts" />

interface Window {
  /** Настройки для public/assistant-ui.js; заполняются в EcosystemScripts.astro и Header.astro. */
  NMCHV_FORMS_CONFIG?: {
    supabaseUrl: string;
    supabaseAnonKey: string;
    storageKey: string;
    loginOrigin?: string;
    getAccessToken?: () => Promise<string | null>;
    getUser?: () => Promise<{ name: string; role: string | null } | null>;
  };
}
