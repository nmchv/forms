// Помощник Forms: логика окна (самодостаточный JS без сборки).
// Разделы: главная, уведомления, помощь, поддержка. Все данные приходят через RPC Supabase;
// автора обращения в поддержку определяет сервер по сессии, поэтому ни почту, ни id здесь не отправляем.
(function () {
  'use strict';

  // Настройки приходят со страницы (src/components/EcosystemScripts.astro), в коде ключей и адресов нет.
  var CFG = window.NMCHV_FORMS_CONFIG || {};
  var SUPABASE_URL = CFG.supabaseUrl || '';
  var SUPABASE_ANON_KEY = CFG.supabaseAnonKey || '';
  var STORAGE_KEY = CFG.storageKey || 'nmchv-forms-auth';

  var avatar = document.getElementById('assistant-avatar');
  var panel = document.getElementById('assistant-panel');
  var badge = document.getElementById('assistant-badge');
  if (!panel) return;

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    console.warn('[Помощник] Не заданы PUBLIC_SUPABASE_URL / PUBLIC_SUPABASE_ANON_KEY.');
  }

  var SECTIONS = ['home', 'notifications', 'help', 'support'];
  var ICON_CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  var ICON_USER = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="8" r="4"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/></svg>';
  var ICON_OK = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle pathLength="1" cx="12" cy="12" r="10"/><path pathLength="1" d="m7.5 12.5 3 3 6-6.5"/></svg>';

  var state = {
    section: 'home',
    signedIn: null,        // null — ещё не знаем
    user: null,            // { name, role }
    notes: null,           // массив уведомлений или null, пока не загружены
    support: null,         // ответ forms_support_get
    supportMode: 'write',
    supportSent: false,
  };

  /* ---------- утилиты ---------- */

  // Узел DOM без innerHTML: любой текст из базы попадает на страницу только как textContent.
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var key in attrs) {
        var value = attrs[key];
        if (value === false || value == null) continue;
        if (key === 'class') node.className = value;
        else if (key === 'html') node.innerHTML = value; // только для собственных константных иконок
        else if (key === 'text') node.textContent = value;
        else node.setAttribute(key, value === true ? '' : value);
      }
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child == null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  function $(id) { return document.getElementById(id); }

  function accessToken() {
    if (typeof CFG.getAccessToken === 'function') {
      return Promise.resolve(CFG.getAccessToken()).catch(function () { return null; });
    }
    try {
      var session = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      var valid = session && session.access_token && (!session.expires_at || session.expires_at * 1000 > Date.now());
      return Promise.resolve(valid ? session.access_token : null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function rpc(name, params) {
    return accessToken().then(function (token) {
      return fetch(SUPABASE_URL + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: 'Bearer ' + (token || SUPABASE_ANON_KEY),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params || {}),
      });
    }).then(function (r) {
      if (r.ok) return r.status === 204 ? null : r.json();
      return r.text().then(function (text) {
        var message = text;
        try { message = JSON.parse(text).message || text; } catch (e) { /* не JSON */ }
        var err = new Error(message || r.statusText);
        err.code = String(message).trim();
        throw err;
      });
    });
  }

  var ERRORS = {
    auth_required: 'Войдите в аккаунт, чтобы продолжить.',
    service_access_required: 'У вас нет доступа к сервису форм.',
    rate_limited: 'Слишком много обращений за час. Попробуйте позже.',
    required_missing: 'Заполните обязательные поля.',
    invalid_data: 'Проверьте введённые данные.',
    support_unavailable: 'Поддержка пока не настроена.',
    forbidden: 'Недостаточно прав.',
    not_found: 'Не найдено.',
  };
  function errorText(err) {
    if (err && ERRORS[err.code]) return ERRORS[err.code];
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'Нет связи. Проверьте интернет.';
    return 'Не получилось. Попробуйте ещё раз.';
  }

  // Ссылки из уведомлений: только внутри сайта или https; иначе можно было бы подсунуть javascript:/data:.
  function safeLink(link) {
    try {
      var url = new URL(String(link), window.location.origin);
      if (url.origin === window.location.origin || url.protocol === 'https:') return url;
    } catch (e) { /* некорректная ссылка */ }
    return null;
  }

  function when(iso) {
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    var diff = Date.now() - date.getTime();
    if (diff < 60000) return 'только что';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' мин назад';
    return date.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function empty(text) { return h('p', { class: 'ap-empty' }, text); }

  /* ---------- открытие и закрытие ---------- */

  function isOpen() { return !panel.hidden && panel.classList.contains('assistant-panel--open'); }

  function openPanel(section) {
    panel.hidden = false;
    // кадр на отрисовку, чтобы сработала анимация появления
    requestAnimationFrame(function () { panel.classList.add('assistant-panel--open'); });
    if (avatar) avatar.setAttribute('aria-expanded', 'true');
    showSection(section || state.section);
    refreshUser();
  }
  function closePanel(restoreFocus) {
    panel.classList.remove('assistant-panel--open');
    panel.hidden = true;
    if (avatar) avatar.setAttribute('aria-expanded', 'false');
    if (restoreFocus && avatar && avatar.offsetParent !== null) avatar.focus();
  }
  function toggle() { if (isOpen()) closePanel(); else openPanel(); }

  window.addEventListener('assistant:toggle', toggle);
  window.addEventListener('assistant:closed', function () { closePanel(); });
  if (avatar) avatar.addEventListener('click', toggle);
  panel.querySelector('.ap-close').addEventListener('click', function () { closePanel(true); });

  document.addEventListener('click', function (e) {
    if (!isOpen()) return;
    var target = e.target;
    if (target.closest && target.closest('.nmchv-avatar-widget')) return; // клик по 3D-аватару обрабатывает он сам
    if (!panel.contains(target) && !(avatar && avatar.contains(target))) closePanel();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isOpen()) closePanel(true);
  });

  /* ---------- разделы ---------- */

  var tabs = Array.prototype.slice.call(panel.querySelectorAll('.ap-tab'));
  var sections = {};
  SECTIONS.forEach(function (id) { sections[id] = $('assistant-section-' + id); });
  var line = $('assistant-tab-line');

  function showSection(name) {
    if (SECTIONS.indexOf(name) === -1) name = 'home';
    state.section = name;
    tabs.forEach(function (tab) {
      var active = tab.dataset.section === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    SECTIONS.forEach(function (id) {
      var current = id === name;
      sections[id].hidden = !current;
      sections[id].classList.toggle('is-active', current);
    });
    if (line) line.style.setProperty('--ap-line', SECTIONS.indexOf(name) * 100 + '%');
    $('assistant-section-' + name).parentElement.scrollTop = 0;
    if (name === 'home') renderHome();
    if (name === 'notifications') openNotifications();
    if (name === 'support') loadSupport();
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener('click', function () { showSection(tab.dataset.section); });
    tab.addEventListener('keydown', function (e) {
      var next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : null;
      if (next === null) return;
      e.preventDefault();
      var target = tabs[(next + tabs.length) % tabs.length];
      target.focus();
      showSection(target.dataset.section);
    });
  });
  panel.addEventListener('click', function (e) {
    var go = e.target.closest && e.target.closest('[data-go]');
    if (go) showSection(go.dataset.go);
  });

  /* ---------- пользователь и приветствие ---------- */

  function firstName(full) {
    var name = String(full || '').trim();
    if (!name || name === 'Пользователь') return '';
    if (name.indexOf('@') !== -1) return name.split('@')[0];
    return name;
  }

  function renderHello() {
    var title = $('assistant-hello');
    var text = $('assistant-hello-text');
    var status = $('assistant-status');
    title.replaceChildren();
    if (state.signedIn && state.user) {
      var name = firstName(state.user.name);
      title.append(name ? 'Здравствуйте, ' : 'Здравствуйте!', name ? h('em', null, name) : null, name ? '!' : null);
      text.textContent = 'Здесь собраны уведомления, помощь и связь с поддержкой.';
      status.textContent = name || 'Формы nmchv';
    } else {
      title.textContent = 'Здравствуйте!';
      text.textContent = 'Войдите в аккаунт nmchv, чтобы видеть уведомления и писать в поддержку.';
      status.textContent = 'Формы nmchv';
    }
  }

  function refreshUser() {
    return accessToken().then(function (token) {
      state.signedIn = !!token;
      if (!token) { state.user = null; return null; }
      return typeof CFG.getUser === 'function' ? CFG.getUser() : null;
    }).then(function (user) {
      state.user = user || null;
      renderHello();
    }).catch(function () { renderHello(); });
  }

  /* ---------- уведомления ---------- */

  function setUnread(count) {
    if (badge) { badge.textContent = String(count); badge.hidden = count === 0; }
    if (avatar) avatar.classList.toggle('assistant-avatar--notify', count > 0);
    var widget = document.querySelector('.nmchv-avatar-widget');
    if (widget) widget.dataset.notify = String(count > 0);
    var tabCount = $('assistant-tab-count');
    if (tabCount) { tabCount.textContent = count > 9 ? '9+' : String(count); tabCount.hidden = count === 0; }
  }

  function unreadCount() {
    return (state.notes || []).filter(function (n) { return !n.read_at; }).length;
  }

  function loadNotes() {
    return rpc('assistant_notifications_list', {}).then(function (list) {
      state.notes = list || [];
      setUnread(unreadCount());
      return state.notes;
    });
  }

  function refreshBadge() {
    return accessToken().then(function (token) {
      if (!token) { state.notes = null; setUnread(0); return; }
      return loadNotes().then(function () {
        if (state.section === 'home' && isOpen()) renderHome();
        if (state.section === 'notifications' && isOpen()) renderNotes();
      });
    }).catch(function () { /* значок обновится при следующей попытке */ });
  }

  // Открыть уведомление: ссылка внутри окна (?assistant=…) переключает раздел, остальные — переход.
  function followLink(link) {
    var url = safeLink(link);
    if (!url) return;
    var target = url.searchParams.get('assistant');
    if (url.origin === window.location.origin && target && SECTIONS.indexOf(target) !== -1) {
      showSection(target);
      return;
    }
    window.location.href = url.href;
  }

  function noteNode(n, withDelete) {
    var unread = !n.read_at;
    var link = n.link && safeLink(n.link);
    var node = h('article', { class: 'ap-note' + (unread ? ' is-unread' : '') + (link ? ' is-link' : '') },
      h('div', { class: 'ap-note-title', text: n.title }),
      n.body ? h('div', { class: 'ap-note-body', text: n.body }) : null,
      h('div', { class: 'ap-note-time', text: when(n.created_at) }));
    if (link) {
      node.tabIndex = 0;
      node.setAttribute('role', 'link');
      node.addEventListener('click', function () { followLink(n.link); });
      node.addEventListener('keydown', function (e) { if (e.key === 'Enter') followLink(n.link); });
    }
    if (withDelete) {
      var del = h('button', { type: 'button', class: 'ap-note-del', 'aria-label': 'Удалить уведомление «' + n.title + '»', html: ICON_CLOSE });
      del.addEventListener('click', function (e) {
        e.stopPropagation();
        removeNotes([n.id], [node]);
      });
      node.append(del);
    }
    return node;
  }

  function renderHome() {
    var box = $('assistant-recent');
    box.replaceChildren();
    if (state.signedIn === false) { box.append(empty('Войдите, чтобы видеть уведомления.')); return; }
    if (state.notes === null) { box.append(empty('Загрузка…')); refreshBadge(); return; }
    var latest = state.notes.slice(0, 2);
    if (!latest.length) { box.append(empty('Новых уведомлений нет.')); return; }
    latest.forEach(function (n) { box.append(noteNode(n, false)); });
  }

  function renderNotes() {
    var list = $('assistant-notifications-list');
    var clear = $('assistant-clear');
    list.replaceChildren();
    if (state.signedIn === false) { clear.hidden = true; list.append(empty('Войдите, чтобы видеть уведомления.')); return; }
    if (state.notes === null) { clear.hidden = true; list.append(empty('Загрузка…')); return; }
    clear.hidden = state.notes.length === 0;
    if (!state.notes.length) { list.append(empty('Уведомлений нет.')); return; }
    state.notes.forEach(function (n) { list.append(noteNode(n, true)); });
  }

  // Раздел открыт — показываем всё и отмечаем непрочитанное прочитанным (точки остаются до следующего открытия).
  function openNotifications() {
    renderNotes();
    accessToken().then(function (token) {
      if (!token) { state.signedIn = false; renderNotes(); return; }
      return loadNotes().then(function () {
        renderNotes();
        var unread = state.notes.filter(function (n) { return !n.read_at; }).map(function (n) { return n.id; });
        if (!unread.length) return;
        return rpc('assistant_notifications_mark_read', { p_ids: unread }).then(function () {
          var now = new Date().toISOString();
          state.notes.forEach(function (n) { if (unread.indexOf(n.id) !== -1) n.read_at = now; });
          setUnread(0);
        });
      });
    }).catch(function () {
      $('assistant-notifications-list').replaceChildren(empty('Не удалось загрузить уведомления.'));
    });
  }

  function removeNotes(ids, nodes) {
    nodes.forEach(function (node) { node.classList.add('is-leaving'); });
    rpc('assistant_notifications_delete', { p_ids: ids }).then(function () {
      state.notes = (state.notes || []).filter(function (n) { return ids.indexOf(n.id) === -1; });
      setUnread(unreadCount());
      window.setTimeout(renderNotes, 280);
    }).catch(function () {
      nodes.forEach(function (node) { node.classList.remove('is-leaving'); });
      var list = $('assistant-notifications-list');
      list.prepend(h('p', { class: 'ap-result', 'data-type': 'error', role: 'alert', text: 'Не удалось удалить. Попробуйте ещё раз.' }));
    });
  }

  $('assistant-clear').addEventListener('click', function () {
    var ids = (state.notes || []).map(function (n) { return n.id; });
    if (!ids.length) return;
    if (!window.confirm('Удалить все уведомления (' + ids.length + ')?')) return;
    removeNotes(ids, Array.prototype.slice.call($('assistant-notifications-list').children));
  });

  /* ---------- поддержка ---------- */

  var supportView = $('assistant-support-view');
  var modes = $('assistant-support-modes');

  function loadSupport() {
    supportView.replaceChildren(empty('Загрузка…'));
    modes.hidden = true;
    accessToken().then(function (token) {
      if (!token) { supportView.replaceChildren(empty('Войдите в аккаунт, чтобы написать в поддержку.')); return; }
      return rpc('forms_support_get', {}).then(function (info) {
        state.support = info;
        modes.hidden = !info.is_admin;
        if (!info.is_admin) state.supportMode = 'write';
        renderSupport();
      });
    }).catch(function (err) {
      supportView.replaceChildren(empty(errorText(err)));
    });
  }

  function renderSupport() {
    Array.prototype.forEach.call(modes.querySelectorAll('button'), function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === state.supportMode));
    });
    if (state.supportMode === 'inbox') return renderInbox();
    if (state.supportMode === 'setup') return renderSetup();
    renderWrite();
  }

  modes.addEventListener('click', function (e) {
    var button = e.target.closest && e.target.closest('button[data-mode]');
    if (!button) return;
    state.supportMode = button.dataset.mode;
    state.supportSent = false;
    renderSupport();
  });

  function authorLine(info) {
    var author = info.author || {};
    return h('div', { class: 'ap-author' },
      h('span', { html: ICON_USER }),
      h('span', null,
        'Обращение придёт от вас автоматически',
        h('b', { text: [author.name, author.email].filter(Boolean).join(' · ') || 'Ваш аккаунт' })));
  }

  function renderWrite() {
    var info = state.support;
    if (!info) return;
    if (state.supportSent) {
      var again = h('button', { type: 'button', class: 'ap-ghost' }, 'Написать ещё');
      again.addEventListener('click', function () { state.supportSent = false; renderWrite(); });
      supportView.replaceChildren(h('div', { class: 'ap-done', role: 'status' },
        h('span', { html: ICON_OK }),
        h('h3', null, 'Обращение отправлено'),
        h('p', null, 'Мы получили ваше сообщение вместе с контактами из аккаунта и ответим по почте.'),
        again));
      return;
    }
    if (!info.form_id) {
      supportView.replaceChildren(
        empty(info.is_admin ? 'Форма поддержки не выбрана. Откройте вкладку «Форма» и закрепите свою анкету.' : 'Поддержка пока не настроена. Загляните сюда позже.'));
      return;
    }

    var questions = info.questions || [];
    var form = h('form', { class: 'ap-form', novalidate: true, autocomplete: 'off' });
    if (info.description) form.append(h('p', { class: 'ap-intro', text: info.description }));
    form.append(authorLine(info));

    questions.forEach(function (q, index) {
      var star = q.required ? h('i', { 'aria-hidden': 'true' }, ' *') : null;
      var box;
      var name = 'q' + index;
      if (q.type === 'single_choice' || q.type === 'multiple_choice') {
        var kind = q.type === 'single_choice' ? 'radio' : 'checkbox';
        box = h('fieldset', { class: 'ap-q', 'data-id': q.id, 'data-type': q.type }, h('legend', null, q.title, star));
        q.options.forEach(function (o) {
          box.append(h('label', { class: 'ap-opt' }, h('input', { type: kind, name: name, value: o.id }), h('span', { text: o.text })));
        });
      } else {
        var field = q.type === 'long_text'
          ? h('textarea', { class: 'ap-input', id: 'assistant-' + name, maxlength: 5000, rows: 4 })
          : h('input', { class: 'ap-input', id: 'assistant-' + name, type: 'text', maxlength: 5000 });
        box = h('div', { class: 'ap-q', 'data-id': q.id, 'data-type': q.type },
          h('label', { for: 'assistant-' + name }, q.title, star), field);
      }
      if (q.description) box.insertBefore(h('p', { class: 'ap-intro', text: q.description }), box.children[1] || null);
      form.append(box);
    });

    var submit = h('button', { type: 'submit', class: 'ap-submit' }, 'Отправить');
    var result = h('p', { class: 'ap-result', role: 'status', 'aria-live': 'polite' });
    form.append(submit, result);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var answers = {};
      var missing = 0;
      Array.prototype.forEach.call(form.querySelectorAll('.ap-q'), function (box) {
        var id = box.dataset.id;
        var value;
        if (box.dataset.type === 'single_choice' || box.dataset.type === 'multiple_choice') {
          var picked = Array.prototype.map.call(box.querySelectorAll('input:checked'), function (i) { return i.value; });
          if (picked.length) value = picked;
        } else {
          var text = box.querySelector('.ap-input').value.trim();
          if (text) value = text;
        }
        if (value !== undefined) answers[id] = value;
        var question = questions.filter(function (q) { return q.id === id; })[0];
        var bad = !!(question && question.required && value === undefined);
        box.classList.toggle('is-invalid', bad);
        if (bad) missing++;
      });
      if (missing) { result.dataset.type = 'error'; result.textContent = ERRORS.required_missing; return; }
      if (!Object.keys(answers).length) { result.dataset.type = 'error'; result.textContent = 'Напишите хотя бы одно сообщение.'; return; }

      submit.disabled = true;
      result.dataset.type = '';
      result.textContent = 'Отправляем…';
      rpc('forms_support_submit', { p_answers: answers }).then(function () {
        state.supportSent = true;
        renderWrite();
      }).catch(function (err) {
        submit.disabled = false;
        result.dataset.type = 'error';
        result.textContent = errorText(err);
      });
    });
    supportView.replaceChildren(form);
  }

  function renderInbox() {
    supportView.replaceChildren(empty('Загрузка…'));
    rpc('forms_support_inbox', {}).then(function (rows) {
      if (!rows.length) { supportView.replaceChildren(empty('Обращений пока нет.')); return; }
      supportView.replaceChildren.apply(supportView, rows.map(function (m) {
        var done = !!m.handled_at;
        var card = h('article', { class: 'ap-msg' + (done ? ' is-done' : '') },
          h('div', { class: 'ap-msg-head' },
            h('span', { class: 'ap-msg-who', text: m.name || m.username || 'Без имени' }),
            h('span', { class: 'ap-msg-time', text: when(m.created_at) })),
          h('p', { class: 'ap-msg-mail', text: [m.email, m.user_id ? 'id ' + m.user_id : ''].filter(Boolean).join(' · ') }));
        var list = h('dl');
        (m.items || []).forEach(function (item) {
          list.append(h('dt', { text: item.question }), h('dd', { text: item.answer }));
        });
        var toggleDone = h('button', { type: 'button', class: 'ap-ghost' }, done ? 'Вернуть в работу' : 'Отметить обработанным');
        toggleDone.addEventListener('click', function () {
          toggleDone.disabled = true;
          rpc('forms_support_mark', { p_id: m.id, p_done: !done }).then(renderInbox).catch(function () { toggleDone.disabled = false; });
        });
        card.append(list, h('div', { class: 'ap-msg-actions' }, toggleDone));
        return card;
      }));
    }).catch(function (err) { supportView.replaceChildren(empty(errorText(err))); });
  }

  function renderSetup() {
    var info = state.support;
    supportView.replaceChildren(empty('Загрузка…'));
    rpc('forms_live_my', {}).then(function (forms) {
      var own = (forms || []).filter(function (f) { return f.kind === 'form'; });
      var select = h('select', { class: 'ap-input', id: 'assistant-support-pick' }, h('option', { value: '' }, '— не закреплять —'));
      own.forEach(function (f) {
        var option = h('option', { value: f.id, text: f.title + (f.allow_anonymous ? ' (обратная связь)' : '') });
        if (f.id === info.form_id) option.selected = true;
        select.append(option);
      });
      var save = h('button', { type: 'button', class: 'ap-submit' }, 'Сохранить');
      var result = h('p', { class: 'ap-result', role: 'status', 'aria-live': 'polite' });
      save.addEventListener('click', function () {
        save.disabled = true;
        rpc('forms_support_set', { p_form: select.value || null }).then(function () {
          info.form_id = select.value || null;
          result.dataset.type = 'success';
          result.textContent = select.value ? 'Форма закреплена: пользователи увидят её в разделе «Поддержка».' : 'Закрепление снято.';
          save.disabled = false;
        }).catch(function (err) {
          result.dataset.type = 'error';
          result.textContent = errorText(err);
          save.disabled = false;
        });
      });
      supportView.replaceChildren(
        h('p', { class: 'ap-intro' }, 'Эта форма показывается всем пользователям в разделе «Поддержка». Имя и почту автора сервис добавляет сам. Подойдёт любая ваша анкета; создайте её на странице «Мои формы».'),
        h('div', { class: 'ap-q' }, h('label', { for: 'assistant-support-pick' }, 'Форма поддержки'), select),
        save, result);
      if (!own.length) result.textContent = 'У вас пока нет анкет. Создайте анкету, затем вернитесь сюда.';
    }).catch(function (err) { supportView.replaceChildren(empty(errorText(err))); });
  }

  /* ---------- запуск ---------- */

  window.addEventListener('assistant:refresh', function () {
    state.support = null;
    state.supportSent = false;
    refreshUser();
    refreshBadge();
  });

  renderHello();
  refreshBadge();
  refreshUser();

  // переход по ссылке уведомления: /?assistant=support открывает окно сразу на нужном разделе
  try {
    var params = new URLSearchParams(window.location.search);
    var wanted = params.get('assistant');
    if (wanted && SECTIONS.indexOf(wanted) !== -1) {
      params.delete('assistant');
      var query = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (query ? '?' + query : '') + window.location.hash);
      window.setTimeout(function () { openPanel(wanted); }, 600);
    }
  } catch (e) { /* адрес не обязателен */ }
})();
