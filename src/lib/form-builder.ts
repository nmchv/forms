// Конструктор новой формы: состояние, отрисовка, черновик в браузере, сохранение в Supabase.
// Пользовательский текст попадает в DOM только через textContent / value (без innerHTML).
import { resolveAuth } from './auth';
import { supabase } from './supabase';

type FormKind = 'survey' | 'quiz' | 'assessment' | 'feedback';
type QuestionType = 'short_text' | 'long_text' | 'single_choice' | 'multiple_choice';

interface Option { id: string; text: string }
interface Question {
  id: string;
  type: QuestionType;
  title: string;
  description: string;
  hasDescription: boolean;
  required: boolean;
  points: number;
  options: Option[];
}
interface Draft {
  title: string;
  description: string;
  kind: FormKind;
  questions: Question[];
}
/** Сохранение, прерванное на середине: что уже лежит в базе. */
interface Pending {
  formId: string;
  questionIds: string[] | null;
}

const TYPE_LABELS: Record<QuestionType, string> = {
  short_text: 'Короткий ответ',
  long_text: 'Развёрнутый ответ',
  single_choice: 'Один вариант',
  multiple_choice: 'Несколько вариантов',
};
const KIND_LABELS: Record<FormKind, string> = {
  survey: 'Опрос',
  quiz: 'Тест',
  assessment: 'Оценка знаний',
  feedback: 'Обратная связь',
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
const isScored = (k: FormKind) => k === 'quiz' || k === 'assessment';
const uid = () => Math.random().toString(36).slice(2, 10);
const newOption = (text = ''): Option => ({ id: uid(), text });
const emptyDraft = (): Draft => ({ title: '', description: '', kind: 'survey', questions: [] });

function newQuestion(type: QuestionType): Question {
  return {
    id: uid(), type, title: '', description: '', hasDescription: false, required: false, points: 1,
    options: isChoice(type) ? [newOption(), newOption()] : [],
  };
}

function plural(n: number, one: string, few: string, many: string) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return `${n} ${one}`;
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return `${n} ${few}`;
  return `${n} ${many}`;
}

