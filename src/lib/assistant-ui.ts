// nmchv Assistant — клиентская логика интерфейса.
import { loadNotifications, markNotificationsRead, unreadCount, loadStats, loadInstructions, createSupportTicket, contextHelpFor } from './assistant';

const avatar = document.getElementById('assistant-avatar');
const panel = document.getElementById('assistant-panel');
const badge = document.getElementById('assistant-badge');
const closeBtn = document.querySelector<HTMLElement>('.assistant-panel-close');
const navItems = Array.from(document.querySelectorAll<HTMLElement>('.assistant-nav-item'));
const sections = Array.from(document.querySelectorAll<HTMLElement>('.assistant-section'));
const quickBtns = Array.from(document.querySelectorAll<HTMLElement>('.assistant-quick-btn'));
const greeting = document.getElementById('assistant-greeting');

function openPanel() {
  if (panel) { panel.hidden = false; panel.classList.add('assistant-panel--open'); }
  if (avatar) avatar.setAttribute('aria-expanded', 'true');
}
function closePanel() {
  if (panel) { panel.hidden = true; panel.classList.remove('assistant-panel--open'); }
  if (avatar) avatar.setAttribute('aria-expanded', 'false');
}

if (avatar) {
  avatar.addEventListener('click', () => {
    if (panel && !panel.hidden && panel.classList.contains('assistant-panel--open')) closePanel();
    else openPanel();
  });
}
if (closeBtn) {
  closeBtn.addEventListener('click', closePanel);
}

document.addEventListener('click', (e) => {
  if (!panel || panel.hidden) return;
  const target = e.target as Node;
  if (!panel.contains(target) && !avatar?.contains(target)) {
    closePanel();
  }
});

window.addEventListener('assistant:closed', closePanel);

// ---------- Навигация ----------

function showSection(name: string) {
  navItems.forEach((item) => {
    const isActive = item.dataset.section === name;
    item.classList.toggle('assistant-nav-item--active', isActive);
    item.setAttribute('aria-selected', String(isActive));
  });
  sections.forEach((sec) => {
    sec.hidden = sec.id !== `assistant-section-${name}`;
  });
  if (name === 'notifications') loadNotificationsSection();
  if (name === 'surveys') loadStatsSection();
  if (name === 'help') loadHelpSection();
}

navItems.forEach((item) => {
  item.addEventListener('click', () => showSection(item.dataset.section ?? 'home'));
});

quickBtns.forEach((btn) => {
  btn.addEventListener('click', () => showSection(btn.dataset.action ?? 'home'));
});

// ---------- Приветствие (контекстная помощь) ----------

function setGreeting() {
  const path = window.location.pathname;
  const help = contextHelpFor(path);
  if (greeting && help) {
    greeting.innerHTML = `<strong>${help.title}.</strong> ${help.text}`;
  } else if (greeting) {
    greeting.textContent = 'Работайте с анкетами и результатами. Чем могу помочь?';
  }
}

setGreeting();

// ---------- Утилиты ----------

function escapeHtml(text: string) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function createEmpty(text: string) {
  const el = document.createElement('div');
  el.className = 'assistant-empty';
  el.textContent = text;
  return el;
}

// ---------- Уведомления ----------

async function loadNotificationsSection() {
  const list = document.getElementById('assistant-notifications-list');
  if (!list) return;
  try {
    const notifications = await loadNotifications();
    list.replaceChildren();
    if (notifications.length === 0) {
      list.appendChild(createEmpty('Уведомлений нет.'));
      refreshBadge();
      return;
    }
    const unreadIds: string[] = [];
    for (const n of notifications) {
      const unread = !n.read_at;
      if (unread) unreadIds.push(n.id);
      const item = document.createElement('div');
      item.className = `assistant-notification-item ${unread ? 'assistant-notification--unread' : ''}`;
      item.innerHTML = `
        <div class="assistant-notification-title">${escapeHtml(n.title)}</div>
        ${n.body ? `<div class="assistant-notification-body">${escapeHtml(n.body)}</div>` : ''}
        <div class="assistant-notification-meta">
          <span>${new Date(n.created_at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
          ${unread ? '<span class="assistant-notification-dot"></span>' : ''}
        </div>
      `;
      if (n.link) {
        item.style.cursor = 'pointer';
        item.addEventListener('click', () => { window.location.href = n.link; });
      }
      list.appendChild(item);
    }
    await markNotificationsRead(unreadIds);
    refreshBadge();
  } catch {
    list.replaceChildren(createEmpty('Не удалось загрузить уведомления.'));
  }
}

