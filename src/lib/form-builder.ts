// Конструктор анкеты или теста: состояние, отрисовка, черновик в браузере, публикация.
// Пользовательский текст попадает в DOM только через textContent / value (без innerHTML).
import { resolveAuth } from './auth';
import { authorize } from './permissions';
import { $, el, plural } from './dom';
import { initiateSSO } from './sso';
import { copyButton, formLink, formatDate, resultsLink, rpc, toLocalInput, type Kind, type QuestionType } from './live';

interface Option { id: string; text: string; correct: boolean }
interface Question {
  id: string;
  type: QuestionType;
  title: string;
  description: string;
  hasDescription: boolean;
  required: boolean;
  points: number;
  options: Option[];
  /** допустимые ответы на короткий вопрос теста, по одному на строку */
  accepted: string;
}
interface Draft {
  /** защищает от повторной публикации одной и той же формы */
  requestId: string;
  title: string;
  description: string;
  closes: boolean;
  closesAt: string;
  timed: boolean;
  minutes: number;
  allowAnonymous: boolean;
  questions: Question[];
}

const TYPE_LABELS: Record<QuestionType, string> = {
  short_text: 'Короткий ответ',
  long_text: 'Развёрнутый ответ',
  single_choice: 'Один вариант',
  multiple_choice: 'Несколько вариантов',
};
const ICONS = {
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M12 5v14M5 12h14',
};

const isChoice = (t: QuestionType) => t === 'single_choice' || t === 'multiple_choice';
const uid = () => Math.random().toString(36).slice(2, 10);
const uuid = () => crypto.randomUUID();
const newOption = (text = ''): Option => ({ id: uid(), text, correct: false });
const emptyDraft = (): Draft => ({
  requestId: uuid(), title: '', description: '', closes: false, closesAt: '', timed: false, minutes: 30, allowAnonymous: false, questions: [],
});

function newQuestion(type: QuestionType): Question {
  return {
    id: uid(), type, title: '', description: '', hasDescription: false, required: false, points: 1,
    options: isChoice(type) ? [newOption(), newOption()] : [], accepted: '',
  };
}

function icon(path: string) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', path);
  svg.append(p);
  return svg;
}

