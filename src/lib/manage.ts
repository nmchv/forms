// Страницы автора: список своих форм и результаты
import { $, el, plural } from './dom';
import { initiateSSO } from './sso';
import { resolveAuth } from './auth';
import { authorize } from './permissions';
import { formPath } from './slug';
import { deniedBlock, loadingBlock } from './ui-state';
import { closingControl, copyButton, formLink, formatDate, resultsLink, rpc, LiveError, type Answer, type Kind, type LiveQuestion } from './live';

interface MyForm {
  id: string; slug: string; title: string; kind: Kind; created_at: string; allow_anonymous?: boolean;
  closes_at: string | null; time_limit_minutes: number | null; is_closed: boolean; responses: number;
}
interface Response {
  id: string; name: string; email: string | null; started_at: string; submitted_at: string; timed_out: boolean;
  score: number | null; max_score: number | null;
  answers: Record<string, Answer>; marks: Record<string, boolean | null>;
}
interface Results {
  title: string; slug: string; kind: Kind; closes_at: string | null; time_limit_minutes: number | null; in_progress: number;
  questions: (LiveQuestion & { correct: string[] | null })[];
  responses: Response[];
}

const kindName = (k: Kind, feedback = false) => (k === 'test' ? 'Тест' : feedback ? 'Обратная связь' : 'Анкета');
const answersCount = (n: number) => plural(n, 'ответ', 'ответа', 'ответов');

function showError(root: HTMLElement, err: any, reload: () => void) {
  const box = el('section', { class: 'fb-sheet lv-message' }, el('p', { class: 'fb-pv-text' }, err?.message || String(err)));
  if (err instanceof LiveError && err.code === 'auth_required') {
    const button = el('button', { type: 'button', class: 'btn' }, 'Войти');
    button.addEventListener('click', initiateSSO);
    box.append(el('div', { class: 'lv-actions' }, button));
  } else {
    const button = el('button', { type: 'button', class: 'btn' }, 'Попробовать ещё раз');
    button.addEventListener('click', reload);
    box.append(el('div', { class: 'lv-actions' }, button));
  }
  root.replaceChildren(box);
}

/** Проверяет право управлять формами; при отказе показывает понятное состояние и возвращает false. */
async function ensureManager(root: HTMLElement, retry: () => void): Promise<boolean> {
  root.replaceChildren(loadingBlock());
  const access = authorize(await resolveAuth(), 'forms.manage');
  if (access.allowed) return true;
  root.replaceChildren(deniedBlock(access, retry));
  return false;
}

function deleteButton(run: () => void) {
  const button = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, 'Удалить');
  button.addEventListener('click', run);
  return button;
}

export function initMyForms() {
  const root = $('lv-root');

  async function remove(form: MyForm) {
    if (!confirm(`Удалить «${form.title}» вместе со всеми ответами? Это действие нельзя отменить.`)) return;
    try {
      await rpc('forms_live_delete', { p_form: form.id });
      await load();
    } catch (err) {
      showError(root, err, load);
    }
  }

  async function load() {
    if (!(await ensureManager(root, load))) return;
    try {
      const forms = await rpc<MyForm[]>('forms_live_my');
      if (!forms.length) {
        root.replaceChildren(el('section', { class: 'fb-sheet lv-message' },
          el('p', { class: 'fb-pv-text' }, 'Здесь появятся опубликованные анкеты и тесты. Создайте первую кнопками выше.')));
        return;
      }
      root.replaceChildren(...forms.map((f) => {
        const facts = [kindName(f.kind, f.allow_anonymous), `создана ${formatDate(f.created_at)}`];
        if (f.time_limit_minutes) facts.push(`таймер ${f.time_limit_minutes} мин`);
        return el('article', { class: 'fb-sheet lv-card', 'data-kind': f.kind },
          el('h2', {}, f.title),
          el('p', { class: 'fb-pv-points' }, facts.join(', ')),
          el('div', { class: 'lv-actions' },
            el('a', { href: resultsLink(f.id), class: 'btn btn-sm' }, `Результаты: ${answersCount(f.responses)}`),
            copyButton(formLink(f.slug)),
            el('a', { href: formPath(f.slug), class: 'btn btn-ghost btn-sm' }, 'Открыть'),
            deleteButton(() => remove(f))),
          closingControl(f.id, f.closes_at, f.is_closed, load));
      }));
    } catch (err) {
      showError(root, err, load);
    }
  }

  load();
}

