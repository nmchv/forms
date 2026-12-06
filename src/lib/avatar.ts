import { config } from './config';
import { supabase } from './supabase';

const AVATAR = `${config.avatarOrigin}/`;
let widget: any;
let queue: Promise<void> = Promise.resolve();

async function sync() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    widget?.destroy();
    widget = undefined;
    // гостю возвращаем обычную кнопку помощника
    document.documentElement.classList.remove('has-avatar-widget');
    window.dispatchEvent(new CustomEvent('assistant:refresh'));
    return;
  }

  const { data, error } = await supabase
    .from('profiles')
    .select('avatar_config')
    .eq('id', session.user.id)
    .maybeSingle();
  if (error) throw error;

  const url: string = AVATAR + 'embed/v1/avatar.js';
  const { createAvatarWidget, DEFAULT_CONFIG } = await import(/* @vite-ignore */ url);
  const config = data?.avatar_config ?? DEFAULT_CONFIG;

  if (widget) await widget.setConfig(config);
  else widget = createAvatarWidget({
    assetsBase: AVATAR,
    config,
    size: 'small',
    dialog: false,
    onClick: () => window.dispatchEvent(new CustomEvent('assistant:toggle')),
  });
  // аватар заменяет кнопку помощника; счётчик уведомлений обновляется заново
  document.documentElement.classList.add('has-avatar-widget');
  window.dispatchEvent(new CustomEvent('assistant:refresh'));
}

export function initAvatarWidget() {
  // по очереди, чтобы не создать два виджета
  const run = () => { queue = queue.then(sync).catch((e) => console.warn('Аватар не загрузился', e)); };
  supabase.auth.onAuthStateChange(() => { setTimeout(run, 0); });
  run();
}