async function refreshBadge() {
  if (!badge) return;
  try {
    const notifications = await loadNotifications();
    const count = unreadCount(notifications);
    badge.textContent = String(count);
    badge.hidden = count === 0;
    if (avatar && count > 0) avatar.classList.add('assistant-avatar--notify');
  } catch {
    badge.hidden = true;
  }
}

refreshBadge();

// ---------- Статистика ----------

async function loadStatsSection() {
  const grid = document.getElementById('assistant-stats-grid');
  if (!grid) return;
  try {
    const stats = await loadStats();
    grid.replaceChildren();
    grid.appendChild(statCard('Всего анкет', stats.total_forms));
    grid.appendChild(statCard('Опубликовано', stats.published_forms));
    grid.appendChild(statCard('Черновиков', stats.draft_forms));
    grid.appendChild(statCard('Ответов всего', stats.total_responses));
    grid.appendChild(statCard('С новыми ответами', stats.forms_with_recent_responses));
    if (stats.forms_needing_attention.length) {
      const attention = document.createElement('div');
      attention.className = 'assistant-attention';
      attention.innerHTML = `<strong>Требуют внимания:</strong><ul>${stats.forms_needing_attention.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`;
      grid.appendChild(attention);
    }
  } catch {
    grid.replaceChildren(createEmpty('Не удалось загрузить статистику.'));
  }
}

function statCard(label: string, value: number | string) {
  const card = document.createElement('div');
  card.className = 'assistant-stat-card';
  card.innerHTML = `<div class="assistant-stat-value">${value}</div><div class="assistant-stat-label">${label}</div>`;
  return card;
}

// ---------- Инструкции ----------

async function loadHelpSection() {
  const list = document.getElementById('assistant-help-list');
  if (!list) return;
  try {
    const instructions = await loadInstructions();
    list.replaceChildren();
    if (instructions.length === 0) {
      list.appendChild(createEmpty('Инструкции пока не добавлены.'));
      return;
    }
    for (const ins of instructions) {
      const item = document.createElement('div');
      item.className = 'assistant-instruction-item';
      item.innerHTML = `
        <div class="assistant-instruction-category">${escapeHtml(ins.category)}</div>
        <div class="assistant-instruction-title">${escapeHtml(ins.title)}</div>
        <div class="assistant-instruction-content">${escapeHtml(ins.content)}</div>
      `;
      list.appendChild(item);
    }
  } catch {
    list.replaceChildren(createEmpty('Не удалось загрузить инструкции.'));
  }
}

// ---------- Поддержка ----------

const supportFormEl = document.getElementById('assistant-support-form');
const formStatus = document.getElementById('assistant-form-status');
if (supportFormEl instanceof HTMLFormElement) {
  supportFormEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const formData = new FormData(supportFormEl);
    const category = String(formData.get('category') ?? '');
    const title = String(formData.get('title') ?? '');
    const description = String(formData.get('description') ?? '');
    const formId = String(formData.get('form_id') || '');
    formStatus.textContent = 'Отправляем…';
    try {
      await createSupportTicket({ category, title, description, form_id: formId || null });
      formStatus.textContent = 'Обращение отправлено. Мы ответим вам в ближайшее время.';
      supportFormEl.reset();
    } catch (err: any) {
      formStatus.textContent = err?.message || 'Не удалось отправить обращение.';
    }
  });
}
