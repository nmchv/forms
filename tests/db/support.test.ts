import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDb, createUser, formPayload, newId, session } from './helpers';

let db: PGlite;
let admin: string, teacher: string, student: string, other: string;
let supportForm: string, adminTest: string, teacherForm: string;
let questions: { id: string; type: string; options: { id: string; text: string }[] }[];

const supportPayload = () => formPayload('form', {
  title: 'Обращение в поддержку',
  questions: [
    { type: 'single_choice', title: 'О чём обращение?', description: '', required: true, points: 1, accepted: [],
      options: [{ text: 'Ошибка' }, { text: 'Вопрос' }, { text: 'Идея' }] },
    { type: 'long_text', title: 'Опишите ситуацию', description: '', required: true, points: 1, options: [], accepted: [] },
    { type: 'multiple_choice', title: 'Что затронуло?', description: '', required: false, points: 1, accepted: [],
      options: [{ text: 'Формы' }, { text: 'Результаты' }] },
  ],
});

beforeAll(async () => {
  db = await createDb();
  admin = await createUser(db, { superAdmin: true, email: 'admin@example.test' });
  teacher = await createUser(db, { role: 'teacher' });
  student = await createUser(db, { role: 'student', email: 'student@example.test' });
  other = await createUser(db, { role: 'student' });
  supportForm = await session(db, { uid: admin }).rpc('forms_live_create', supportPayload());
  adminTest = await session(db, { uid: admin }).rpc('forms_live_create', formPayload('test'));
  teacherForm = await session(db, { uid: teacher }).rpc('forms_live_create', supportPayload());
});

const answersFor = (text: string, option = 0) => ({
  [questions[0].id]: [questions[0].options[option].id],
  [questions[1].id]: text,
});

describe('уведомления: удаление', () => {
  it('пользователь удаляет только свои уведомления', async () => {
    await db.query("INSERT INTO public.assistant_notifications (user_id, title) VALUES ($1, 'a'), ($1, 'b'), ($2, 'чужое')", [student, other]);
    const mine = await session(db, { uid: student }).rpc('assistant_notifications_list');
    expect(mine).toHaveLength(2);
    const foreign = (await db.query<{ id: string }>('SELECT id FROM public.assistant_notifications WHERE user_id = $1', [other])).rows[0].id;

    expect(await session(db, { uid: student }).rpc('assistant_notifications_delete', [foreign])).toBe(0);
    expect(await session(db, { uid: student }).rpc('assistant_notifications_delete', [mine[0].id])).toBe(1);
    expect(await session(db, { uid: student }).rpc('assistant_notifications_list')).toHaveLength(1);
    expect(await session(db, { uid: other }).rpc('assistant_notifications_list')).toHaveLength(1);
    expect(await session(db, { uid: student }).rpc('assistant_notifications_delete', [])).toBe(0);
  });

  it('аноним удалять не может', async () => {
    await expect(session(db, 'anon').rpc('assistant_notifications_delete', [newId()])).rejects.toThrow(/permission denied/);
  });
});

