# Формы nmchv

Сервис анкет, тестов и форм обратной связи экосистемы nmchv: учителя создают формы и получают результаты, ученики отвечают по короткой ссылке вида `GEO7K2`.

## Архитектура

- **Astro 4** (статический сайт, TypeScript) на **GitHub Pages**; логика в браузере, бэкенда нет.
- **Supabase** — центральная база NMCHV. Клиент ходит только через RPC-функции (`SECURITY DEFINER`); прямой доступ к таблицам `forms_*` и `assistant_*` закрыт RLS и `REVOKE`, поэтому ограничения действуют на уровне базы, а не интерфейса.
- **Единый вход (SSO)**: `login.nmchv.ru` ↔ сервис. Одна сессия и один refresh-токен на все сервисы; ключ хранилища `nmchv-forms-auth`.
- Роли и доступ к сервису берутся из центральной БД, Forms их не хранит.

```
src/
  lib/config.ts        адреса и ключи из PUBLIC_* (единственный источник)
  lib/roles.ts         student | teacher | super_admin, проверка значений из БД
  lib/auth.ts          аутентификация: сессия, профиль, роль, кэш, observeAuth, signOut
  lib/permissions.ts   авторизация: authorize(auth, 'forms.take' | 'forms.create' | 'forms.manage')
  lib/ui-state.ts      состояния «загрузка / ошибка / пусто / нет доступа»
  lib/live.ts          RPC и перевод ошибок Supabase в понятные сообщения
  lib/slug.ts          формат короткой ссылки
  lib/form-builder.ts  создание формы · lib/take.ts прохождение · lib/manage.ts «Мои формы» и результаты
  components/EcosystemScripts.astro  канонический хост, SSO-скрипт, режим обслуживания
  pages/               страницы; 404.astro открывает /form/<ссылка> (GitHub Pages не знает ссылок заранее)
supabase/migrations/   SQL, применять по порядку
tests/unit/            тесты ролей, прав, ссылок, конфигурации, ошибок
tests/db/              тесты миграций на настоящем PostgreSQL (PGlite)
```

## Роли и права

| Роль | Источник | Может |
|---|---|---|
| `student` | `user_roles` | отвечать на формы |
| `teacher` | `user_roles` | + создавать формы, видеть результаты своих форм, закрывать и удалять |
| `super_admin` | `super_admin_accounts` | как учитель (чужие результаты не видит) |

Значение `super_admin` в `user_roles` считается ошибкой данных. Таблица `tutor_user_roles` (сервис Tutor) не используется. Нет роли → экран «Роль не назначена»; сбой запроса → «Повторить», без выхода из аккаунта.

## Аутентификация

- Сессия берётся из `getSession()` без лишних запросов; результат (профиль + роль) кэшируется на 60 с и не пересчитывается при `TOKEN_REFRESHED`/повторном `SIGNED_IN` того же пользователя.
- Нет сети — это не выход: пользователь остаётся авторизованным, показывается «Повторить».
- Выход (`signOut`) очищает локальную сессию и уведомляет все подписанные компоненты (`observeAuth`).
- Помощник (`public/assistant-ui.js`) получает токен через `window.NMCHV_FORMS_CONFIG.getAccessToken`, ключей в нём нет.

## Переменные окружения

См. `.env.example`. Обязательны `PUBLIC_SUPABASE_URL` и `PUBLIC_SUPABASE_ANON_KEY`; остальные (`PUBLIC_SITE_URL`, `PUBLIC_SSO_LOGIN_URL`, `PUBLIC_ADMIN_URL`, `PUBLIC_AVATAR_URL`, `PUBLIC_MAIN_URL`) имеют значения по умолчанию. В GitHub: **Settings → Secrets and variables → Actions → Variables**. Ключ `service_role` в проект не добавлять.

## Запуск

Нужен Node ≥ 22.12.

```bash
npm ci
cp .env.example .env   # заполнить Supabase
npm run dev
npm run verify         # typecheck + tests + build
```

## Миграции

Выполнять в Supabase SQL Editor по порядку: `001` … `018` (файла `005` в репозитории нет — это нормально). Нужны объекты центральной БД: `user_roles`, `super_admin_accounts`, `cc_maintenance_gate`, `profiles`. Миграция `017` проверяет их и останавливается с понятной ошибкой.

- `016` короткие ссылки (префикс GEO/MAP/ATLAS/GRID/TERRA + 3 символа `A–Z0–9`, 233 280 вариантов, равномерный генератор, уникальность, `slug_exhausted` при исчерпании), закрыта утечка списка форм;
- `017` роли из центральной БД, создание/удаление форм;
- `018` RLS и права на все `forms_*`/`assistant_*`, запрет подмены `owner_id`/`user_id`/`form_id`, неизменяемость отправленных попыток, права функций, Storage.

Новые таблицы `forms_*`/`assistant_*`: сразу `ENABLE ROW LEVEL SECURITY` + `REVOKE ALL … FROM anon, authenticated`, доступ — через RPC.

## Тесты

`npm test` — unit-тесты и проверка миграций на PostgreSQL (PGlite) с упрощённой копией центральной схемы (`tests/db/fixtures/central-schema.sql`): создание форм по ролям, прямой доступ к таблицам, изоляция данных, ссылки, попытки, анонимные ответы. Базовые таблицы `forms_*` в репозитории не описаны, фикстура — их приближение; перед выкладкой миграции стоит прогнать на копии боевой БД.

## Деплой

GitHub Actions (`.github/workflows/deploy.yml`): typecheck → тесты → сборка → публикация (только из `main`, только после проверок). `CNAME` генерируется из `PUBLIC_SITE_URL`.

## Домен

Один формат: origin без слэша в `PUBLIC_SITE_URL`; другие варианты хоста (с `www` и без) перенаправляются на него. Сейчас по умолчанию `https://www.forms.nmchv.ru`, потому что именно этот адрес разрешён в SSO (Edge Function `nmchv-sso`) и Supabase Auth. Переход на `forms.nmchv.ru`: DNS, список разрешённых адресов SSO в репозитории account, Redirect URLs в Supabase Auth, адрес сервиса в Control Center, затем `PUBLIC_SITE_URL=https://forms.nmchv.ru`.

## Известные ограничения

- Опубликованные вопросы не редактируются (только срок закрытия).
- Анонимные ответы в форме обратной связи не защищены от спама (нет лимитов).
- Forms не хранит файлы; миграция `018` только страхует Storage.
