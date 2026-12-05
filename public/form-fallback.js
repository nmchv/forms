(function () {
  const script = document.currentScript;
  const SUPABASE_URL = script.dataset.url;
  const SUPABASE_KEY = script.dataset.key;

  const ERRORS = {
    auth_required: 'Нужно войти в аккаунт.',
    forbidden: 'Создавать формы могут только учителя и суперадмины.',
    not_found: 'Форма не найдена или у вас нет к ней доступа.',
    closed: 'Приём ответов уже закрыт. Ответы не отправлены.',
    not_started: 'Прохождение не начато. Обновите страницу.',
    required_missing: 'Ответьте на все обязательные вопросы.',
    invalid_data: 'Проверьте заполнение формы: сервер не принял данные.',
    closes_in_past: 'Дата закрытия должна быть в будущем.',
  };

  class LiveError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  let supabase = null;

  async function getSupabase() {
    if (!supabase) {
      const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
      supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
    }
    return supabase;
  }

  async function rpc(name, args = {}) {
    const client = await getSupabase();
    const { data, error } = await client.rpc(name, args);
    if (error) {
      if (error.code === 'PGRST202') {
        throw new LiveError('no_migration', 'База ещё не настроена: выполните supabase/migrations/002_forms_live.sql в Supabase.');
      }
      const known = ERRORS[error.message];
      throw new LiveError(known ? error.message : 'unknown', known ?? `Ошибка сервера: ${error.message}`);
    }
    return data;
  }

  function formatDate(iso) {
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  }

  function plural(n, one, few, many) {
    n = Math.abs(n) % 100;
    const n1 = n % 10;
    if (n1 === 1 && n !== 11) return one;
    if (n1 >= 2 && n1 <= 4 && (n < 10 || n >= 20)) return few;
    return many;
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'hidden' && v) node.hidden = true;
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'dataset') { for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = dv; }
      else node.setAttribute(k, v);
    }
    for (const child of children) {
      if (child === null || child === undefined) continue;
      if (typeof child === 'string' || typeof child === 'number') node.append(document.createTextNode(String(child)));
      else node.append(child);
    }
    return node;
  }

  function $(id) { return document.getElementById(id); }

  function show(root, ...nodes) {
    root.replaceChildren(...nodes);
    window.scrollTo({ top: 0 });
  }

  function message(root, title, text, action) {
    const box = el('section', { class: 'fb-sheet fb-pv-head lv-message', tabindex: -1 },
      el('h1', {}, title), el('p', { class: 'fb-pv-text' }, text));
    if (action) box.append(el('div', { class: 'lv-actions' }, action));
    show(root, box);
    box.focus({ preventScroll: true });
  }

  async function initiateSSO() {
    const loginUrl = new URL('https://www.login.nmchv.ru');
    loginUrl.searchParams.set('redirect', location.origin + location.pathname + location.search);
    location.href = loginUrl.toString();
  }

  async function resolveFormId(slug) {
    try {
      const info = await rpc('forms_live_form_by_slug', { p_slug: slug });
      return info?.id ?? '';
    } catch { return ''; }
  }

  async function run() {
    const match = location.pathname.match(/^\/form\/([^/]+)$/) || location.pathname.match(/^\/f\/([^/]+)$/);
    if (!match) return;
    const slug = match[1];

    document.title = 'Анкета | Формы';
    const main = $('main');
    if (!main) return;
    const root = $('lv-root') || el('div', { id: 'lv-root', 'data-slug': slug });
    main.innerHTML = '<div class="fb lv"><div class="lv-list" id="lv-root" data-slug="' + slug + '"><div class="loading-row"><span class="spinner" aria-hidden="true"></span><p>Загружаем…</p></div></div></div>';
    const lvRoot = $('lv-root');

    let formId = '';
    let email = '';
    let anonymous = false;
    let stopActive = () => {};

    const retry = (label = 'Попробовать ещё раз') => {
      const button = el('button', { type: 'button', class: 'btn' }, label);
      button.addEventListener('click', () => run());
      return button;
    };

    async function askLogin() {
      const button = el('button', { type: 'button', class: 'btn' }, 'Войти через nmchv');
      button.addEventListener('click', () => initiateSSO());
      message(lvRoot, 'Войдите, чтобы ответить', 'Ответы принимаются только от пользователей nmchv. После входа вы вернётесь на эту страницу.', button);
    }

    async function start(formId) {
      const client = await getSupabase();
      const { data: { session } } = await client.auth.getSession();
      if (session) {
        await load(formId);
        return;
      }
      try {
        const info = await rpc('forms_live_form_public', { p_form: formId });
        if (!info.allow_anonymous) {
          document.title = `${info.title} | Формы`;
          const btn = el('button', { type: 'button', class: 'btn' }, 'Войти через nmchv');
          btn.addEventListener('click', () => initiateSSO());
          return message(lvRoot, 'Требуется вход', `Форма «${info.title}» доступна только пользователям экосистемы. Войдите в аккаунт nmchv.`, btn);
        }
        anonymous = true;
        renderEmail(lvRoot, formId);
      } catch {
        message(lvRoot, 'Не удалось открыть', 'Форма не найдена.', retry());
      }
    }

    function renderEmail(lvRoot, formId) {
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
        load(formId, true);
      }

      button.addEventListener('click', go);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });

      show(
        lvRoot,
        el('header', { class: 'fb-sheet fb-pv-head' },
          el('p', { class: 'fb-pv-kind' }, 'Анкета обратной связи'),
          el('h1', {}, 'Представьтесь')),
        el('section', { class: 'fb-sheet' }, hint,
          el('label', { class: 'fb-label' }, el('span', { class: 'visually-hidden' }, 'Ваш адрес электронной почты'), input),
          el('div', { class: 'lv-actions' }, alert, button)));
    }

    async function load(formId, start = false) {
      try {
        const state = anonymous
          ? await rpc('forms_live_state_anonymous', { p_form: formId, p_start: start })
          : await rpc('forms_live_state', { p_form: formId, p_start: start });
        document.title = `${state.title} | Формы`;
        const fb = lvRoot.closest('.fb');
        if (fb) fb.dataset.kind = state.kind;
        if (state.status === 'ready' && state.kind === 'form' && !start) return load(formId, true);
        render(lvRoot, state, formId);
      } catch (err) {
        fail(lvRoot, err);
      }
    }

    function fail(lvRoot, err) {
      if (err instanceof LiveError && err.code === 'auth_required') {
        if (anonymous) return message(lvRoot, 'Доступ недоступен', 'Попробуйте открыть форму позже.');
        return askLogin();
      }
      message(lvRoot, 'Не получилось открыть', err?.message || String(err), retry());
    }

    function render(lvRoot, state, formId) {
      if (state.status === 'closed') {
        message(lvRoot, 'Приём ответов закрыт', `«${state.title}» больше не принимает ответы${state.closes_at ? `: срок закончился ${formatDate(state.closes_at)}` : ''}.`);
      } else if (state.status === 'ready') {
        renderIntro(lvRoot, state, formId);
      } else if (state.status === 'active') {
        renderActive(lvRoot, state, formId);
      } else if (state.kind === 'test') {
        renderReview(lvRoot, state);
      } else {
        message(lvRoot, 'Ответ отправлен', `Спасибо! Ваши ответы на «${state.title}» переданы автору.`);
      }
    }

    function renderIntro(lvRoot, state, formId) {
      const facts = el('ul', { class: 'lv-facts' }, el('li', {}, plural(state.question_count, 'вопрос', 'вопроса', 'вопросов')));
      facts.append(el('li', {}, state.time_limit_minutes
        ? `Время на прохождение: ${plural(state.time_limit_minutes, 'минута', 'минуты', 'минут')}. Таймер не останавливается, даже если закрыть страницу.`
        : 'Без таймера.'));
      if (state.closes_at) facts.append(el('li', {}, `Тест закроется ${formatDate(state.closes_at)}, даже если время на прохождение ещё не вышло.`));
      facts.append(el('li', {}, 'Попытка одна. После сдачи вы увидите результат и правильные ответы.'));
      const button = el('button', { type: 'button', class: 'btn' }, 'Начать тест');
      button.addEventListener('click', () => {
        button.disabled = true;
        load(formId, true);
      });
      show(lvRoot,
        el('header', { class: 'fb-sheet fb-pv-head' },
          el('p', { class: 'fb-pv-kind' }, state.kind === 'test' ? 'Тест' : 'Анкета'),
          el('h1', {}, state.title)),
        el('section', { class: 'fb-sheet' }, facts, el('div', { class: 'lv-actions' }, button)));
    }

    function renderActive(lvRoot, state, formId) {
      const questions = state.questions ?? [];
      const answers = { ...(state.answers ?? {}) };
      const isTest = state.kind === 'test';
      const offset = new Date(state.server_now).getTime() - Date.now();
      const deadline = state.deadline ? new Date(state.deadline).getTime() : null;
      const left = () => (deadline === null ? Infinity : deadline - (Date.now() + offset));

      let finished = false;
      let submitting = false;
      let dirty = false;
      let saveTimer = 0;
      let saving = Promise.resolve();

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
        saveTimer = setTimeout(flush, 1200);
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
              ? await rpc('forms_live_save_anonymous', { p_form: formId, p_answers: snapshot })
              : await rpc('forms_live_save', { p_form: formId, p_answers: snapshot });
            if (ok) saved.textContent = 'Ответы сохранены';
            else if (isTest) void send(true);
            else void load(formId);
          } catch {
            dirty = true;
            saved.textContent = 'Нет связи, ответы пока не сохранены';
            saveTimer = setTimeout(flush, 5000);
          }
        });
      }

      function set(id, value) {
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
        if (isTest && q.type !== 'long_text') box.append(el('p', { class: 'fb-pv-points' }, plural(q.points, 'балл', 'балла', 'баллов')));
        const current = answers[q.id];
        if (q.type === 'single_choice' || q.type === 'multiple_choice') {
          const type = q.type === 'single_choice' ? 'radio' : 'checkbox';
          for (const option of q.options) {
            const input = el('input', { type, name: q.id, value: option.id });
            input.checked = Array.isArray(current) && current.includes(option.id);
            input.addEventListener('change', () => {
              set(q.id, Array.from(box.querySelectorAll('input:checked')).map((n) => n.value));
            });
            box.append(el('label', { class: 'fb-pv-option' }, input, el('span', {}, option.text)));
          }
          if (type === 'radio' && !q.required) {
            const clear = el('button', { type: 'button', class: 'fb-link' }, 'Снять выбор');
            clear.addEventListener('click', () => {
              box.querySelectorAll('input').forEach((n) => { n.checked = false; });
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

      function showAlert(text) {
        alert.textContent = text;
        alert.hidden = false;
        alert.focus({ preventScroll: true });
        alert.scrollIntoView({ block: 'center' });
      }

      async function send(auto) {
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
            ? await rpc('forms_live_submit_anonymous', { p_form: formId, p_email: email, p_answers: answers })
            : await rpc('forms_live_submit', { p_form: formId, p_answers: answers });
          finished = true;
          render(lvRoot, next, formId);
        } catch (err) {
          submitting = false;
          if (err instanceof LiveError && err.code === 'closed') {
            finished = true;
            message(lvRoot, 'Приём ответов закрыт', err.message);
            return;
          }
          if (err instanceof LiveError && err.code === 'auth_required') return askLogin();
          if (auto) {
            showAlert(`${err?.message || String(err)} Пробуем отправить ещё раз.`);
            saveTimer = setTimeout(() => void send(true), 3000);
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
          box.classList.toggle('is-invalid', missing.some((q) => q.id === box.dataset.id));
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

      const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
      document.addEventListener('visibilitychange', onHide);
      show(lvRoot,
        el('header', { class: 'fb-sheet fb-pv-head' },
          el('p', { class: 'fb-pv-kind' }, state.kind === 'test' ? 'Тест' : 'Анкета'),
          el('h1', {}, state.title)),
        bar, alert, form);
      stopActive = () => {
        finished = true;
        clearInterval(tick);
        clearTimeout(saveTimer);
        document.removeEventListener('visibilitychange', onHide);
      };
      countAnswered();
      const tick = setInterval(() => {
        const ms = left();
        if (deadline === null) { clock.hidden = true; return; }
        const total = Math.max(0, Math.ceil(ms / 1000));
        if (total > 86400) {
          clock.textContent = `До ${formatDate(state.deadline)}`;
        } else {
          const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
          const two = (n) => String(n).padStart(2, '0');
          clock.textContent = `Осталось ${h ? `${h}:` : ''}${two(m)}:${two(s)}`;
        }
        bar.classList.toggle('is-urgent', total <= 60);
        if (ms <= -1000) {
          clearInterval(tick);
          if (isTest) void send(true);
          else { finished = true; void load(formId); }
        }
      }, 500);
    }

    function renderReview(lvRoot, state) {
      const score = el('section', { class: 'fb-sheet fb-pv-head lv-score', tabindex: -1 },
        el('p', {}, 'Ваш результат'),
        el('p', { class: 'lv-score-value' }, state.max_score
          ? `${state.score} из ${state.max_score} ${state.max_score % 10 === 1 && state.max_score % 100 !== 11 ? 'балла' : 'баллов'}`
          : 'Без автоматической оценки'));
      if (state.timed_out) score.append(el('p', { class: 'fb-pv-text' }, 'Тест сдан автоматически: время вышло.'));
      show(lvRoot, score, ...(state.review ?? []).map((q, i) => {
        const verdict = q.is_correct === null ? 'Проверит автор' : q.is_correct ? 'Верно' : q.answer === null ? 'Нет ответа' : 'Неверно';
        const tone = q.is_correct === null ? '' : q.is_correct ? ' is-right' : ' is-wrong';
        const box = el('article', { class: `fb-sheet lv-review${tone}` },
          el('p', { class: 'lv-verdict' }, verdict),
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
      }));
    }

    const targetSlug = slug;
    if (targetSlug) {
      formId = await resolveFormId(targetSlug);
      if (!formId) {
        message(lvRoot, 'Не удалось открыть', 'Форма не найдена.', retry());
        return;
      }
    }
    await start(formId);
  }

  run().catch(() => {});
})();