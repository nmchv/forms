import { signOut } from './auth';
import { config } from './config';

declare global {
  interface Window {
    NMCHV_SSO?: { start: () => void };
  }
}

const SSO_WAIT_MS = 4000;

/** Ждёт общий скрипт единого входа (login.nmchv.ru/scripts/nmchv-sso.js): он грузится с defer и может опоздать. */
function waitForSSO(): Promise<Window['NMCHV_SSO']> {
  if (window.NMCHV_SSO) return Promise.resolve(window.NMCHV_SSO);
  return new Promise((resolve) => {
    const done = () => {
      window.removeEventListener('nmchv-sso-ready', done);
      clearTimeout(timer);
      resolve(window.NMCHV_SSO);
    };
    const timer = setTimeout(done, SSO_WAIT_MS);
    window.addEventListener('nmchv-sso-ready', done);
  });
}

/**
 * Начинает единый вход: скрипт сохраняет путь возврата, уводит на login.nmchv.ru и возвращает
 * пользователя на ту же страницу уже с сессией. Если скрипт недоступен, открываем страницу входа.
 */
export async function initiateSSO(): Promise<void> {
  const sso = await waitForSSO();
  if (sso) {
    sso.start();
    return;
  }
  window.location.assign(`${config.loginOrigin}/`);
}

export async function signOutSSO() {
  await signOut();
  window.location.replace('/');
}
