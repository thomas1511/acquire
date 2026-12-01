/** Small DOM helpers: no framework, just elements (the screens rebuild what changed). */

export type Child = Node | string | number | null | undefined | false | Child[];

type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], 'style' | 'dataset'>> & {
  class?: string;
  style?: Partial<Record<string, string>>;
  data?: Record<string, string | number>;
  attrs?: Record<string, string | number | boolean>;
};

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props<K> | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    const { class: cls, style, data, attrs, ...rest } = props;
    if (cls) el.className = cls;
    if (style) for (const [k, v] of Object.entries(style)) if (v !== undefined) el.style.setProperty(k, v);
    if (data) for (const [k, v] of Object.entries(data)) el.dataset[k] = String(v);
    if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== false) el.setAttribute(k, v === true ? '' : String(v));
    Object.assign(el, rest);
  }
  append(el, children);
  return el;
}

export function append(el: Element, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(typeof c === 'number' ? String(c) : c);
  }
}

/** Replace an element's children (any Child: nested lists, null and false are fine). */
export function fill(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

/** Text with **bold** parts (as in the language files), as nodes. */
export function rich(text: string): Child[] {
  return text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? h('strong', null, part) : part));
}

// ─── Icons: simple strokes on a 24 grid ────────────────────────────────────────

const ICONS: Record<string, string> = {
  back: 'M15 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  gear: 'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM19.4 13.5l1.6 1.2-1.8 3.1-1.9-.7a7 7 0 0 1-2 1.2l-.3 2H11l-.3-2a7 7 0 0 1-2-1.2l-1.9.7-1.8-3.1 1.6-1.2a7 7 0 0 1 0-2.6L5 9.7l1.8-3.1 1.9.7a7 7 0 0 1 2-1.2l.3-2h3.9l.3 2a7 7 0 0 1 2 1.2l1.9-.7 1.8 3.1-1.6 1.2a7 7 0 0 1 0 2.6z',
  share: 'M12 15V3M7.5 7.5L12 3l4.5 4.5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7',
  copy: 'M9 9h10v12H9zM5 15V3h10',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1M16 3.5a4 4 0 0 1 0 7.5M19 14a5.5 5.5 0 0 1 3 5v2',
  cpu: 'M7 7h10v10H7zM10 10h4v4h-4zM9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4',
  bell: 'M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9zM10 20a2.2 2.2 0 0 0 4 0',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  chat: 'M4 5h16v11H9l-5 4z',
  book: 'M4 4h6a3 3 0 0 1 3 3v13a2.5 2.5 0 0 0-2.5-2.5H4zM20 4h-6a3 3 0 0 0-3 3v13a2.5 2.5 0 0 1 2.5-2.5H20z',
  crown: 'M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  key: 'M14.5 9.5a4 4 0 1 1-1.3-2.9M13.2 6.6L21 14.4V18h-3v-2h-2v-2h-2',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  send: 'M4 12L20 4l-5 16-3-7z',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  hand: 'M5 9h14v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zM9 9V6a3 3 0 0 1 6 0v3',
  coins: 'M9 13a6 3 0 1 0 0-.1zM3 13v4c0 1.7 2.7 3 6 3s6-1.3 6-3v-4M9 7a6 3 0 1 0 .1 0zM15 9.5c3 .3 6 1.5 6 3.5v4c0 1.4-2 2.6-5 2.9',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 3',
  building: 'M4 21V5l8-3v19M12 9l8 3v9M8 8v.01M8 12v.01M8 16v.01M16 14v.01M16 18v.01M2 21h20',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
  grid: 'M4 4h16v16H4zM4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16',
  zoomOut: 'M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13zM15.3 15.3L20 20M7.5 10.5h6',
  play: 'M7 4l13 8-13 8z',
  phone: 'M7 2h10v20H7zM11 18h2',
  sound: 'M4 9v6h4l5 4V5L8 9zM16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11',
  mute: 'M4 9v6h4l5 4V5L8 9zM16 9.5l5 5M21 9.5l-5 5',
  chart: 'M3 20h18M5 16l4.5-5 3.5 3.5L19 7M19 7h-4.5M19 7v4.5',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  up: 'M12 19V5M6 11l6-6 6 6',
  plane: 'M12 2.5c-1 0-1.6 1-1.6 2.5v4L3 13.5v2l7.4-2v4.3L8 19.5V21l4-1 4 1v-1.5l-2.4-1.7v-4.3l7.4 2v-2L13.6 9V5c0-1.5-.6-2.5-1.6-2.5z',
  camera: 'M4 8h3.5l1.5-2.5h6L16.5 8H20v11H4zM12 16.5a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z',
};

