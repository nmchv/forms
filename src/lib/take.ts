// Прохождение анкеты или теста. Сроки и правильность проверяет база, здесь только интерфейс.
// Анонимный пользователь указывает почту перед заполнением, затем отвечает без входа.
import { supabase } from './supabase';
import { initiateSSO } from './sso';
import { $, el, plural } from './dom';
import { isValidSlug, normalizeSlug } from './slug';
import { formatDate, rpc, LiveError, type Answer, type Kind, type LiveQuestion } from './live';

interface ReviewQuestion extends LiveQuestion {
  answer: Answer | null;
  correct: string[] | null;
  is_correct: boolean | null;
}
interface State {
  status: 'ready' | 'active' | 'submitted' | 'closed';
  title: string;
  description: string | null;
  kind: Kind;
  closes_at: string | null;
  time_limit_minutes: number | null;
  server_now: string;
  question_count: number;
  deadline?: string | null;
  answers?: Record<string, Answer>;
  questions?: LiveQuestion[];
  submitted_at?: string;
  timed_out?: boolean;
  score?: number | null;
  max_score?: number | null;
  review?: ReviewQuestion[] | null;
}

const points = (n: number) => plural(n, 'балл', 'балла', 'баллов');

export async function initTake(slug?: string) {
  const root = $('lv-root');
  const searchId = new URLSearchParams(location.search).get('id') ?? '';
  const dataSlug = root.dataset.slug ?? '';
  const targetSlug = slug ?? dataSlug;

  let formId = '';
  let stopActive = () => {};
  let email = '';
  let anonymous = false;
  let feedback = false;

  function randomUuid(): string {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  /** Случайный идентификатор анонимного посетителя: у каждого браузера своя попытка. */
  const memoryTokens: Record<string, string> = {};
  function anonToken(id: string): string {
    const key = `forms-anon:${id}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved) return saved;
    } catch { /* хранилище недоступно */ }
    const token = memoryTokens[id] ?? randomUuid();
    memoryTokens[id] = token;
    try { localStorage.setItem(key, token); } catch { /* хранилище недоступно */ }
    return token;
  }

  function show(...nodes: Node[]) {
    stopActive();
    stopActive = () => {};
    root.replaceChildren(...nodes);
    window.scrollTo({ top: 0 });
  }

  function message(title: string, text: string, action?: Node) {
    const box = el('section', { class: 'fb-sheet fb-pv-head lv-message', tabindex: -1 }, el('h1', {}, title), el('p', { class: 'fb-pv-text' }, text));
    if (action) box.append(el('div', { class: 'lv-actions' }, action));
    show(box);
    box.focus({ preventScroll: true });
  }

  const retry = (label = 'Попробовать ещё раз') => {
    const button = el('button', { type: 'button', class: 'btn' }, label);
    button.addEventListener('click', () => run());
    return button;
  };

  /** Пустая строка — такой формы нет; сетевые и прочие сбои пробрасываются, чтобы не выдавать их за «не найдено». */
  async function resolveFormId(slug: string): Promise<string> {
    try {
      const info = await rpc<{ id: string }>('forms_live_form_by_slug', { p_slug: slug });
      return info?.id ?? '';
    } catch (err) {
      if (err instanceof LiveError && err.code === 'not_found') return '';
      throw err;
    }
  }

  async function run() {
    if (targetSlug) {
      if (!isValidSlug(targetSlug)) {
        message('Неверная ссылка', 'Ссылка на форму выглядит так: GEO7K2. Проверьте, что она скопирована полностью.');
        return;
      }
      try {
        formId = await resolveFormId(normalizeSlug(targetSlug));
      } catch (err) {
        fail(err);
        return;
      }
      if (!formId) {
        message('Форма не найдена', 'Проверьте ссылку: возможно, форма удалена или адрес введён с ошибкой.');
        return;
      }
    } else if (searchId) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(searchId)) {
        message('Неверная ссылка', 'Проверьте, что ссылка скопирована полностью.', retry());
        return;
      }
      formId = searchId;
    } else {
      message('Неверная ссылка', 'Проверьте, что ссылка скопирована полностью.', retry());
      return;
    }
    await start(formId);
  }

  function fail(err: any) {
    if (err instanceof LiveError && err.code === 'auth_required') {
      if (anonymous) return message('Доступ недоступен', 'Попробуйте открыть форму позже.');
      return askLogin();
    }
    if (err instanceof LiveError && (err.code === 'service_access_required' || err.code === 'permission_denied')) {
      return message('Нет доступа', err.message, el('a', { href: '/', class: 'btn' }, 'На главную'));
    }
    message('Не получилось открыть', err?.message || String(err), retry());
  }

  function askLogin() {
    const button = el('button', { type: 'button', class: 'btn' }, 'Войти через nmchv');
    button.addEventListener('click', () => initiateSSO());
    message('Войдите, чтобы ответить', 'Ответы принимаются только от пользователей nmchv. После входа вы вернётесь на эту страницу.', button);
  }

  /** Экрана ввода почты для незарегистрированного пользователя. */
  function renderEmail() {
    const input = el('input', {
      type: 'email', class: 'field-input', maxlength: 320,
      placeholder: 'your@email.com', 'aria-label': 'Ваш адрес электронной почты',
    });
    const hint = el('p', { class: 'fb-pv-text' },
      'Укажите свою почту — автор формы увидит, от кого пришли ответы. Регистрация не требуется.');
    const button = el('button', { type: 'button', class: 'btn' }, 'Продолжить');
    const alert = el('div', { class: 'fb-alert', role: 'alert', tabindex: -1, hidden: true });

    function go() {
      const value = input.value.trim();
      if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        alert.textContent = 'Укажите корректный адрес электронной почты.';
        alert.hidden = false;
        alert.focus({ preventScroll: true });
        return;
      }
      email = value;
      alert.hidden = true;
      button.disabled = true;
      button.textContent = 'Загружаем…';
      void load(formId, true);
    }

    button.addEventListener('click', go);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });

    show(
      el('header', { class: 'fb-sheet fb-pv-head' },
        el('p', { class: 'fb-pv-kind' }, 'Обратная связь'),
        el('h1', {}, 'Представьтесь')),
      el('section', { class: 'fb-sheet' }, hint,
        el('label', { class: 'fb-label' }, el('span', { class: 'visually-hidden' }, 'Ваш адрес электронной почты'), input),
        el('div', { class: 'lv-actions' }, alert, button)));
  }

  function header(state: State, level: 'h1' | 'h2' = 'h1') {
    const box = el('header', { class: 'fb-sheet fb-pv-head' },
      el('p', { class: 'fb-pv-kind' }, state.kind === 'test' ? 'Тест' : feedback ? 'Обратная связь' : 'Анкета'),
      el(level, {}, state.title));
    if (state.description) box.append(el('p', { class: 'fb-pv-text' }, state.description));
    return box;
  }

  async function load(formId: string, start = false) {
    try {
      const state = anonymous
        ? await rpc<State>('forms_live_state_anonymous', { p_form: formId, p_token: anonToken(formId), p_start: start })
        : await rpc<State>('forms_live_state', { p_form: formId, p_start: start });
      document.title = `${state.title} | Формы`;
      root.closest<HTMLElement>('.fb')!.dataset.kind = state.kind;
      if (state.status === 'ready' && state.kind === 'form' && !start) return load(formId, true);
      render(state);
    } catch (err) {
      fail(err);
    }
  }

  function render(state: State) {
    if (state.status === 'closed') {
      message('Приём ответов закрыт', `«${state.title}» больше не принимает ответы${state.closes_at ? `: срок закончился ${formatDate(state.closes_at)}` : ''}.`);
    } else if (state.status === 'ready' && state.kind === 'test') {
      renderIntro(state);
    } else if (state.status === 'ready') {
      const button = el('button', { type: 'button', class: 'btn' }, 'Заполнить форму');
      button.addEventListener('click', () => { button.disabled = true; void load(formId, true); });
      show(header(state), el('section', { class: 'fb-sheet' }, el('div', { class: 'lv-actions' }, button)));
    } else if (state.status === 'active') {
      renderActive(state);
    } else if (state.kind === 'test') {
      renderReview(state);
    } else {
      message('Ответ отправлен', `Спасибо! Ваши ответы на «${state.title}» переданы автору.`);
    }
  }

  function renderIntro(state: State) {
    const facts = el('ul', { class: 'lv-facts' }, el('li', {}, plural(state.question_count, 'вопрос', 'вопроса', 'вопросов')));
    facts.append(el('li', {}, state.time_limit_minutes
      ? `Время на прохождение: ${plural(state.time_limit_minutes, 'минута', 'минуты', 'минут')}. Таймер не останавливается, даже если закрыть страницу.`
      : 'Без таймера.'));
    if (state.closes_at) facts.append(el('li', {}, `Тест закроется ${formatDate(state.closes_at)}, даже если время на прохождение ещё не вышло.`));
    facts.append(el('li', {}, 'Попытка одна. После сдачи вы увидите результат и правильные ответы.'));
    const button = el('button', { type: 'button', class: 'btn' }, 'Начать тест');
    button.addEventListener('click', () => {
      button.disabled = true;
      void load(formId, true);
    });
    show(header(state), el('section', { class: 'fb-sheet' }, facts, el('div', { class: 'lv-actions' }, button)));
  }

  function renderActive(state: State) {
    const questions = state.questions ?? [];
    const answers: Record<string, Answer> = { ...(state.answers ?? {}) };
    const isTest = state.kind === 'test';
    const offset = new Date(state.server_now).getTime() - Date.now();
    const deadline = state.deadline ? new Date(state.deadline).getTime() : null;
    const left = () => (deadline === null ? Infinity : deadline - (Date.now() + offset));

    let finished = false;
    let submitting = false;
    let dirty = false;
    let saveTimer = 0;
    let tick = 0;
    let saving: Promise<unknown> = Promise.resolve();

    const clock = el('strong', { class: 'lv-clock' });
    const progress = el('span', {});
    const saved = el('span', { class: 'lv-saved', 'aria-live': 'polite' });
    const announce = el('span', { class: 'visually-hidden', role: 'status' });
    const bar = el('div', { class: 'lv-bar' }, clock, progress, saved, announce);
    const alert = el('div', { class: 'fb-alert', role: 'alert', tabindex: -1, hidden: true });
    const fields = el('fieldset', { class: 'fb-fields lv-fields' });
    const submit = el('button', { type: 'submit', class: 'btn' }, isTest ? 'Сдать тест' : 'Отправить ответы');
    const form = el('form', { novalidate: true, autocomplete: 'off' }, fields, el('div', { class: 'lv-actions' }, submit));

    const countAnswered = () => {
      progress.textContent = `Отвечено: ${Object.keys(answers).length} из ${questions.length}`;
    };

    function queueSave() {
      dirty = true;
      saved.textContent = '';
      clearTimeout(saveTimer);
      saveTimer = window.setTimeout(flush, 1200);
    }
    function flush() {
      clearTimeout(saveTimer);
      if (!dirty || finished || submitting || left() <= 0) return;
      dirty = false;
      const snapshot = { ...answers };
      saving = saving.then(async () => {
        if (finished || submitting) return;
        try {
          const ok = anonymous
            ? await rpc<boolean>('forms_live_save_anonymous', { p_form: formId, p_token: anonToken(formId), p_answers: snapshot })
            : await rpc<boolean>('forms_live_save', { p_form: formId, p_answers: snapshot });
          if (ok) saved.textContent = 'Ответы сохранены';
          else if (isTest) void send(true);
          else void load(formId);
        } catch {
          dirty = true;
          saved.textContent = 'Нет связи, ответы пока не сохранены';
          saveTimer = window.setTimeout(flush, 5000);
        }
      });
    }

    function set(id: string, value: Answer) {
      if (value.length && (typeof value !== 'string' || value.trim())) answers[id] = value;
      else delete answers[id];
      fields.querySelector(`[data-id="${id}"]`)?.classList.remove('is-invalid');
      countAnswered();
      queueSave();
    }

    questions.forEach((q, i) => {
      const legend = el('legend', {}, `${i + 1}. ${q.title}`);
      if (q.required) legend.append(el('span', { class: 'fb-pv-required' }, ' *', el('span', { class: 'visually-hidden' }, 'обязательный')));
      const box = el('fieldset', { class: 'fb-sheet fb-pv-question lv-question', 'data-id': q.id }, legend);
      if (q.description) box.append(el('p', { class: 'fb-pv-text' }, q.description));
      if (isTest && q.type !== 'long_text') box.append(el('p', { class: 'fb-pv-points' }, points(q.points)));
      const current = answers[q.id];
      if (q.type === 'single_choice' || q.type === 'multiple_choice') {
        const type = q.type === 'single_choice' ? 'radio' : 'checkbox';
        for (const option of q.options) {
          const input = el('input', { type, name: q.id, value: option.id });
          input.checked = Array.isArray(current) && current.includes(option.id);
          input.addEventListener('change', () => {
            set(q.id, Array.from(box.querySelectorAll<HTMLInputElement>('input:checked')).map((n) => n.value));
          });
          box.append(el('label', { class: 'fb-pv-option' }, input, el('span', {}, option.text)));
        }
        if (type === 'radio' && !q.required) {
          const clear = el('button', { type: 'button', class: 'fb-link' }, 'Снять выбор');
          clear.addEventListener('click', () => {
            box.querySelectorAll<HTMLInputElement>('input').forEach((n) => { n.checked = false; });
            set(q.id, []);
          });
          box.append(clear);
        }
      } else {
        const input = q.type === 'long_text'
          ? el('textarea', { class: 'field-input', rows: 5, maxlength: 5000, 'aria-label': `Ответ на вопрос ${i + 1}`, placeholder: 'Ваш ответ' })
          : el('input', { type: 'text', class: 'field-input', maxlength: 5000, 'aria-label': `Ответ на вопрос ${i + 1}`, placeholder: 'Ваш ответ' });
        input.value = typeof current === 'string' ? current : '';
        input.addEventListener('input', () => set(q.id, input.value));
        box.append(input);
      }
      fields.append(box);
    });

    function showAlert(text: string) {
      alert.textContent = text;
      alert.hidden = false;
      alert.focus({ preventScroll: true });
      alert.scrollIntoView({ block: 'center' });
    }

    async function send(auto: boolean) {
      if (submitting || finished) return;
      submitting = true;
      clearTimeout(saveTimer);
      alert.hidden = true;
      fields.disabled = true;
      submit.disabled = true;
      submit.textContent = auto ? 'Время вышло, отправляем…' : 'Отправляем…';
      try {
        await saving;
        const next = anonymous
          ? await rpc<State>('forms_live_submit_anonymous', { p_form: formId, p_token: anonToken(formId), p_email: email, p_answers: answers })
          : await rpc<State>('forms_live_submit', { p_form: formId, p_answers: answers });
        finished = true;
        render(next);
      } catch (err: any) {
        submitting = false;
        if (err instanceof LiveError && err.code === 'closed') {
          finished = true;
          message('Приём ответов закрыт', err.message);
          return;
        }
        if (err instanceof LiveError && err.code === 'auth_required') return askLogin();
        if (auto) {
          showAlert(`${err?.message || String(err)} Пробуем отправить ещё раз. Если связь не вернётся, засчитаются ответы, сохранённые до конца срока.`);
          saveTimer = window.setTimeout(() => void send(true), 3000);
          return;
        }
        fields.disabled = false;
        submit.disabled = false;
        submit.textContent = isTest ? 'Сдать тест' : 'Отправить ответы';
        showAlert(`${err?.message || String(err)}${err instanceof LiveError && err.code === 'required_missing' ? '' : ' Ответы остались на странице.'}`);
      }
    }

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const missing = questions.filter((q) => q.required && !(q.id in answers));
      fields.querySelectorAll('.lv-question').forEach((box) => {
        box.classList.toggle('is-invalid', missing.some((q) => q.id === (box as HTMLElement).dataset.id));
      });
      if (missing.length) {
        showAlert(`Ответьте на обязательные вопросы. Осталось: ${missing.length}. Они выделены рамкой.`);
        return;
      }
      if (isTest) {
        const blank = questions.length - Object.keys(answers).length;
        if (!window.confirm(`Сдать тест?${blank ? ` Без ответа: ${blank}.` : ''} Изменить ответы потом будет нельзя.`)) return;
      }
      void send(false);
    });
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault(); });

    let warned = false;
    function paintClock() {
      const ms = left();
      if (deadline === null) { clock.hidden = true; return; }
      const total = Math.max(0, Math.ceil(ms / 1000));
      if (total > 86400) {
        clock.textContent = `До ${formatDate(state.deadline!)}`;
      } else {
        const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
        const two = (n: number) => String(n).padStart(2, '0');
        clock.textContent = `Осталось ${h ? `${h}:` : ''}${two(m)}:${two(s)}`;
      }
      bar.classList.toggle('is-urgent', total <= 60);
      if (total <= 60 && total > 0 && !warned) {
        warned = true;
        announce.textContent = 'Осталась меньше минуты.';
        flush();
      }
      if (ms <= -1000) {
        clearInterval(tick);
        if (isTest) void send(true);
        else { finished = true; void load(formId); }
      }
    }

    const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onHide);
    show(header(state), bar, alert, form);
    stopActive = () => {
      finished = true;
      clearInterval(tick);
      clearTimeout(saveTimer);
      document.removeEventListener('visibilitychange', onHide);
    };
    countAnswered();
    tick = window.setInterval(paintClock, 500);
    paintClock();
  }

  function renderReview(state: State) {
    const score = el('section', { class: 'fb-sheet lv-score', tabindex: -1 },
      el('p', {}, 'Ваш результат'),
      el('p', { class: 'lv-score-value' }, state.max_score
        ? `${state.score} из ${state.max_score} ${state.max_score % 10 === 1 && state.max_score % 100 !== 11 ? 'балла' : 'баллов'}`
        : 'Без автоматической оценки'));
    if (state.timed_out) score.append(el('p', { class: 'fb-pv-text' }, 'Тест сдан автоматически: время вышло.'));

    const items = (state.review ?? []).map((q, i) => {
      const verdict = q.is_correct === null ? 'Проверит автор' : q.is_correct ? 'Верно' : q.answer === null ? 'Нет ответа' : 'Неверно';
      const tone = q.is_correct === null ? '' : q.is_correct ? ' is-right' : ' is-wrong';
      const box = el('article', { class: `fb-sheet lv-review${tone}` },
        el('p', { class: 'lv-verdict' }, q.is_correct === null ? verdict : `${verdict}: ${q.is_correct ? q.points : 0} из ${q.points}`),
        el('h2', {}, `${i + 1}. ${q.title}`));
      if (q.description) box.append(el('p', { class: 'fb-pv-text' }, q.description));
      if (q.options.length) {
        const picked = Array.isArray(q.answer) ? q.answer : [];
        box.append(el('ul', { class: 'lv-options' }, ...q.options.map((o) => {
          const right = !!q.correct?.includes(o.id);
          const mine = picked.includes(o.id);
          const tags = [mine ? 'ваш ответ' : '', right ? 'правильный' : ''].filter(Boolean).join(', ');
          const row = el('li', { class: right ? 'is-right' : mine ? 'is-wrong' : '' }, el('span', {}, o.text));
          if (tags) row.append(el('small', {}, tags));
          return row;
        })));
      } else {
        box.append(el('p', { class: 'lv-answer' }, el('small', {}, 'Ваш ответ'), typeof q.answer === 'string' ? q.answer : 'Нет ответа'));
        if (q.correct?.length) box.append(el('p', { class: 'lv-answer is-right' }, el('small', {}, 'Правильный ответ'), q.correct.join(' / ')));
      }
      return box;
    });

    show(header(state), score, ...items);
    score.focus({ preventScroll: true });
  }

  async function start(formId: string) {
    const { data: { session } } = await supabase.auth.getSession();
    let info: { kind: Kind; allow_anonymous: boolean; title: string } | null = null;
    try {
      info = await rpc<{ kind: Kind; allow_anonymous: boolean; title: string }>('forms_live_form_public', { p_form: formId });
    } catch { /* ниже покажем ошибку, если без неё не обойтись */ }
    feedback = !!info && info.kind === 'form' && info.allow_anonymous;
    if (session) {
      await load(formId);
      return;
    }
    // Нет сессии: анонимно можно заполнять только формы обратной связи.
    try {
      if (!info) throw new Error('not_found');
      if (!feedback) {
        document.title = `${info.title} | Формы`;
        const btn = el('button', { type: 'button', class: 'btn' }, 'Войти через nmchv');
        btn.addEventListener('click', () => initiateSSO());
        return message('Требуется вход', `Форма «${info.title}» доступна только пользователям экосистемы. Войдите в аккаунт nmchv.`, btn);
      }
      anonymous = true;
      // Этот браузер уже отправил ответ — не просим почту повторно.
      const state = await rpc<State>('forms_live_state_anonymous', { p_form: formId, p_token: anonToken(formId), p_start: false });
      if (state.status === 'submitted' || state.status === 'closed') {
        document.title = `${state.title} | Формы`;
        return render(state);
      }
      renderEmail();
    } catch (err) {
      if (!info) return message('Не удалось открыть', 'Форма не найдена.', retry());
      fail(err);
    }
  }

  await run().catch(fail);
}