export function initResults() {
  const root = $('lv-root');
  const formId = new URLSearchParams(location.search).get('id') ?? '';
  let view: 'people' | 'questions' = 'people';

  function answerText(q: LiveQuestion, answer: Answer | undefined) {
    if (answer === undefined) return 'Нет ответа';
    if (typeof answer === 'string') return answer;
    return q.options.filter((o) => answer.includes(o.id)).map((o) => o.text).join(', ');
  }

  function people(data: Results) {
    return data.responses.map((r) => {
      const meta = [formatDate(r.submitted_at)];
      if (r.timed_out) meta.push('сдано по таймеру');
      const summary = el('summary', {}, el('span', { class: 'lv-name' }, r.name), el('small', {}, meta.join(', ')));
      if (r.email && r.email !== r.name) summary.append(el('span', { class: 'lv-email' }, `(${r.email})`));
      if (r.max_score !== null) summary.append(el('b', {}, `${r.score} из ${r.max_score}`));
      return el('details', { class: 'fb-sheet lv-person' }, summary, ...data.questions.map((q, i) => {
        const mark = r.marks[q.id];
        const tone = mark === true ? ' is-right' : mark === false ? ' is-wrong' : '';
        return el('p', { class: `lv-answer${tone}` },
          el('small', {}, `${i + 1}. ${q.title}${mark === true ? ' (верно)' : mark === false ? ' (неверно)' : ''}`),
          answerText(q, r.answers[q.id]));
      }));
    });
  }

  function byQuestion(data: Results) {
    return data.questions.map((q, i) => {
      const box = el('article', { class: 'fb-sheet lv-review' }, el('h2', {}, `${i + 1}. ${q.title}`));
      const given = data.responses.filter((r) => r.answers[q.id] !== undefined);
      const facts = [`Ответили: ${given.length} из ${data.responses.length}`];
      if (q.correct) facts.push(`верно: ${data.responses.filter((r) => r.marks[q.id]).length}`);
      box.append(el('p', { class: 'fb-pv-points' }, facts.join(', ')));
      if (q.options.length) {
        for (const o of q.options) {
          const count = given.filter((r) => (r.answers[q.id] as string[]).includes(o.id)).length;
          const share = data.responses.length ? Math.round((count / data.responses.length) * 100) : 0;
          const fill = el('span', { class: 'lv-stat-fill' });
          fill.style.width = `${share}%`;
          box.append(el('div', { class: `lv-stat${q.correct?.includes(o.id) ? ' is-right' : ''}` },
            el('div', { class: 'lv-stat-head' }, el('span', {}, o.text, q.correct?.includes(o.id) ? ' (правильный)' : ''), el('span', {}, `${count} (${share}%)`)),
            el('div', { class: 'lv-stat-track', 'aria-hidden': 'true' }, fill)));
        }
      } else {
        if (q.correct?.length) box.append(el('p', { class: 'lv-answer is-right' }, el('small', {}, 'Правильный ответ'), q.correct.join(' / ')));
        box.append(...given.map((r) => el('p', { class: 'lv-answer' },
          el('small', {}, r.email ? `${r.name} (${r.email})` : r.name), r.answers[q.id] as string)));
      }
      return box;
    });
  }

  function render(data: Results) {
    document.title = `Результаты: ${data.title} | Формы`;
    root.closest<HTMLElement>('.fb')!.dataset.kind = data.kind;
    const isClosed = !!data.closes_at && new Date(data.closes_at).getTime() <= Date.now();
    const facts = [kindName(data.kind), answersCount(data.responses.length)];
    if (data.in_progress) facts.push(`не отправили: ${data.in_progress}`);
    if (data.time_limit_minutes) facts.push(`таймер ${data.time_limit_minutes} мин`);
    const refresh = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, 'Обновить');
    refresh.addEventListener('click', load);

    const head = el('header', { class: 'fb-sheet fb-pv-head' },
      el('h2', {}, data.title),
      el('p', { class: 'fb-pv-text' }, facts.join(', ')),
      el('div', { class: 'lv-actions' }, copyButton(formLink(data.slug)), refresh),
      closingControl(formId, data.closes_at, isClosed, load));

    const list = el('div', { class: 'lv-list' });
    const tabs = ([['people', 'По участникам'], ['questions', 'По вопросам']] as const).map(([key, label]) => {
      const button = el('button', { type: 'button' }, label);
      button.addEventListener('click', () => { view = key; paint(); });
      return { key, button };
    });
    function paint() {
      tabs.forEach((t) => t.button.setAttribute('aria-pressed', String(t.key === view)));
      list.replaceChildren(...(view === 'people' ? people(data) : byQuestion(data)));
    }

    if (!data.responses.length) {
      root.replaceChildren(head, el('section', { class: 'fb-sheet lv-message' },
        el('p', { class: 'fb-pv-text' }, 'Ответов пока нет. Отправьте ссылку участникам.')));
      return;
    }
    paint();
    root.replaceChildren(head, el('div', { class: 'fb-switch lv-tabs', role: 'group', 'aria-label': 'Вид результатов' }, ...tabs.map((t) => t.button)), list);
  }

  async function load() {
    if (!(await ensureManager(root, load))) return;
    try {
      render(await rpc<Results>('forms_live_results', { p_form: formId }));
    } catch (err) {
      showError(root, err, load);
    }
  }

  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(formId)) {
    showError(root, new Error('Неверная ссылка на результаты.'), () => location.assign('/my'));
    return;
  }
  load();
}
