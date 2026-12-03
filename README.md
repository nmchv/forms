# forms

Авторизация использует общий Supabase-проект экосистемы. Кнопки входа перенаправляют в `https://www.login.nmchv.ru`; возврат выполняется через краткоживущий одноразовый код и Edge Function `nmchv-sso`. Access/refresh-токены не передаются в URL. В сборке допустим только публичный Supabase key; `service_role` хранится исключительно в настройках Supabase.