type Attrs = Record<string, string | boolean | number>;
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Attrs = {}, ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false) continue;
    node.setAttribute(key, value === true ? '' : String(value));
  }
  node.append(...children);
  return node;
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

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function initFormBuilder() {
  const gate = $('fb-gate');
  const app = $('fb-app');
  const editor = $<HTMLFormElement>('fb-editor');
  const fields = $<HTMLFieldSetElement>('fb-fields');
  const preview = $('fb-preview');
  const list = $('fb-questions');
  const outline = $('fb-outline');
  const titleInput = $<HTMLTextAreaElement>('fb-title');
  const descInput = $<HTMLTextAreaElement>('fb-description');
  const titleError = $('fb-title-error');
  const draftState = $('fb-draft-state');
  const saveBtn = $<HTMLButtonElement>('fb-save');
  const resetBtn = $<HTMLButtonElement>('fb-reset');
  const alertBox = $('fb-alert');
  const done = $('fb-done');
  const toast = $('fb-toast');
  const modeEdit = $<HTMLButtonElement>('fb-mode-edit');
  const modePreview = $<HTMLButtonElement>('fb-mode-preview');
  const kindInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="fb-kind"]'));

  let userId = '';
  let draft = emptyDraft();
  let pending: Pending | null = null;
  let saving = false;
  let showErrors = false;
  let persistTimer = 0;
  let toastTimer = 0;
  let undo: (() => void) | null = null;

  /* ---------- Черновик в браузере ---------- */
  const storageKey = () => `forms-builder-draft:${userId}`;
  const hasContent = () => !!(draft.title.trim() || draft.description.trim() || draft.questions.length);

  function persist() {
    clearTimeout(persistTimer);
    persistTimer = 0;
    try {
      if (!hasContent() && !pending) {
        localStorage.removeItem(storageKey());
        draftState.textContent = 'Черновик пока пуст';
        return;
      }
      localStorage.setItem(storageKey(), JSON.stringify({ draft, pending }));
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
      pending = data.pending ?? null;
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
    }
    return null;
  }

  function paintErrors() {
    const noTitle = !draft.title.trim();
    titleError.hidden = !noTitle;
    titleError.textContent = noTitle ? 'Введите название формы.' : '';
    titleInput.setAttribute('aria-invalid', String(noTitle));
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
    if (isScored(draft.kind)) {
      const total = draft.questions.reduce((sum, q) => sum + q.points, 0);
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
    const copy: Question = { ...source, id: uid(), options: source.options.map((o) => newOption(o.text)) };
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
        return el('div', { class: 'fb-option' },
          el('span', { class: `fb-marker ${marker}`, 'aria-hidden': 'true' }),
          input,
          tool(`Удалить вариант ${i + 1}`, ICONS.close, () => drop(i), q.options.length <= 2),
        );
      });
      const add = el('button', { type: 'button', class: 'fb-link' }, icon(ICONS.plus), 'Добавить вариант');
      add.addEventListener('click', () => insert(q.options.length, ''));
      wrap.replaceChildren(...rows, add);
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

    body.push(isChoice(q.type)
      ? renderOptions(q, number)
      : el('div', { class: `fb-answer-ghost${q.type === 'long_text' ? ' is-long' : ''}`, 'aria-hidden': 'true' },
          q.type === 'long_text' ? 'Здесь будет развёрнутый ответ' : 'Здесь будет короткий ответ'),
    );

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

    if (isScored(draft.kind)) {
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

  function renderAll() {
    titleInput.value = draft.title;
    descInput.value = draft.description;
    kindInputs.forEach((input) => { input.checked = input.value === draft.kind; });
    renderQuestions();
    refreshMeta();
    autosizeAll();
  }

  function renderPreview() {
    const head = el('header', { class: 'fb-sheet fb-pv-head' },
      el('p', { class: 'fb-pv-kind' }, KIND_LABELS[draft.kind]),
      el('h2', {}, draft.title.trim() || 'Без названия'),
    );
    if (draft.description.trim()) head.append(el('p', { class: 'fb-pv-text' }, draft.description.trim()));

    const items = draft.questions.map((q, i) => {
      const legend = el('legend', {}, `${i + 1}. ${q.title.trim() || 'Вопрос без текста'}`);
      if (q.required) legend.append(el('span', { class: 'fb-pv-required' }, ' *', el('span', { class: 'visually-hidden' }, 'обязательный')));
      const box = el('fieldset', { class: 'fb-sheet fb-pv-question' }, legend);
      if (q.hasDescription && q.description.trim()) box.append(el('p', { class: 'fb-pv-text' }, q.description.trim()));
      if (isScored(draft.kind)) box.append(el('p', { class: 'fb-pv-points' }, plural(q.points, 'балл', 'балла', 'баллов')));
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
    // пока в базе лежит часть формы, правки не принимаем, иначе они разойдутся с сохранённым
    fields.disabled = saving || !!pending;
    resetBtn.disabled = saving || !!pending;
    saveBtn.disabled = saving;
    saveBtn.setAttribute('aria-busy', String(saving));
    saveBtn.replaceChildren(saving ? 'Сохраняем…' : pending ? 'Досохранить'
      : el('span', {}, 'Сохранить', el('span', { class: 'fb-wide' }, ' черновик')));
  }

  function showPendingAlert(reason: string) {
    showAlert(
      `${reason} Часть формы уже записана, поэтому редактирование временно закрыто. Нажмите «Досохранить» — дубликатов не появится.`,
      {
        label: 'Отвязать и редактировать (неполная форма останется в базе)',
        run: () => {
          pending = null;
          alertBox.hidden = true;
          syncLock();
          persist();
        },
      },
    );
  }

  /* ---------- Сохранение ---------- */
  async function writeForm(ownerId: string) {
    if (!pending) {
      const { data, error } = await supabase
        .from('forms_forms')
        .insert({
          title: draft.title.trim(),
          description: draft.description.trim(),
          form_type: draft.kind,
          status: 'draft',
          owner_id: ownerId,
        })
        .select('id')
        .single();
      if (error) throw error;
      pending = { formId: data.id, questionIds: null };
      persist();
    }

    if (!pending.questionIds) {
      // все вопросы одним запросом: либо записываются все, либо ни одного
      const { data, error } = await supabase
        .from('forms_questions')
        .insert(draft.questions.map((q, position) => ({
          form_id: pending!.formId,
          section_id: null,
          title: q.title.trim(),
          description: q.hasDescription ? q.description.trim() : '',
          type: q.type,
          position,
          is_required: q.required,
          points: isScored(draft.kind) ? q.points : 1,
          settings: {},
        })))
        .select('id, position');
      if (error) throw error;
      if (!data || data.length !== draft.questions.length) throw new Error('База вернула не все вопросы');
      pending.questionIds = [...data].sort((a, b) => a.position - b.position).map((row) => row.id as string);
      persist();
    }

    const ids = pending.questionIds;
    const options = draft.questions.flatMap((q, i) => !isChoice(q.type) ? [] : q.options
      .map((o) => o.text.trim())
      .filter(Boolean)
      .map((text, position) => ({ question_id: ids[i], text, position, settings: {} })));
    if (options.length) {
      const { error } = await supabase.from('forms_question_options').insert(options);
      if (error) throw error;
    }
  }

  /** Убирает недописанную форму. false — если база не разрешила удаление. */
  async function rollback(formId: string) {
    try {
      const { data, error } = await supabase.from('forms_forms').delete().eq('id', formId).select('id');
      return !error && !!data?.length;
    } catch {
      return false;
    }
  }

  async function save() {
    if (saving || app.hidden) return;
    hideToast();
    alertBox.hidden = true;

    if (!pending) {
      showErrors = true;
      setMode('edit');
      paintErrors();
      if (!draft.title.trim()) {
        titleInput.focus({ preventScroll: true });
        titleInput.scrollIntoView({ block: 'center' });
        return;
      }
      if (!draft.questions.length) {
        showAlert('Добавьте хотя бы один вопрос — кнопки находятся под названием формы.');
        return;
      }
      const broken = draft.questions.find((q) => questionError(q));
      if (broken) {
        const needsOption = !!broken.title.trim();
        focusQuestion(broken.id, needsOption ? '.fb-input-option' : '.fb-input-question');
        return;
      }
    }

    saving = true;
    syncLock();
    try {
      const auth = await resolveAuth();
      if (auth.status !== 'authenticated' || !auth.user || auth.user.id !== userId) {
        persist();
        showAlert('Сессия закончилась. Копия формы осталась в этом браузере: войдите снова под тем же аккаунтом.', {
          label: 'Перейти ко входу',
          run: () => location.assign('/login'),
        });
        return;
      }

      await writeForm(auth.user.id);

      const count = draft.questions.length;
      $('fb-done-text').textContent =
        `«${draft.title.trim()}»: ${plural(count, 'вопрос', 'вопроса', 'вопросов')}. Форма сохранена со статусом «черновик».`;
      draft = emptyDraft();
      pending = null;
      showErrors = false;
      persist();
      app.hidden = true;
      done.hidden = false;
      window.scrollTo({ top: 0 });
      done.focus({ preventScroll: true });
    } catch (err: any) {
      const reason = `Не удалось сохранить: ${err?.message || String(err)}.`;
      if (pending && await rollback(pending.formId)) pending = null;
      persist();
      if (pending) showPendingAlert(reason);
      else showAlert(`${reason} Всё введённое на месте — проверьте соединение и попробуйте ещё раз.`);
    } finally {
      saving = false;
      syncLock();
    }
  }

  /* ---------- События ---------- */
  singleLine(titleInput);
  titleInput.addEventListener('input', () => { draft.title = titleInput.value; autosize(titleInput); changed(); });
  descInput.addEventListener('input', () => { draft.description = descInput.value; autosize(descInput); changed(); });
  kindInputs.forEach((input) => input.addEventListener('change', () => {
    draft.kind = input.value as FormKind;
    renderQuestions();
    changed();
  }));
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
  saveBtn.addEventListener('click', save);
  modeEdit.addEventListener('click', () => setMode('edit'));
  modePreview.addEventListener('click', () => setMode('preview'));
  $('fb-undo').addEventListener('click', () => {
    if (fields.disabled) return;
    undo?.();
    hideToast();
  });
  resetBtn.addEventListener('click', () => {
    if (!window.confirm('Очистить название, описание и все вопросы?')) return;
    draft = emptyDraft();
    showErrors = false;
    titleError.hidden = true;
    titleInput.removeAttribute('aria-invalid');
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
    titleError.hidden = true;
    titleInput.removeAttribute('aria-invalid');
    setMode('edit');
    renderAll();
    titleInput.focus();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS' && !app.hidden) {
      e.preventDefault();
      save();
    }
  });
  window.addEventListener('pagehide', () => { if (persistTimer) persist(); });
  window.addEventListener('resize', () => { if (!app.hidden && !editor.hidden) autosizeAll(); });

  /* ---------- Доступ ---------- */
  function showGate(message: string, link?: { href: string; label: string }) {
    gate.replaceChildren(el('h1', {}, 'Новая форма'), el('p', {}, message));
    if (link) gate.append(el('a', { href: link.href, class: 'btn' }, link.label));
  }

  async function start() {
    let result: Awaited<ReturnType<typeof resolveAuth>>;
    try {
      result = await resolveAuth();
    } catch {
      showGate('Не удалось проверить доступ. Проверьте соединение и обновите страницу.');
      return;
    }
    if (result.status === 'unauthenticated') return showGate('Войдите в аккаунт, чтобы создать форму.', { href: '/login', label: 'Войти' });
    if (result.status === 'expired') return showGate('Сессия истекла. Войдите ещё раз.', { href: '/login', label: 'Войти' });
    if (!result.user) return showGate('Не удалось определить пользователя.');
    if (result.code !== 'none') return showGate(result.error || 'Ошибка загрузки данных.');
    if (result.user.role !== 'tutor' && result.user.role !== 'admin') {
      return showGate('Создание форм доступно только учителям и суперадминам.', { href: '/', label: 'На главную' });
    }

    userId = result.user.id;
    restore();
    gate.hidden = true;
    app.hidden = false;
    renderAll();
    syncLock();
    if (hasContent()) draftState.textContent = 'Восстановлена несохранённая форма';
    if (pending) showPendingAlert('Прошлое сохранение прервалось.');
    // после загрузки шрифта высота строк меняется
    document.fonts?.ready.then(autosizeAll);
  }

  start();
}
