// Цифровой помощник учителя — клиентский API (Supabase RPC).
import { supabase } from './supabase';

export interface AssistantNotification {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

export interface AssistantInstruction {
  id: string;
  category: string;
  title: string;
  content: string;
  sort_order: number;
}

export interface SupportTicketInput {
  category: string;
  title: string;
  description: string;
  form_id: string | null;
}

export interface SupportTicket {
  id: string;
  user_id: string;
  category: string;
  title: string;
  description: string;
  form_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface AssistantStats {
  total_forms: number;
  published_forms: number;
  draft_forms: number;
  total_responses: number;
  forms_with_recent_responses: number;
  forms_needing_attention: string[];
}

async function requireSession() {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error || !session?.user) throw new Error('auth_required');
  return session.user.id;
}

export async function loadNotifications(): Promise<AssistantNotification[]> {
  await requireSession();
  const { data, error } = await supabase.rpc('assistant_notifications_list');
  if (error) throw error;
  return (data ?? []) as AssistantNotification[];
}

export async function markNotificationsRead(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await requireSession();
  const { error } = await supabase.rpc('assistant_notifications_mark_read', { p_ids: ids });
  if (error) throw error;
}

export function unreadCount(notifications: AssistantNotification[]): number {
  return notifications.filter((n) => !n.read_at).length;
}

export async function loadInstructions(): Promise<AssistantInstruction[]> {
  await requireSession();
  const { data, error } = await supabase.rpc('assistant_instructions_list');
  if (error) throw error;
  return (data ?? []) as AssistantInstruction[];
}

export async function createSupportTicket(input: SupportTicketInput): Promise<string> {
  await requireSession();
  const { data, error } = await supabase.rpc('assistant_support_create', {
    p_category: input.category,
    p_title: input.title,
    p_description: input.description,
    p_form_id: input.form_id,
  });
  if (error) throw error;
  return data as string;
}

export async function loadStats(): Promise<AssistantStats> {
  await requireSession();
  const { data, error } = await supabase.rpc('forms_live_my');
  if (error) throw error;
  const forms = (data ?? []) as Array<{
    form_id: string;
    title: string;
    kind: string;
    is_closed: boolean;
    responses: number;
    created_at: string;
    closes_at: string | null;
  }>;

  const now = new Date();
  const recentDays = 7;

  const published = forms.filter((f) => !f.is_closed);
  const drafts = forms.filter((f) => f.is_closed);
  const totalResponses = forms.reduce((sum, f) => sum + Number(f.responses || 0), 0);
  const withRecent = forms.filter((f) => {
    const created = new Date(f.created_at);
    return now.getTime() - created.getTime() <= recentDays * 86400000 && Number(f.responses || 0) > 0;
  });
  const needingAttention = forms
    .filter((f) => !f.is_closed && Number(f.responses || 0) === 0)
    .map((f) => f.title);

  return {
    total_forms: forms.length,
    published_forms: published.length,
    draft_forms: drafts.length,
    total_responses: totalResponses,
    forms_with_recent_responses: withRecent.length,
    forms_needing_attention: needingAttention,
  };
}

// Контекстная помощь: подсказки по текущей странице.
export const CONTEXT_HELP: Record<string, { title: string; text: string }> = {
  '/': {
    title: 'Знакомство с Forms',
    text: 'Создавайте анкеты и опросы, собирайте ответы учащихся и родителей в одном месте.',
  },
  '/my': {
    title: 'Мои анкеты',
    text: 'Здесь собраны все ваши анкеты: черновики, опубликованные и архивные. Откройте любую, чтобы просмотреть результаты.',
  },
  '/forms': {
    title: 'Создание анкеты',
    text: 'Добавьте вопросы, укажите обязательные поля и настройте срок приёма ответов.',
  },
  '/f': {
    title: 'Редактор анкеты',
    text: 'Размещайте вопросы логически: от простого к сложному. Используйте подходящие типы вопросов для каждого ответа.',
  },
  '/results': {
    title: 'Результаты опроса',
    text: 'Просматривайте ответы, изучайте статистику и экспортируйте данные для дальнейшего анализа.',
  },
};

export function contextHelpFor(path: string) {
  const key = Object.keys(CONTEXT_HELP).find((k) => path === k || path.startsWith(k + '/'));
  return key ? CONTEXT_HELP[key] : null;
}

// Готовые методические сценарии анкетирования (статические, на первом этапе).
export const SURVEY_SCENARIOS: Array<{ id: string; title: string; description: string; questions: string[] }> = [
  {
    id: 'feedback-lesson',
    title: 'Обратная связь после урока',
    description: 'Узнайте, что понравилось учащимся, и что стоит улучшить.',
    questions: [
      'Что из пройденного материала было самым интересным?',
      'Что было непонятно и требует повторного объяснения?',
      'Оцените темп урока от 1 до 5.',
      'Есть ли предложения по улучшению урока?',
    ],
  },
  {
    id: 'knowledge-diagnostic',
    title: 'Диагностика знаний учащихся',
    description: 'Проверьте уровень подготовки класса перед началом новой темы.',
    questions: [
      'Знаете ли вы термин «…»?',
      'Разберите пример: …',
      'Выберите правильный вариант ответа.',
      'Поясните свой ответ своими словами.',
    ],
  },
  {
    id: 'entry-survey',
    title: 'Входное анкетирование',
    description: 'Узнайте интересы и начальный уровень учащихся в начале учебного года.',
    questions: [
      'Какие предметы вам нравятся больше всего?',
      'Есть ли у вас хобби, связанные с этим предметом?',
      'Какую цель вы ставите перед собой на этот год?',
    ],
  },
  {
    id: 'final-survey',
    title: 'Итоговое анкетирование',
    description: 'Оцените успеваемость и удовлетворённость обучением в конце периода.',
    questions: [
      'Что вы узнали нового за этот период?',
      'Что было сложнее всего?',
      'Оцените общий прогресс от 1 до 5.',
    ],
  },
  {
    id: 'interests-survey',
    title: 'Опрос об интересах учащихся',
    description: 'Узнайте, чем интересуются учащиеся вне школы.',
    questions: [
      'Какие дополнительные занятия вы бы хотели посещать?',
      'Какие темы вы хотите изучать глубже?',
      'Предпочитаете работу в команде или индивидуальную?',
    ],
  },
  {
    id: 'parents-survey',
    title: 'Анкета для родителей',
    description: 'Собержите обратную связь от родителей об учебном процессе.',
    questions: [
      'Удовлетворены ли вы успеваемостью ребёнка?',
      'Нужна ли дополнительная консультация с учителем?',
      'Какие пожелания по учебному процессу?',
    ],
  },
  {
    id: 'sociological-survey',
    title: 'Социологический опрос',
    description: 'Исследуйте мнение учащихся по актуальным социальным темам.',
    questions: [
      'Как вы оцениваете школьную атмосферу?',
      'Что бы вы изменили в школе?',
      'Готовы ли вы участвовать в школьных инициативах?',
    ],
  },
  {
    id: 'reflection-lesson',
    title: 'Рефлексия после учебного занятия',
    description: 'Помогите учащимся осмыслить пройденный материал.',
    questions: [
      'Что вы запомнили больше всего?',
      'Что вызвало затруднения?',
      'Как вы будете применять полученные знания?',
    ],
  },
];
