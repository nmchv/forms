// nmchv Assistant — клиентская логика интерфейса (самодостаточный JS).
(function () {
  // Настройки приходят со страницы (src/components/EcosystemScripts.astro), в коде ключей и адресов нет.
  var CFG = window.NMCHV_FORMS_CONFIG || {};
  var SUPABASE_URL = CFG.supabaseUrl || '';
  var SUPABASE_ANON_KEY = CFG.supabaseAnonKey || '';
  var STORAGE_KEY = CFG.storageKey || 'nmchv-forms-auth';
  var AVATAR_ID = 'assistant-avatar';
  var PANEL_ID = 'assistant-panel';
  var BADGE_ID = 'assistant-badge';

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    console.warn('[nmchv Assistant] Supabase URL или ANON_KEY не заданы. Проверьте PUBLIC_SUPABASE_URL / PUBLIC_SUPABASE_ANON_KEY.');
  }

  // Токен берём у supabase-js (он обновляет сессию); запасной вариант — сохранённая сессия, если срок не истёк.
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

  // Ссылки из уведомлений: только внутри сайта или https; иначе javascript:/data: можно было бы подсунуть.
  function safeLink(link) {
    try {
      var url = new URL(String(link), window.location.origin);
      if (url.origin === window.location.origin || url.protocol === 'https:') return url.href;
    } catch (e) { /* некорректная ссылка */ }
    return null;
  }

  function supabaseRpc(functionName, params) {
    return accessToken().then(function (token) {
      return fetch(SUPABASE_URL + '/rest/v1/rpc/' + functionName, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: 'Bearer ' + (token || SUPABASE_ANON_KEY),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params || {}),
      });
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error(t || r.statusText); });
      return r.json();
    }).catch(function (err) {
      console.error('[nmchv Assistant] RPC ' + functionName + ' ошибка:', err);
      throw err;
    });
  }

  function escapeHtml(text) {
    var div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function createEmpty(text) {
    var el = document.createElement('div');
    el.className = 'assistant-empty';
    el.textContent = text;
    return el;
  }

  function statCard(label, value) {
    var card = document.createElement('div');
    card.className = 'assistant-stat-card';
    card.innerHTML = '<div class="assistant-stat-value">' + value + '</div><div class="assistant-stat-label">' + escapeHtml(label) + '</div>';
    return card;
  }

  var avatar = document.getElementById(AVATAR_ID);
  var panel = document.getElementById(PANEL_ID);
  var badge = document.getElementById(BADGE_ID);
  var closeBtn = document.querySelector('.assistant-panel-close');
  var navItems = Array.from(document.querySelectorAll('.assistant-nav-item'));
  var sections = Array.from(document.querySelectorAll('.assistant-section'));
  var quickBtns = Array.from(document.querySelectorAll('.assistant-quick-btn'));
  var greeting = document.getElementById('assistant-greeting');

  function openPanel() {
    if (panel) { panel.hidden = false; panel.classList.add('assistant-panel--open'); }
    if (avatar) avatar.setAttribute('aria-expanded', 'true');
  }
  function closePanel() {
    if (panel) { panel.hidden = true; panel.classList.remove('assistant-panel--open'); }
    if (avatar) avatar.setAttribute('aria-expanded', 'false');
  }

  function togglePanel() {
    if (panel && !panel.hidden && panel.classList.contains('assistant-panel--open')) closePanel();
    else openPanel();
  }

  window.addEventListener('assistant:toggle', togglePanel);

  if (avatar) {
    avatar.addEventListener('click', togglePanel);
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', closePanel);
  }

  document.addEventListener('click', function (e) {
    if (!panel || panel.hidden) return;
    var target = e.target;
    // клик по 3D-аватару не считается кликом «мимо», иначе панель сразу закроется
    if (target.closest && target.closest('.nmchv-avatar-widget')) return;
    if (!panel.contains(target) && !avatar?.contains(target)) {
      closePanel();
    }
  });

  window.addEventListener('assistant:closed', closePanel);

  // ---------- Навигация ----------

  function showSection(name) {
    navItems.forEach(function (item) {
      var isActive = item.dataset.section === name;
      item.classList.toggle('assistant-nav-item--active', isActive);
      item.setAttribute('aria-selected', String(isActive));
    });
    sections.forEach(function (sec) {
      var isCurrent = sec.id === 'assistant-section-' + name;
      sec.hidden = !isCurrent;
      sec.classList.toggle('assistant-section--active', isCurrent);
    });
    if (name === 'notifications') loadNotificationsSection();
    if (name === 'surveys') loadStatsSection();
    if (name === 'help') loadHelpSection();
  }

  navItems.forEach(function (item) {
    item.addEventListener('click', function () { showSection(item.dataset.section || 'home'); });
  });

  quickBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { showSection(btn.dataset.action || 'home'); });
  });

  // ---------- Контекстная помощь ----------

  var CONTEXT_HELP = {
    '/': { title: 'Знакомство с Forms', text: 'Создавайте анкеты и опросы, собирайте ответы учащихся и родителей в одном месте.' },
    '/my': { title: 'Мои анкеты', text: 'Здесь собраны все ваши анкеты: черновики, опубликованные и архивные.' },
    '/forms': { title: 'Создание анкеты', text: 'Добавьте вопросы, укажите обязательные поля и настройте срок приёма ответов.' },
    '/f': { title: 'Редактор анкеты', text: 'Размещайте вопросы логически: от простого к сложному.' },
    '/results': { title: 'Результаты опроса', text: 'Просматривайте ответы, изучайте статистику и экспортируйте данные.' },
  };

  function setGreeting() {
    var path = window.location.pathname;
    var help = null;
    for (var k in CONTEXT_HELP) {
      if (path === k || path.startsWith(k + '/')) { help = CONTEXT_HELP[k]; break; }
    }
    if (greeting && help) {
      greeting.innerHTML = '<strong>' + escapeHtml(help.title) + '.</strong> ' + escapeHtml(help.text);
    } else if (greeting) {
      greeting.textContent = 'Работайте с анкетами и результатами. Чем могу помочь?';
    }
  }

  setGreeting();

  // ---------- Уведомления ----------

  function setUnread(count) {
    badge.textContent = String(count);
    badge.hidden = count === 0;
    if (avatar) avatar.classList.toggle('assistant-avatar--notify', count > 0);
    // точка на 3D-аватаре
    var widget = document.querySelector('.nmchv-avatar-widget');
    if (widget) widget.dataset.notify = String(count > 0);
  }

  function refreshBadge() {
    if (!badge) return;
    accessToken().then(function (token) {
      if (!token) { setUnread(0); return null; }
      return supabaseRpc('assistant_notifications_list', {}).then(function (notifications) {
        var count = (notifications || []).filter(function (n) { return !n.read_at; }).length;
        setUnread(count);
      });
    }).catch(function () { setUnread(0); });
  }

  function loadNotificationsSection() {
    var list = document.getElementById('assistant-notifications-list');
    if (!list) return;
    supabaseRpc('assistant_notifications_list', {}).then(function (notifications) {
      list.replaceChildren();
      if (!(notifications && notifications.length)) {
        list.appendChild(createEmpty('Уведомлений нет.'));
        refreshBadge();
        return;
      }
      var unreadIds = [];
      notifications.forEach(function (n) {
        var unread = !n.read_at;
        if (unread) unreadIds.push(n.id);
        var item = document.createElement('div');
        item.className = 'assistant-notification-item ' + (unread ? 'assistant-notification--unread' : '');
        var html = '<div class="assistant-notification-title">' + escapeHtml(n.title) + '</div>';
        if (n.body) html += '<div class="assistant-notification-body">' + escapeHtml(n.body) + '</div>';
        html += '<div class="assistant-notification-meta"><span>' + new Date(n.created_at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + '</span>';
        if (unread) html += '<span class="assistant-notification-dot"></span>';
        html += '</div>';
        item.innerHTML = html;
        var target = n.link ? safeLink(n.link) : null;
        if (target) {
          item.style.cursor = 'pointer';
          item.addEventListener('click', function () { window.location.href = target; });
        }
        list.appendChild(item);
      });
      if (unreadIds.length) {
        supabaseRpc('assistant_notifications_mark_read', { p_ids: unreadIds }).then(function () { refreshBadge(); });
      } else {
        refreshBadge();
      }
    }).catch(function () {
      list.replaceChildren(createEmpty('Не удалось загрузить уведомления.'));
    });
  }

  // ---------- Статистика ----------

  function loadStatsSection() {
    var grid = document.getElementById('assistant-stats-grid');
    if (!grid) return;
    supabaseRpc('forms_live_my', {}).then(function (forms) {
      forms = forms || [];
      var now = new Date();
      var recentDays = 7;
      var published = forms.filter(function (f) { return !f.is_closed; });
      var drafts = forms.filter(function (f) { return f.is_closed; });
      var totalResponses = forms.reduce(function (sum, f) { return sum + Number(f.responses || 0); }, 0);
      var withRecent = forms.filter(function (f) {
        var created = new Date(f.created_at);
        return now.getTime() - created.getTime() <= recentDays * 86400000 && Number(f.responses || 0) > 0;
      });
      var needingAttention = forms.filter(function (f) { return !f.is_closed && Number(f.responses || 0) === 0; }).map(function (f) { return f.title; });

      grid.replaceChildren();
      grid.appendChild(statCard('Всего анкет', forms.length));
      grid.appendChild(statCard('Опубликовано', published.length));
      grid.appendChild(statCard('Черновиков', drafts.length));
      grid.appendChild(statCard('Ответов всего', totalResponses));
      grid.appendChild(statCard('С новыми ответами', withRecent.length));
      if (needingAttention.length) {
        var attention = document.createElement('div');
        attention.className = 'assistant-attention';
        attention.innerHTML = '<strong>Требуют внимания:</strong><ul>' + needingAttention.map(function (t) { return '<li>' + escapeHtml(t) + '</li>'; }).join('') + '</ul>';
        grid.appendChild(attention);
      }
    }).catch(function () {
      grid.replaceChildren(createEmpty('Не удалось загрузить статистику.'));
    });
  }

  // ---------- Инструкции ----------

  function loadHelpSection() {
    var list = document.getElementById('assistant-help-list');
    if (!list) return;
    supabaseRpc('assistant_instructions_list', {}).then(function (instructions) {
      list.replaceChildren();
      if (!(instructions && instructions.length)) {
        list.appendChild(createEmpty('Инструкции пока не добавлены.'));
        return;
      }
      instructions.forEach(function (ins) {
        var item = document.createElement('div');
        item.className = 'assistant-instruction-item';
        item.innerHTML = '<div class="assistant-instruction-category">' + escapeHtml(ins.category) + '</div><div class="assistant-instruction-title">' + escapeHtml(ins.title) + '</div><div class="assistant-instruction-content">' + escapeHtml(ins.content) + '</div>';
        list.appendChild(item);
      });
    }).catch(function () {
      list.replaceChildren(createEmpty('Не удалось загрузить инструкции.'));
    });
  }

  // ---------- Поддержка ----------

  var supportFormEl = document.getElementById('assistant-support-form');
  var formStatus = document.getElementById('assistant-form-status');
  if (supportFormEl && supportFormEl.tagName === 'FORM') {
    supportFormEl.addEventListener('submit', function (e) {
      e.preventDefault();
      var formData = new FormData(supportFormEl);
      var category = formData.get('category') || '';
      var title = formData.get('title') || '';
      var description = formData.get('description') || '';
      var formId = formData.get('form_id') || '';
      formStatus.textContent = 'Отправляем…';
      supabaseRpc('assistant_support_create', {
        p_category: category,
        p_title: title,
        p_description: description,
        p_form_id: formId || null,
      }).then(function () {
        formStatus.textContent = 'Обращение отправлено. Мы ответим вам в ближайшее время.';
        supportFormEl.reset();
      }).catch(function (err) {
        formStatus.textContent = err && err.message ? err.message : 'Не удалось отправить обращение.';
      });
    });
  }

  window.addEventListener('assistant:refresh', refreshBadge);

  refreshBadge();
})();