export function icon(name: keyof typeof ICONS | string, size = 20): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name] ?? '');
  svg.append(path);
  return svg;
}

// ─── Toasts and dialogs ─────────────────────────────────────────────────────

let toastHost: HTMLElement | null = null;

/** A short message at the bottom of the screen. */
export function toast(text: string, kind: 'info' | 'error' | 'good' = 'info', onClick?: () => void): void {
  toastHost ??= document.body.appendChild(h('div', { class: 'toasts', attrs: { 'aria-live': 'polite' } }));
  const el = h('div', { class: `toast ${kind}`, onclick: onClick ? () => (onClick(), el.remove()) : null }, ...rich(text));
  if (onClick) el.classList.add('clickable');
  toastHost.append(el);
  setTimeout(() => el.classList.add('out'), 4200);
  setTimeout(() => el.remove(), 4700);
}

// ─── Big moments: one at a time (a splash, a company being founded, a merger) ─

/** A moment: shows itself and calls `done` when it's over; returns how to remove it at once. */
export type Moment = (done: () => void) => (() => void) | void;

let current: { stop?: () => void } | null = null;
let waiting: Moment[] = [];

/** Play `m` now, or after the moments before it (at most a few wait; older ones are dropped). */
export function moment(m: Moment): void {
  const start = (m: Moment) => {
    let over = false;
    const self: { stop?: () => void } = {};
    current = self;
    const done = () => {
      if (over) return;
      over = true;
      if (current === self) current = null;
      const next = waiting.shift();
      if (next) start(next);
    };
    const stop = m(done);
    if (!over && stop) self.stop = stop;
  };
  if (current) waiting = [...waiting.slice(-2), m];
  else start(m);
}

/** Remove the moment on screen and forget the waiting ones (leaving the game screen). */
export function clearMoments(): void {
  waiting = [];
  const now = current;
  current = null;
  now?.stop?.();
}

let splashHost: HTMLElement | null = null;

/**
 * A big moment across the screen (your turn, winning): a title with rays behind it, gone by itself after ~2 s. With
 * reduced motion it's a toast instead.
 */
export function splash(title: string, kind: '' | 'gold' | 'merge' = '', ...sub: Child[]): void {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    toast(title, 'good');
    return;
  }
  splashHost ??= document.body.appendChild(h('div', { attrs: { role: 'status', 'aria-live': 'polite' } }));
  moment((done) => {
    const el = h(
      'div',
      { class: `splash ${kind}` },
      h('div', { class: 'splash-card' }, h('div', { class: 'splash-title' }, title), sub.length ? h('div', { class: 'splash-sub' }, ...sub) : null),
    );
    splashHost!.replaceChildren(el);
    const timer = setTimeout(() => {
      el.remove();
      done();
    }, 1900);
    return () => {
      clearTimeout(timer);
      el.remove();
    };
  });
}

export interface Dialog {
  el: HTMLDialogElement;
  body: HTMLElement;
  close(): void;
}

/** A modal sheet (a bottom sheet on phones) with a title; `onClose` runs however it closes. */
export function dialog(title: string, build: (d: Dialog) => Child[], onClose?: () => void): Dialog {
  const el = h('dialog', { class: 'sheet' });
  const body = h('div', { class: 'sheet-body' });
  const d: Dialog = {
    el,
    body,
    close() {
      el.classList.add('closing');
      setTimeout(() => el.close(), 160);
    },
  };
  el.append(
    h('header', { class: 'sheet-head' }, h('h2', null, title), h('button', { class: 'icon-btn', onclick: () => d.close(), attrs: { 'aria-label': '×' } }, icon('close'))),
    body,
  );
  append(body, build(d));
  el.addEventListener('close', () => {
    el.remove();
    onClose?.();
  });
  el.addEventListener('click', (e) => {
    if (e.target === el) d.close(); // a click on the backdrop
  });
  document.body.append(el);
  el.showModal();
  return d;
}

/** Ask yes or no; resolves true for yes. */
export function confirmDialog(title: string, text: string, yes: string, no: string, danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    dialog(
      title,
      (d) => [
        h('p', { class: 'lead' }, ...rich(text)),
        h(
          'div',
          { class: 'row end' },
          h('button', { class: 'btn ghost', onclick: () => d.close() }, no),
          h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => ((answer = true), d.close()) }, yes),
        ),
      ],
      () => resolve(answer),
    );
  });
}
