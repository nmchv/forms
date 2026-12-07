// Личный кабинет: профиль, быстрые действия и статистика по своим формам.
// Пользовательский текст попадает в DOM только через textContent.
import { observeAuth, resolveAuth, signOut, type AuthResult } from './auth';
import { authorize } from './permissions';
import { canCreateForms, roleLabel } from './roles';
import { $, el, plural } from './dom';
import { formPath } from './slug';
import { deniedBlock, loadingBlock, stateBlock, actionButton } from './ui-state';
import { copyButton, formLink, formatDate, resultsLink, rpc } from './live';
import { cabinetStats, variantOf, type CabinetForm, type CabinetStats, type Variant } from './cabinet-stats';

const VARIANTS: [Variant, string, string][] = [
  ['form', 'Анкета', 'Анкеты'],
  ['test', 'Тест', 'Тесты'],
  ['feedback', 'Обратная связь', 'Обратная связь'],
];
const variantName = (v: Variant) => VARIANTS.find(([key]) => key === v)![1];

const formsCount = (n: number) => plural(n, 'форма', 'формы', 'форм');
const answersCount = (n: number) => plural(n, 'ответ', 'ответа', 'ответов');

function tile(label: string, value: number) {
  return el('div', { class: 'cb-tile' },
    el('span', { class: 'cb-tile-value' }, value.toLocaleString('ru-RU')),
    el('span', { class: 'cb-tile-label' }, label));
}

function bar(label: string, note: string, value: number, max: number, href?: string) {
  const fill = el('span', { class: 'cb-bar-fill' });
  fill.style.width = `${max ? (value / max) * 100 : 0}%`;
  return el('li', {},
    el('div', { class: 'cb-bar-head' },
      href ? el('a', { href }, label) : el('span', {}, label),
      el('span', { class: 'cb-muted' }, note)),
    el('div', { class: 'cb-bar-track', 'aria-hidden': 'true' }, fill));
}

function panel(title: string, ...children: Node[]) {
  return el('section', { class: 'cb-panel' }, el('h2', {}, title), ...children);
}

function recentRow(f: CabinetForm) {
  return el('li', { class: 'cb-row' },
    el('div', { class: 'cb-row-main' },
      el('h3', {}, f.title),
      el('p', { class: 'cb-muted' }, `${variantName(variantOf(f))}, создана ${formatDate(f.created_at)}`),
      el('span', { class: `cb-status${f.is_closed ? ' is-closed' : ''}` }, f.is_closed ? 'Приём закрыт' : 'Принимает ответы')),
    el('div', { class: 'cb-row-actions' },
      el('a', { href: resultsLink(f.id), class: 'btn btn-sm' }, `Результаты: ${f.responses}`),
      copyButton(formLink(f.slug)),
      el('a', { href: formPath(f.slug), class: 'btn btn-ghost btn-sm' }, 'Открыть')));
}

function statsView(stats: CabinetStats): Node[] {
  const tiles = el('div', { class: 'cb-tiles' },
    tile('Всего форм', stats.total),
    tile('Всего ответов', stats.responses),
    tile('Принимают ответы', stats.open),
    tile('Ответов на форму в среднем', stats.average));

  if (!stats.total) {
    return [tiles, stateBlock({ title: 'Форм пока нет', text: 'Создайте первую кнопками выше: здесь появятся ответы и статистика.' })];
  }

  const maxForms = Math.max(...VARIANTS.map(([key]) => stats.byVariant[key].forms));
  const types = panel('По видам', el('ul', { class: 'cb-bars' }, ...VARIANTS.map(([key, , label]) => {
    const group = stats.byVariant[key];
    return bar(label, `${formsCount(group.forms)}, ${answersCount(group.responses)}`, group.forms, maxForms);
  })));

  const maxResponses = stats.popular[0]?.responses ?? 0;
  const popular = panel('Больше всего ответов', stats.popular.length
    ? el('ul', { class: 'cb-bars' }, ...stats.popular.map((f) => bar(f.title, answersCount(f.responses), f.responses, maxResponses, resultsLink(f.id))))
    : el('p', { class: 'cb-muted' }, 'Ответов пока нет. Отправьте ссылку участникам.'));

  const recent = panel('Последние формы',
    el('ul', { class: 'cb-rows' }, ...stats.recent.map(recentRow)),
    el('a', { href: '/my', class: 'btn btn-ghost btn-sm cb-all' }, 'Все мои формы'));

  return [tiles, el('div', { class: 'cb-columns' }, types, popular), recent];
}

export function initCabinet() {
  const root = $('cb-root');
  const profile = $('cb-profile');
  const create = $('cb-create');
  const body = $('cb-body');
  let run = 0;

  $('cb-logout').addEventListener('click', () => { void signOut(); });

  const retry = () => {
    void resolveAuth({ force: true }).then(render);
  };

  async function render(auth: AuthResult) {
    // состояние входа могло смениться, пока грузилась статистика: устаревший ответ не показываем
    const current = ++run;

    const signedIn = authorize(auth, 'forms.take');
    if (!signedIn.allowed || !auth.user) {
      profile.hidden = true;
      create.hidden = true;
      body.replaceChildren();
      root.replaceChildren(signedIn.allowed ? loadingBlock() : deniedBlock(signedIn, retry));
      return;
    }

    const user = auth.user;
    root.replaceChildren();
    profile.hidden = false;
    $('cb-name').textContent = user.display_name;
    $('cb-role').textContent = roleLabel(user.role);
    $('cb-meta').textContent = [user.username && `@${user.username}`, user.email].filter(Boolean).join(' · ');
    create.hidden = !canCreateForms(user.role);

    const manage = authorize(auth, 'forms.manage');
    if (!manage.allowed) {
      body.replaceChildren(manage.reason === 'forbidden_role'
        ? stateBlock({ title: 'Как пройти форму', text: 'Откройте короткую ссылку от учителя, например GEO7K2. Создавать формы и смотреть статистику могут учителя.' })
        : deniedBlock(manage, retry));
      return;
    }

    body.replaceChildren(loadingBlock('Считаем статистику…'));
    try {
      const forms = await rpc<CabinetForm[]>('forms_live_my');
      if (current === run) body.replaceChildren(...statsView(cabinetStats(forms)));
    } catch (error) {
      if (current !== run) return;
      body.replaceChildren(stateBlock({
        title: 'Статистика не загрузилась',
        text: error instanceof Error ? error.message : String(error),
        tone: 'error',
        actions: [actionButton('Попробовать ещё раз', retry)],
      }));
    }
  }

  observeAuth((auth) => { void render(auth); });
}