describe('форма поддержки', () => {
  it('пока форма не закреплена, окно получает form_id = null', async () => {
    const info = await session(db, { uid: student }).rpc('forms_support_get');
    expect(info.form_id).toBeNull();
    await expect(session(db, { uid: student }).rpc('forms_support_submit', {})).rejects.toThrow(/support_unavailable/);
  });

  it('закрепить может только суперадмин и только свою анкету', async () => {
    for (const uid of [teacher, student]) {
      await expect(session(db, { uid }).rpc('forms_support_set', supportForm)).rejects.toThrow(/forbidden/);
    }
    await expect(session(db, 'anon').rpc('forms_support_set', supportForm)).rejects.toThrow(/permission denied/);
    await expect(session(db, { uid: admin }).rpc('forms_support_set', teacherForm)).rejects.toThrow(/not_found/);
    await expect(session(db, { uid: admin }).rpc('forms_support_set', adminTest)).rejects.toThrow(/invalid_data/);
    await expect(session(db, { uid: admin }).rpc('forms_support_set', newId())).rejects.toThrow(/not_found/);
    await session(db, { uid: admin }).rpc('forms_support_set', supportForm);
  });

  it('окно получает вопросы и данные автора', async () => {
    const info = await session(db, { uid: student }).rpc('forms_support_get');
    expect(info.form_id).toBe(supportForm);
    expect(info.is_admin).toBe(false);
    expect(info.author.email).toBe('student@example.test');
    expect(info.questions).toHaveLength(3);
    expect(info.questions[0].options).toHaveLength(3);
    expect((await session(db, { uid: admin }).rpc('forms_support_get')).is_admin).toBe(true);
    questions = info.questions;
  });

  it('обращение сохраняется с автором, которого подставляет сервер', async () => {
    const id = await session(db, { uid: student }).rpc('forms_support_submit', answersFor('Не открывается тест', 1));
    expect(id).toBeTruthy();

    const inbox = await session(db, { uid: admin }).rpc('forms_support_inbox');
    expect(inbox).toHaveLength(1);
    expect(inbox[0].user_id).toBe(student);
    expect(inbox[0].email).toBe('student@example.test');
    expect(inbox[0].form_title).toBe('Обращение в поддержку');
    expect(inbox[0].items).toEqual([
      { question: 'О чём обращение?', answer: 'Вопрос' },
      { question: 'Опишите ситуацию', answer: 'Не открывается тест' },
    ]);
    expect(inbox[0].handled_at).toBeNull();
  });

  it('суперадмин получает уведомление со ссылкой на обращения', async () => {
    const notes = await session(db, { uid: admin }).rpc('assistant_notifications_list');
    expect(notes).toHaveLength(1);
    expect(notes[0].link).toBe('/?assistant=support');
    expect(notes[0].title).toMatch(/обращение/i);
  });

  it('несколько вариантов в multiple_choice читаются по названиям', async () => {
    await session(db, { uid: other }).rpc('forms_support_submit', {
      ...answersFor('Две проблемы'), [questions[2].id]: questions[2].options.map((o) => o.id),
    });
    const inbox = await session(db, { uid: admin }).rpc('forms_support_inbox');
    const mine = inbox.find((m: any) => m.user_id === other);
    expect(mine.items[2]).toEqual({ question: 'Что затронуло?', answer: 'Формы, Результаты' });
  });

  it('обязательные вопросы и пустые ответы не принимаются', async () => {
    await expect(session(db, { uid: student }).rpc('forms_support_submit', {})).rejects.toThrow(/invalid_data/);
    await expect(session(db, { uid: student }).rpc('forms_support_submit', { [questions[1].id]: 'только текст' })).rejects.toThrow(/required_missing/);
    await expect(session(db, { uid: student }).rpc('forms_support_submit', { [newId()]: 'чужой вопрос' })).rejects.toThrow(/invalid_data/);
  });

  it('подставить чужого автора нельзя: лишние поля игнорируются', async () => {
    const fake = { ...answersFor('Подделка'), user_id: admin, email: 'boss@example.test' };
    await session(db, { uid: teacher }).rpc('forms_support_submit', fake);
    const inbox = await session(db, { uid: admin }).rpc('forms_support_inbox');
    const sent = inbox.find((m: any) => m.items.some((i: any) => i.answer === 'Подделка'));
    expect(sent.user_id).toBe(teacher);
    expect(sent.email).not.toBe('boss@example.test');
    expect(JSON.stringify(sent.items)).not.toContain('boss@');
  });

  it('не больше 5 обращений в час с одного аккаунта', async () => {
    const spammer = await createUser(db, { role: 'student' });
    for (let i = 0; i < 5; i++) await session(db, { uid: spammer }).rpc('forms_support_submit', answersFor(`сообщение ${i}`));
    await expect(session(db, { uid: spammer }).rpc('forms_support_submit', answersFor('шестое'))).rejects.toThrow(/rate_limited/);
  });

  it('аноним ничего не отправляет и не читает', async () => {
    await expect(session(db, 'anon').rpc('forms_support_get')).rejects.toThrow(/permission denied/);
    await expect(session(db, 'anon').rpc('forms_support_submit', answersFor('x'))).rejects.toThrow(/permission denied/);
    await expect(session(db, 'anon').rpc('forms_support_inbox')).rejects.toThrow(/permission denied/);
  });
});

describe('обращения читает только суперадмин', () => {
  it('остальные получают forbidden, таблицы закрыты', async () => {
    for (const uid of [teacher, student]) {
      await expect(session(db, { uid }).rpc('forms_support_inbox')).rejects.toThrow(/forbidden/);
      await expect(session(db, { uid }).query('SELECT * FROM public.forms_support_messages')).rejects.toThrow(/permission denied/);
      await expect(session(db, { uid }).query('SELECT * FROM public.forms_support_config')).rejects.toThrow(/permission denied/);
    }
  });

  it('отметка «обработано» ставится и снимается; остальное в обращении менять нельзя', async () => {
    const [first] = await session(db, { uid: admin }).rpc('forms_support_inbox');
    await expect(session(db, { uid: student }).rpc('forms_support_mark', first.id, true)).rejects.toThrow(/forbidden/);
    await session(db, { uid: admin }).rpc('forms_support_mark', first.id, true);
    const done = (await session(db, { uid: admin }).rpc('forms_support_inbox')).find((m: any) => m.id === first.id);
    expect(done.handled_at).not.toBeNull();
    await session(db, { uid: admin }).rpc('forms_support_mark', first.id, false);
    await expect(session(db, { uid: admin }).rpc('forms_support_mark', newId(), true)).rejects.toThrow(/not_found/);
    await expect(db.query("UPDATE public.forms_support_messages SET author_email = 'x@x.test' WHERE id = $1", [first.id])).rejects.toThrow(/immutable_field/);
  });
});

describe('снятие и удаление закреплённой формы', () => {
  it('обращения остаются читаемыми после удаления формы', async () => {
    await session(db, { uid: admin }).rpc('forms_live_delete', supportForm);
    expect((await session(db, { uid: student }).rpc('forms_support_get')).form_id).toBeNull();
    const inbox = await session(db, { uid: admin }).rpc('forms_support_inbox');
    expect(inbox.length).toBeGreaterThan(0);
    expect(inbox[0].items.length).toBeGreaterThan(0);
  });

  it('закрепление можно снять', async () => {
    const id = await session(db, { uid: admin }).rpc('forms_live_create', supportPayload());
    await session(db, { uid: admin }).rpc('forms_support_set', id);
    expect((await session(db, { uid: student }).rpc('forms_support_get')).form_id).toBe(id);
    await session(db, { uid: admin }).rpc('forms_support_set', null);
    expect((await session(db, { uid: student }).rpc('forms_support_get')).form_id).toBeNull();
  });
});
