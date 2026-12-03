import { signOut } from './auth';

const LOGIN_URL = import.meta.env.PUBLIC_SSO_LOGIN_URL || 'https://www.login.nmchv.ru';

declare global {
  interface Window {
    NMCHV_SSO?: { start: () => void };
  }
}

export function initiateSSO() {
  if (window.NMCHV_SSO) {
    window.NMCHV_SSO.start();
    return;
  }
  window.location.assign(LOGIN_URL);
}

export async function signOutSSO() {
  await signOut();
  window.location.replace('/');
}
