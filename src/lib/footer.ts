// Настройки подвала этого сервиса. Для другого сервиса экосистемы меняется только этот файл:
// сам компонент src/components/Footer.astro копируется без правок.

export interface FooterLink {
  label: string;
  /** Путь на этом сайте («/my») или полный адрес. Пустая строка — пункт не показывается. */
  href: string;
}

/** Ровно пять сервисов: другое количество не пройдёт `npm run typecheck`. */
type FiveLinks = [FooterLink, FooterLink, FooterLink, FooterLink, FooterLink];

interface FooterConfig {
  /** Левый столбик: разделы текущего сайта. */
  site: { title: string; links: FooterLink[] };
  /** Средний столбик: другие сервисы. */
  services: { title: string; links: FiveLinks };
  /** Правый столбик: контакты, обращения, документация. */
  help: { title: string; links: FooterLink[] };
}

export const footer: FooterConfig = {
  site: {
    title: 'Формы',
    links: [
      { label: 'Главная', href: '/' },
      { label: 'Создать анкету', href: '/forms?kind=form' },
      { label: 'Создать тест', href: '/forms?kind=test' },
      { label: 'Создать форму обратной связи', href: '/forms?kind=form&anonymous=1' },
      { label: 'Мои формы', href: '/my' },
      { label: 'Личный кабинет', href: '/cabinet' },
    ],
  },
  services: {
    title: 'Сервисы',
    links: [
      { label: 'Дневник учителя', href: 'https://www.teacher.nmchv.ru' },
      { label: 'Геотренажер', href: 'https://www.geotrainer.nmchv.ru' },
      { label: 'Тьюторская платформа', href: 'https://www.tutor.nmchv.ru' },
      { label: 'Exam trainer', href: 'https://www.exam.nmchv.ru' },
      { label: 'Учебные материалы', href: 'https://www.wiki.nmchv.ru' },
    ],
  },
  help: {
    title: 'Помощь и связь',
    links: [
      // открывает раздел «Поддержка» в окне помощника
      { label: 'Жалобы и предложения', href: '/?assistant=support' },
      { label: 'Telegram', href: 'https://t.me/a_nemichev' },
      { label: 'GitHub', href: 'https://github.com/nmchv' },
      // впишите адреса, когда страницы появятся
      { label: 'Документация', href: '' },
      { label: 'Политика конфиденциальности', href: '' },
    ],
  },
};