export function initFormBuilder() {
  const kind: Kind = new URLSearchParams(location.search).get('kind') === 'test' ? 'test' : 'form';
  const isTest = kind === 'test';
  // Три вида: анкета и тест — только для пользователей экосистемы; обратная связь — без регистрации, по почте.
  const isFeedback = !isTest && new URLSearchParams(location.search).get('anonymous') === '1';
  const variant = isTest ? 'test' : isFeedback ? 'feedback' : 'form';
  const kindLabel = isTest ? 'Тест' : isFeedback ? 'Обратная связь' : 'Анкета';
  const heading = isTest ? 'Новый тест' : isFeedback ? 'Новая форма обратной связи' : 'Новая анкета';
  document.title = `${heading} | Формы`;
  document.querySelector<HTMLElement>('.fb')!.dataset.kind = kind;
  document.querySelectorAll('[data-heading]').forEach((node) => { node.textContent = heading; });
  $('fb-title').setAttribute('placeholder', isTest ? 'Название теста' : isFeedback ? 'Название формы' : 'Название анкеты');
  $('fb-anonymous-row').hidden = !isFeedback;
  $('fb-limit-row').hidden = !isTest;

  const gate = $('fb-gate');
  const app = $('fb-app');
  const editor = $<HTMLFormElement>('fb-editor');
  const fields = $<HTMLFieldSetElement>('fb-fields');
  const preview = $('fb-preview');
  const list = $('fb-questions');
  const outline = $('fb-outline');
  const titleInput = $<HTMLTextAreaElement>('fb-title');
  const descInput = $<HTMLTextAreaElement>('fb-description');
  const draftState = $('fb-draft-state');
  const saveBtn = $<HTMLButtonElement>('fb-save');
  const resetBtn = $<HTMLButtonElement>('fb-reset');
  const alertBox = $('fb-alert');
  const done = $('fb-done');
  const toast = $('fb-toast');
  const modeEdit = $<HTMLButtonElement>('fb-mode-edit');
  const modePreview = $<HTMLButtonElement>('fb-mode-preview');
  const closesToggle = $<HTMLInputElement>('fb-closes');
  const closesInput = $<HTMLInputElement>('fb-closes-at');
  const timedToggle = $<HTMLInputElement>('fb-timed');
  const minutesInput = $<HTMLInputElement>('fb-minutes');

  let userId = '';
  let draft = emptyDraft();
  let saving = false;
  let showErrors = false;
  let persistTimer = 0;
  let toastTimer = 0;
  let undo: (() => void) | null = null;

  /* ---------- Черновик в браузере ---------- */
  const storageKey = () => `forms-builder-draft:${variant}:${userId}`;
  const hasContent = () => !!(draft.title.trim() || draft.description.trim() || draft.questions.length || draft.closes || draft.timed);

  function persist() {
    clearTimeout(persistTimer);
    persistTimer = 0;
    try {
      if (!hasContent()) {
        localStorage.removeItem(storageKey());
        draftState.textContent = 'Черновик пока пуст';
        return;
      }
      localStorage.setItem(storageKey(), JSON.stringify({ draft }));
      draftState.textContent = 'Копия сохранена в этом браузере';
    } catch {
      draftState.textContent = 'Браузер не сохраняет копию — не закрывайте страницу';
    }
  }

  function restore() {
    try {
      const raw = localStorage.getItem(storageKey());
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data?.draft || !Array.isArray(data.draft.questions)) return;
      draft = { ...emptyDraft(), ...data.draft };
    } catch {
      /* повреждённая копия: начинаем с чистого листа */
    }
  }

  function changed() {
    draftState.textContent = 'Сохраняем копию…';
    clearTimeout(persistTimer);
    persistTimer = window.setTimeout(persist, 400);
    refreshMeta();
    if (showErrors) paintErrors();
  }

  /* ---------- Проверка ---------- */
  function questionError(q: Question): string | null {
    if (!q.title.trim()) return 'Введите текст вопроса.';
    if (isChoice(q.type)) {
      const filled = q.options.map((o) => o.text.trim()).filter(Boolean);
      if (filled.length < 2) return 'Заполните хотя бы два варианта ответа.';
      if (new Set(filled.map((t) => t.toLowerCase())).size !== filled.length) return 'Варианты ответа повторяются.';
      if (isTest) {
        const right = q.options.filter((o) => o.correct && o.text.trim()).length;
        if (!right) return q.type === 'single_choice' ? 'Отметьте правильный вариант кружком слева.' : 'Отметьте правильные варианты галочками слева.';
      }
    }
    if (isTest && q.type === 'short_text' && !q.accepted.trim()) return 'Укажите правильный ответ.';
    return null;
  }

  function closingError(): string | null {
    if (!draft.closes) return null;
    if (!draft.closesAt) return 'Укажите дату и время закрытия.';
    return new Date(draft.closesAt).getTime() > Date.now() ? null : 'Дата и время закрытия должны быть в будущем.';
  }
  const limitError = () => (isTest && draft.timed && !(Number.isInteger(draft.minutes) && draft.minutes >= 1 && draft.minutes <= 600)
    ? 'Укажите время от 1 до 600 минут.' : null);

  function paintSlot(id: string, input: HTMLElement, message: string | null) {
    const slot = $(id);
    slot.hidden = !message;
    slot.textContent = message ?? '';
    input.setAttribute('aria-invalid', String(!!message));
  }
  function clearErrors() {
    showErrors = false;
    paintSlot('fb-title-error', titleInput, null);
    paintSlot('fb-closes-error', closesInput, null);
    paintSlot('fb-minutes-error', minutesInput, null);
  }

  function paintErrors() {
    paintSlot('fb-title-error', titleInput, draft.title.trim() ? null : 'Введите название.');
    paintSlot('fb-closes-error', closesInput, closingError());
    paintSlot('fb-minutes-error', minutesInput, limitError());
    for (const q of draft.questions) {
      const card = list.querySelector<HTMLElement>(`[data-id="${q.id}"]`);
      if (!card) continue;
      const message = questionError(q);
      const slot = card.querySelector<HTMLElement>('.fb-error')!;
      slot.hidden = !message;
      slot.textContent = message ?? '';
      card.classList.toggle('is-invalid', !!message);
    }
  }

  /* ---------- Отрисовка ---------- */
  function autosize(area: HTMLTextAreaElement) {
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight + area.offsetHeight - area.clientHeight}px`;
  }
  const autosizeAll = () => editor.querySelectorAll('textarea').forEach(autosize);

  /** Многострочное поле, в котором Enter не переносит строку (для заголовков). */
  function singleLine(area: HTMLTextAreaElement) {
    area.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  }

  function refreshMeta() {
    outline.replaceChildren(...draft.questions.map((q, i) => {
      const button = el('button', { type: 'button' },
        el('span', { class: 'fb-outline-num' }, String(i + 1)),
        el('span', { class: 'fb-outline-text' }, q.title.trim() || 'Вопрос без текста'),
      );
      button.classList.toggle('is-incomplete', !!questionError(q));
      button.classList.toggle('is-untitled', !q.title.trim());
      button.addEventListener('click', () => {
        setMode('edit');
        focusQuestion(q.id);
      });
      return el('li', {}, button);
    }));
    const count = draft.questions.length;
    $('fb-outline-empty').hidden = count > 0;
    const parts = [plural(count, 'вопрос', 'вопроса', 'вопросов')];
    if (isTest) {
      const total = draft.questions.reduce((sum, q) => sum + (q.type === 'long_text' ? 0 : q.points), 0);
      parts.push(plural(total, 'балл', 'балла', 'баллов'));
    }
    const incomplete = draft.questions.filter((q) => questionError(q)).length;
    if (incomplete) parts.push(`не заполнено: ${incomplete}`);
    $('fb-summary').textContent = parts.join(', ');
    $('fb-add-title').textContent = count ? 'Добавить вопрос' : 'Добавить первый вопрос';
    resetBtn.hidden = !hasContent();
  }

  function focusQuestion(id: string, selector = '.fb-input-question') {
    const card = list.querySelector<HTMLElement>(`[data-id="${id}"]`);
    const target = card?.querySelector<HTMLElement>(selector);
    if (!card || !target) return;
    target.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  }

  function tool(label: string, path: string, action: () => void, disabled = false) {
    const button = el('button', { type: 'button', class: 'fb-icon', 'aria-label': label, title: label, disabled }, icon(path));
    button.addEventListener('click', action);
    return button;
  }

  function move(index: number, delta: number) {
    const [q] = draft.questions.splice(index, 1);
    draft.questions.splice(index + delta, 0, q);
    renderQuestions();
    changed();
    const card = list.querySelector<HTMLElement>(`[data-id="${q.id}"]`);
    const label = delta < 0 ? 'Переместить выше' : 'Переместить ниже';
    const same = card?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    if (same && !same.disabled) same.focus();
    else card?.querySelector<HTMLElement>('.fb-input-question')?.focus();
  }

  function duplicate(index: number) {
    const source = draft.questions[index];
    const copy: Question = { ...source, id: uid(), options: source.options.map((o) => ({ ...o, id: uid() })) };
    draft.questions.splice(index + 1, 0, copy);
    renderQuestions();
    changed();
    focusQuestion(copy.id);
  }

  function remove(index: number) {
    const [removed] = draft.questions.splice(index, 1);
    renderQuestions();
    changed();
    undo = () => {
      draft.questions.splice(Math.min(index, draft.questions.length), 0, removed);
      renderQuestions();
      changed();
      focusQuestion(removed.id);
    };
    $('fb-toast-text').textContent = `Вопрос ${index + 1} удалён`;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(hideToast, 8000);
    const neighbour = draft.questions[Math.min(index, draft.questions.length - 1)];
    if (neighbour) focusQuestion(neighbour.id);
    else document.querySelector<HTMLElement>('[data-add]')?.focus();
  }

  function hideToast() {
    toast.hidden = true;
    undo = null;
  }

  function renderOptions(q: Question, number: number) {
    const marker = q.type === 'single_choice' ? 'is-radio' : 'is-check';
    const wrap = el('div', { class: 'fb-options' });

    const insert = (at: number, ...texts: string[]) => {
      const added = texts.map(newOption);
      q.options.splice(at, 0, ...added);
      redraw(added[added.length - 1].id);
      changed();
    };
    const drop = (at: number) => {
      q.options.splice(at, 1);
      redraw(q.options[Math.max(0, at - 1)]?.id);
      changed();
    };

    function redraw(focusId?: string) {
      const rows = q.options.map((option, i) => {
        const input = el('input', {
          type: 'text', class: 'fb-input fb-input-option', maxlength: 500,
          placeholder: `Вариант ${i + 1}`, 'aria-label': `Вопрос ${number}, вариант ${i + 1}`,
          'data-option': option.id, enterkeyhint: 'next',
        });
        input.value = option.text;
        input.addEventListener('input', () => { option.text = input.value; changed(); });
        input.addEventListener('keydown', (e) => {
          if (e.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            insert(i + 1, '');
          } else if (e.key === 'Backspace' && !input.value && q.options.length > 2) {
            e.preventDefault();
            drop(i);
          }
        });
        // Вставка списка из нескольких строк: каждая строка — отдельный вариант
        input.addEventListener('paste', (e) => {
          const lines = (e.clipboardData?.getData('text') ?? '').split(/\r?\n/).map((s) => s.trim().slice(0, 500)).filter(Boolean);
          if (lines.length < 2 || input.value.trim()) return;
          e.preventDefault();
          option.text = lines[0];
          insert(i + 1, ...lines.slice(1));
        });
        let mark: HTMLElement = el('span', { class: `fb-marker ${marker}`, 'aria-hidden': 'true' });
        if (isTest) {
          const box = el('input', {
            type: q.type === 'single_choice' ? 'radio' : 'checkbox', class: 'fb-correct', name: `correct-${q.id}`,
            'aria-label': `Вопрос ${number}: вариант ${i + 1} правильный`, title: 'Правильный ответ',
          });
          box.checked = option.correct;
          box.addEventListener('change', () => {
            if (q.type === 'single_choice') q.options.forEach((o) => { o.correct = false; });
            option.correct = box.checked;
            wrap.querySelectorAll('.fb-option').forEach((row, n) => row.classList.toggle('is-correct', q.options[n].correct));
            changed();
          });
          mark = box;
        }
        return el('div', { class: `fb-option${isTest && option.correct ? ' is-correct' : ''}` },
          mark,
          input,
          tool(`Удалить вариант ${i + 1}`, ICONS.close, () => drop(i), q.options.length <= 2),
        );
      });
      const add = el('button', { type: 'button', class: 'fb-link' }, icon(ICONS.plus), 'Добавить вариант');
      add.addEventListener('click', () => insert(q.options.length, ''));
      const hint = isTest
        ? [el('p', { class: 'fb-hint' }, q.type === 'single_choice' ? 'Отметьте кружком правильный вариант.' : 'Отметьте галочками все правильные варианты.')]
        : [];
      wrap.replaceChildren(...hint, ...rows, add);
      if (focusId) wrap.querySelector<HTMLElement>(`[data-option="${focusId}"]`)?.focus();
    }

    redraw();
    return wrap;
  }

  function renderQuestion(q: Question, index: number) {
    const number = index + 1;

    const typeSelect = el('select', { class: 'fb-select', 'aria-label': `Тип вопроса ${number}` },
      ...Object.entries(TYPE_LABELS).map(([value, label]) => el('option', { value }, label)),
    );
    typeSelect.value = q.type;
    typeSelect.addEventListener('change', () => {
      q.type = typeSelect.value as QuestionType;
      // варианты не удаляем: при возврате к выбору они останутся
      if (isChoice(q.type)) while (q.options.length < 2) q.options.push(newOption());
      if (q.type === 'single_choice') {
        const first = q.options.findIndex((o) => o.correct);
        q.options.forEach((o, i) => { o.correct = i === first; });
      }
      renderQuestions();
      changed();
      focusQuestion(q.id, '.fb-select');
    });

    const title = el('textarea', {
      class: 'fb-input fb-input-question', rows: 1, maxlength: 1000,
      placeholder: 'Текст вопроса', 'aria-label': `Текст вопроса ${number}`,
    });
    title.value = q.title;
    singleLine(title);
    title.addEventListener('input', () => { q.title = title.value; autosize(title); changed(); });

    const head = el('div', { class: 'fb-q-head' },
      el('span', { class: 'fb-q-num', 'aria-hidden': 'true' }, String(number)),
      typeSelect,
      el('div', { class: 'fb-q-tools' },
        tool('Переместить выше', ICONS.up, () => move(index, -1), index === 0),
        tool('Переместить ниже', ICONS.down, () => move(index, 1), index === draft.questions.length - 1),
        tool('Дублировать вопрос', ICONS.copy, () => duplicate(index)),
        tool('Удалить вопрос', ICONS.trash, () => remove(index)),
      ),
    );

    const body: Node[] = [head, title];

    if (q.hasDescription) {
      const hint = el('textarea', {
        class: 'fb-input fb-input-desc fb-input-hint', rows: 1, maxlength: 2000,
        placeholder: 'Пояснение к вопросу', 'aria-label': `Пояснение к вопросу ${number}`,
      });
      hint.value = q.description;
      hint.addEventListener('input', () => { q.description = hint.value; autosize(hint); changed(); });
      body.push(hint);
    }

    if (isChoice(q.type)) {
      body.push(renderOptions(q, number));
    } else if (isTest && q.type === 'short_text') {
      const accepted = el('textarea', {
        class: 'fb-input fb-input-accepted', rows: 1, maxlength: 2000,
        placeholder: 'Правильный ответ', 'aria-label': `Правильные ответы на вопрос ${number}`,
      });
      accepted.value = q.accepted;
      accepted.addEventListener('input', () => { q.accepted = accepted.value; autosize(accepted); changed(); });
      body.push(el('div', { class: 'fb-accepted' }, accepted,
        el('p', { class: 'fb-hint' }, 'Несколько допустимых ответов пишите с новой строки. Регистр, лишние пробелы и разница между «е» и «ё» не учитываются.')));
    } else {
      body.push(el('div', { class: `fb-answer-ghost${q.type === 'long_text' ? ' is-long' : ''}`, 'aria-hidden': 'true' },
        q.type === 'long_text' ? 'Здесь будет развёрнутый ответ' : 'Здесь будет короткий ответ'));
      if (isTest) body.push(el('p', { class: 'fb-hint' }, 'Автоматически не проверяется и в баллы не входит. Ответ вы увидите в результатах.'));
    }

    body.push(el('p', { class: 'fb-error', hidden: true }));

    const foot = el('div', { class: 'fb-q-foot' });
    const hintToggle = el('button', { type: 'button', class: 'fb-link' }, q.hasDescription ? 'Убрать пояснение' : 'Добавить пояснение');
    hintToggle.addEventListener('click', () => {
      q.hasDescription = !q.hasDescription;
      // текст пояснения остаётся в черновике, но без галочки не сохраняется
      renderQuestions();
      changed();
      focusQuestion(q.id, q.hasDescription ? '.fb-input-hint' : '.fb-input-question');
    });
    foot.append(hintToggle);

    if (isTest && q.type !== 'long_text') {
      const points = el('input', { type: 'number', class: 'fb-points', min: 0, max: 100, step: 1, inputmode: 'numeric' });
      points.value = String(q.points);
      points.addEventListener('input', () => {
        q.points = Math.min(100, Math.max(0, Math.round(Number(points.value) || 0)));
        changed();
      });
      points.addEventListener('change', () => { points.value = String(q.points); });
      foot.append(el('label', { class: 'fb-points-label' }, 'Баллы', points));
    }

    const required = el('input', { type: 'checkbox', role: 'switch' });
    required.checked = q.required;
    required.addEventListener('change', () => { q.required = required.checked; changed(); });
    foot.append(el('label', { class: 'fb-toggle' }, required, el('span', {}, 'Обязательный')));
    body.push(foot);

    return el('li', { class: 'fb-sheet fb-question', 'data-id': q.id }, ...body);
  }

  function renderQuestions() {
    list.replaceChildren(...draft.questions.map(renderQuestion));
    list.querySelectorAll('textarea').forEach(autosize);
    if (showErrors) paintErrors();
  }

  function syncSettings() {
    closesToggle.checked = draft.closes;
    closesInput.value = draft.closesAt;
    timedToggle.checked = draft.timed;
    minutesInput.value = String(draft.minutes || '');
    $('fb-closes-field').hidden = !draft.closes;
    $('fb-minutes-field').hidden = !draft.timed;
    closesInput.min = toLocalInput(new Date());
  }

  function renderAll() {
    titleInput.value = draft.title;
    descInput.value = draft.description;
    syncSettings();
    renderQuestions();
    refreshMeta();
    autosizeAll();
  }

  function renderPreview() {
    const head = el('header', { class: 'fb-sheet fb-pv-head' },
      el('p', { class: 'fb-pv-kind' }, kindLabel),
      el('h2', {}, draft.title.trim() || 'Без названия'),
    );
    if (draft.description.trim()) head.append(el('p', { class: 'fb-pv-text' }, draft.description.trim()));
    if (isTest && draft.timed && !limitError()) head.append(el('p', { class: 'fb-pv-text' }, `Время на прохождение: ${plural(draft.minutes, 'минута', 'минуты', 'минут')}.`));
    if (draft.closes && !closingError()) head.append(el('p', { class: 'fb-pv-text' }, `Ответы принимаются до ${formatDate(new Date(draft.closesAt).toISOString())}.`));

    const items = draft.questions.map((q, i) => {
      const legend = el('legend', {}, `${i + 1}. ${q.title.trim() || 'Вопрос без текста'}`);
      if (q.required) legend.append(el('span', { class: 'fb-pv-required' }, ' *', el('span', { class: 'visually-hidden' }, 'обязательный')));
      const box = el('fieldset', { class: 'fb-sheet fb-pv-question' }, legend);
      if (q.hasDescription && q.description.trim()) box.append(el('p', { class: 'fb-pv-text' }, q.description.trim()));
      if (isTest && q.type !== 'long_text') box.append(el('p', { class: 'fb-pv-points' }, plural(q.points, 'балл', 'балла', 'баллов')));
      if (isChoice(q.type)) {
        const type = q.type === 'single_choice' ? 'radio' : 'checkbox';
        for (const option of q.options.filter((o) => o.text.trim())) {
          box.append(el('label', { class: 'fb-pv-option' }, el('input', { type, name: `pv-${q.id}` }), el('span', {}, option.text.trim())));
        }
      } else if (q.type === 'long_text') {
        box.append(el('textarea', { class: 'field-input', rows: 4, 'aria-label': 'Ваш ответ', placeholder: 'Ваш ответ' }));
      } else {
        box.append(el('input', { type: 'text', class: 'field-input', 'aria-label': 'Ваш ответ', placeholder: 'Ваш ответ' }));
      }
      return box;
    });

    const note = el('p', { class: 'fb-pv-note' },
      draft.questions.length ? 'Это предпросмотр: ответы никуда не отправляются.' : 'Вопросов пока нет. Добавьте их в редакторе.');
    preview.replaceChildren(head, ...items, note);
  }

  function setMode(mode: 'edit' | 'preview') {
    const isPreview = mode === 'preview';
    if (isPreview) renderPreview();
    editor.hidden = isPreview;
    preview.hidden = !isPreview;
    modeEdit.setAttribute('aria-pressed', String(!isPreview));
    modePreview.setAttribute('aria-pressed', String(isPreview));
    if (!isPreview) autosizeAll();
  }

  /* ---------- Сообщения и блокировка ---------- */
  function showAlert(text: string, action?: { label: string; run: () => void }) {
    alertBox.replaceChildren(el('p', {}, text));
    if (action) {
      const button = el('button', { type: 'button', class: 'fb-link' }, action.label);
      button.addEventListener('click', action.run);
      alertBox.append(button);
    }
    alertBox.hidden = false;
    alertBox.focus({ preventScroll: true });
    alertBox.scrollIntoView({ block: 'center' });
  }

  function syncLock() {
    fields.disabled = saving;
    resetBtn.disabled = saving;
    saveBtn.disabled = saving;
    saveBtn.setAttribute('aria-busy', String(saving));
    saveBtn.textContent = saving ? 'Публикуем…' : 'Опубликовать';
  }

  /* ---------- Публикация ---------- */
  function payload() {
    return {
      kind,
      allow_anonymous: isFeedback,
      request_id: draft.requestId,
      title: draft.title.trim(),
      description: draft.description.trim(),
      closes_at: draft.closes ? new Date(draft.closesAt).toISOString() : null,
      time_limit_minutes: isTest && draft.timed ? draft.minutes : null,
      questions: draft.questions.map((q) => ({
        type: q.type,
        title: q.title.trim(),
        description: q.hasDescription ? q.description.trim() : '',
        required: q.required,
        points: q.points,
        options: isChoice(q.type)
          ? q.options.filter((o) => o.text.trim()).map((o) => ({ text: o.text.trim(), correct: isTest && o.correct }))
          : [],
        accepted: isTest && q.type === 'short_text' ? q.accepted.split('\n').map((t) => t.trim()).filter(Boolean) : [],
      })),
    };
  }

  /** Проверяет форму и переводит фокус на первую ошибку */
  function validate() {
    showErrors = true;
    setMode('edit');
    paintErrors();
    const goTo = (target: HTMLElement) => {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
      return false;
    };
    if (!draft.title.trim()) return goTo(titleInput);
    if (closingError()) return goTo(closesInput);
    if (limitError()) return goTo(minutesInput);
    if (!draft.questions.length) {
      showAlert('Добавьте хотя бы один вопрос. Кнопки находятся под настройками.');
      return false;
    }
    const broken = draft.questions.find((q) => questionError(q));
    if (broken) {
      const selector = !broken.title.trim() ? '.fb-input-question'
        : isChoice(broken.type) ? '.fb-input-option' : '.fb-input-accepted';
      focusQuestion(broken.id, selector);
      return false;
    }
    return true;
  }

  async function publish() {
    if (saving || app.hidden) return;
    hideToast();
    alertBox.hidden = true;
    if (!validate()) return;
    if (!window.confirm('Опубликовать? После публикации изменить вопросы будет нельзя, только дату закрытия.')) return;

    const data = payload();
    saving = true;
    syncLock();
    try {
      const auth = await resolveAuth();
      if (auth.status !== 'authenticated' || !auth.user || auth.user.id !== userId) {
        persist();
        showAlert('Сессия закончилась. Копия осталась в этом браузере: войдите снова под тем же аккаунтом.', {
          label: 'Перейти ко входу',
          run: () => initiateSSO(),
        });
        return;
      }
      const id = await rpc<string>('forms_live_create', { p: data });
      const slug = await rpc<string>('forms_live_form_slug', { p_form: id });
      draft = emptyDraft();
      persist();
      showDone(id, slug, data.title);
    } catch (err: any) {
      persist();
      showAlert(`Не удалось опубликовать. ${err?.message || String(err)} Всё введённое сохранено, можно попробовать ещё раз.`);
    } finally {
      saving = false;
      syncLock();
    }
  }

  function showDone(id: string, slug: string, title: string) {
    $('fb-done-heading').textContent = isTest ? 'Тест опубликован' : 'Анкета опубликована';
    $('fb-done-text').textContent = `«${title}»: отправьте эту ссылку тем, кто должен ответить.`;
    const url = formLink(slug);
    $('fb-done-share').replaceChildren(el('p', {}, url), copyButton(url, 'Скопировать ссылку', 'btn'));
    $<HTMLAnchorElement>('fb-done-results').href = resultsLink(id);
    app.hidden = true;
    done.hidden = false;
    window.scrollTo({ top: 0 });
    done.focus({ preventScroll: true });
  }

  /* ---------- События ---------- */
  singleLine(titleInput);
  titleInput.addEventListener('input', () => { draft.title = titleInput.value; autosize(titleInput); changed(); });
  descInput.addEventListener('input', () => { draft.description = descInput.value; autosize(descInput); changed(); });
  closesToggle.addEventListener('change', () => {
    draft.closes = closesToggle.checked;
    if (draft.closes && !draft.closesAt) {
      const tomorrow = new Date(Date.now() + 86400000);
      tomorrow.setHours(23, 59, 0, 0);
      draft.closesAt = toLocalInput(tomorrow);
    }
    syncSettings();
    changed();
  });
  closesInput.addEventListener('input', () => { draft.closesAt = closesInput.value; changed(); });
  timedToggle.addEventListener('change', () => { draft.timed = timedToggle.checked; syncSettings(); changed(); });
  minutesInput.addEventListener('input', () => { draft.minutes = Number(minutesInput.value); changed(); });
  document.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => {
    button.addEventListener('click', () => {
      const q = newQuestion(button.dataset.add as QuestionType);
      // новый вопрос ещё пуст: не подсвечиваем ошибки до следующей попытки сохранить
      showErrors = false;
      draft.questions.push(q);
      renderQuestions();
      changed();
      focusQuestion(q.id);
    });
  });
  editor.addEventListener('submit', (e) => e.preventDefault());
  preview.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault(); });
  saveBtn.addEventListener('click', publish);
  modeEdit.addEventListener('click', () => setMode('edit'));
  modePreview.addEventListener('click', () => setMode('preview'));
  $('fb-undo').addEventListener('click', () => {
    if (fields.disabled) return;
    undo?.();
    hideToast();
  });
  resetBtn.addEventListener('click', () => {
    if (!window.confirm('Очистить название, настройки и все вопросы?')) return;
    draft = emptyDraft();
    clearErrors();
    alertBox.hidden = true;
    hideToast();
    renderAll();
    persist();
    setMode('edit');
    titleInput.focus();
  });
  $('fb-again').addEventListener('click', () => {
    done.hidden = true;
    app.hidden = false;
    clearErrors();
    setMode('edit');
    renderAll();
    titleInput.focus();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS' && !app.hidden) {
      e.preventDefault();
      publish();
    }
  });
  window.addEventListener('pagehide', () => { if (persistTimer) persist(); });
  window.addEventListener('resize', () => { if (!app.hidden && !editor.hidden) autosizeAll(); });

  /* ---------- Доступ ---------- */
  function showGate(message: string, link?: { href: string; label: string }) {
    gate.replaceChildren(el('h1', {}, heading), el('p', {}, message));
    if (link) {
      if (link.href === '/login') {
        const button = el('button', { type: 'button', class: 'btn' }, link.label);
        button.addEventListener('click', initiateSSO);
        gate.append(button);
      } else {
        gate.append(el('a', { href: link.href, class: 'btn' }, link.label));
      }
    }
  }

  async function start() {
    let result: Awaited<ReturnType<typeof resolveAuth>>;
    try {
      result = await resolveAuth();
    } catch {
      showGate('Не удалось проверить доступ. Проверьте соединение и обновите страницу.');
      return;
    }
    const access = authorize(result, 'forms.create');
    if (!access.allowed) {
      // «нужно войти» и «сессия истекла» ведут ко входу, «повторить» перезапускает проверку, остальное — на главную
      const link = access.action === 'login' ? { href: '/login', label: 'Войти' }
        : access.action === 'home' ? { href: '/', label: 'На главную' } : undefined;
      showGate(access.message, link);
      if (access.action === 'retry') {
        const again = el('button', { type: 'button', class: 'btn' }, 'Попробовать ещё раз');
        again.addEventListener('click', () => { gate.replaceChildren(el('h1', {}, heading), el('p', {}, 'Проверяем доступ…')); void start(); });
        gate.append(again);
      }
      return;
    }
    if (!result.user) return;

    userId = result.user.id;
    restore();
    gate.hidden = true;
    app.hidden = false;
    renderAll();
    syncLock();
    if (hasContent()) draftState.textContent = 'Восстановлен неопубликованный черновик';
    // после загрузки шрифта высота строк меняется
    document.fonts?.ready.then(autosizeAll);
  }

  start();
}
