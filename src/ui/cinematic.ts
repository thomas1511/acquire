import { CHAINS, sharePrice } from '../config';
import { joinNames, money, tr } from '../i18n';
import { chainChip } from './describe';
import { append, h, icon, moment, toast } from './dom';
import { confetti, landRing, shake, still } from './fx';
import { investorEl, portraitEl } from './portrait';
import { sceneBuilding } from './scenery';
import { sfx } from './sound';

/**
 * Scenes like a game cutscene, seen by every player: black bars slide in and a studio band (graph paper, the scene's
 * colour along the top) with the title, then what happened. A company founded: its building (scenery.ts) rises from
 * the ground, then its name, and last the investor in the foreground who founded it. A merger: the buildings collide
 * and the survivor swallows the others, and the bonuses appear (the game screen lets the coins fly from there to the
 * players); in a merger of three or four each next company taken over gets a short scene of its own. A company that
 * becomes safe: corner lines lock on to its building and a seal stamps on it. The end within reach: a bell. A tap skips
 * a scene. One at a time, after any splash before it (dom.ts moment). With reduced motion: a toast. The opening and
 * the closing bell (finale.ts) play in the same frame.
 */

/** How tall each company's building stands in a scene, as a share of the stage (towers fill it). */
const STATURE = [0.7, 0.86, 0.92, 0.86, 0.94, 1, 1];

/** The signal colour (style.css --accent), for scenes that aren't about one company. */
export const ACCENT = '#f0a20c';

const EASE = 'cubic-bezier(.2,1,.3,1)';
const EXIT = 450;

function building(kind: number, scale = 1): HTMLElement {
  const el = h('div', { class: 'cine-bld', style: { '--c': CHAINS[kind].color, '--f': String(STATURE[kind] * scale) } });
  el.innerHTML = sceneBuilding(kind, CHAINS[kind].mark).svg;
  return el;
}

export interface Bonus {
  seat: number;
  name: string;
  amount: number;
}

export type Scene =
  | { kind: 'found'; chain: number; size: number; owner: string }
  /** `paid`: the company whose bonuses came with it (the first taken over), or -1. */
  | { kind: 'merge'; survivor: number; gone: number[]; owner: string; paid: number; bonuses: Bonus[] }
  /** The next company taken over in a merger of three or four (or the first, once the order was chosen). */
  | { kind: 'takeover'; survivor: number; chain: number; bonuses: Bonus[] }
  /** `end`: with that the game may end (every company is safe now). */
  | { kind: 'safe'; chain: number; size: number; end: boolean }
  /** The game may be ended from now on: `big` a company of 41+ (`chain`), else every company is safe. */
  | { kind: 'end'; chain: number; size: number; big: boolean };

export interface SceneHooks {
  /** Where the stage starts (the bottom of the top bar): the players and the turn banner stay in view. */
  top: () => number;
  /** Time to pay the players. `from(seat)` is where that player's bonus is on screen, or null (skipped, none). */
  onPay?: (from: (seat: number) => DOMRect | null) => void;
  /** The scene is over (also when skipped). */
  onEnd?: () => void;
}

/** What a scene's content can do in its frame. */
export interface Frame {
  /** The studio band: the scene goes in here. */
  band: HTMLElement;
  /** A white flash over everything (a bang). */
  flash: HTMLElement;
  /** The black bar at the bottom: it says what a tap does. */
  hint: HTMLElement;
  /** Run `fn` after `ms` (not once the scene leaves). */
  at(ms: number, fn: () => void): void;
  go(el: Element, frames: Keyframe[], duration: number, delay: number, easing?: string): Animation;
  /** Leave now: the band slides away, the bars go, then the frame's onEnd. */
  leave(): void;
  /** What a tap does (leave, unless the scene says otherwise). */
  tap: () => void;
}

export interface FrameHooks {
  top: () => number;
  /** The scene starts to leave (also when skipped). */
  onLeave?: () => void;
  /** The scene is gone. */
  onEnd?: () => void;
}

/**
 * Play a scene in the frame: it darkens, the black bars slide in, then the studio band. `build` fills the band and
 * times what happens in it.
 */
export function playFrame(cls: string, color: string, hooks: FrameHooks, build: (f: Frame) => void): void {
  moment((done) => {
    const timers: number[] = [];
    const dim = h('div', { class: 'cine-dim' });
    const barTop = h('div', { class: 'cine-bar top' });
    const hint = h('div', { class: 'cine-bar bottom' }, tr('cine.skip'));
    const flash = h('div', { class: 'cine-flash' });
    const band = h('div', { class: 'cine-band' }, h('div', { class: 'cine-glow' }));
    const root = h('div', { class: `cine ${cls}`, style: { top: `${hooks.top()}px`, '--c': color }, attrs: { role: 'status', 'aria-live': 'polite' } }, dim, barTop, band, flash, hint);
    let leaving = false;
    const f: Frame = {
      band,
      flash,
      hint,
      at: (ms, fn) => void timers.push(window.setTimeout(fn, ms)),
      go: (el, frames, duration, delay, easing = EASE) => el.animate(frames, { duration, delay, easing, fill: 'both' }),
      leave() {
        if (leaving) return;
        leaving = true;
        for (const t of timers) clearTimeout(t);
        hooks.onLeave?.();
        band.animate([{ transform: 'none' }, { transform: 'translateX(110%)' }], { duration: EXIT, easing: 'cubic-bezier(.6,0,.8,.4)', fill: 'forwards' });
        dim.animate([{ opacity: 1 }, { opacity: 0 }], { duration: EXIT, fill: 'forwards' });
        barTop.animate([{ transform: 'none' }, { transform: 'translateY(-100%)' }], { duration: EXIT, fill: 'forwards' });
        hint.animate([{ transform: 'none' }, { transform: 'translateY(100%)' }], { duration: EXIT, fill: 'forwards' });
        window.setTimeout(() => {
          root.remove();
          hooks.onEnd?.();
          done();
        }, EXIT);
      },
      tap: () => f.leave(),
    };
    root.addEventListener('click', () => f.tap());
    document.body.append(root);

    // The frame: dark, the bars, the studio band.
    f.go(dim, [{ opacity: 0 }, { opacity: 1 }], 300, 0, 'ease-out');
    f.go(barTop, [{ transform: 'translateY(-100%)' }, { transform: 'none' }], 380, 0);
    f.go(hint, [{ transform: 'translateY(100%)' }, { transform: 'none' }], 380, 0);
    f.go(band, [{ transform: 'translateX(-105%)' }, { transform: 'translateX(1.5%)', offset: 0.75 }, { transform: 'none' }], 560, 120);
    f.at(150, () => sfx('rise'));
    build(f);

    return () => {
      for (const t of timers) clearTimeout(t);
      root.remove();
    };
  });
}

/** The scene's title over the stage, coming in from the left with its letters closing up. */
export function heading(f: Frame, text: string): HTMLElement {
  const el = h('div', { class: 'cine-title' }, text);
  f.go(el, [{ transform: 'translateX(-60px)', opacity: 0, letterSpacing: '0.5em' }, { transform: 'none', opacity: 1 }], 520, 420);
  return el;
}

/** A line sliding in sideways (a company's name, the line under it). */
export function slideIn(f: Frame, el: Element, delay: number, fromLeft: boolean): void {
  const dx = fromLeft ? -1 : 1;
  f.go(
    el,
    [
      { transform: `translateX(${dx * 90}px) skewX(${dx * 18}deg)`, opacity: 0 },
      { transform: `translateX(${-dx * 6}px) skewX(${-dx * 4}deg)`, opacity: 1, offset: 0.7 },
      { transform: 'none', opacity: 1 },
    ],
    460,
    delay,
  );
}

/** A company's name, big, with its letter in its colour. */
const companyName = (chain: number) => h('div', { class: 'cine-name', style: { '--c': CHAINS[chain].color } }, h('i', null, CHAINS[chain].mark), CHAINS[chain].name);

/** When each scene starts to leave (ms). */
const LEAVE = { found: 3900, merge: 4500, takeover: 3900, safe: 3500, end: 3400 } as const;

export function playScene(scene: Scene, hooks: SceneHooks): void {
  if (still()) {
    toast(quietly(scene), 'good');
    hooks.onPay?.(() => null);
    hooks.onEnd?.();
    return;
  }
  let paid = false;
  const pay = (from: (seat: number) => DOMRect | null) => {
    if (paid) return;
    paid = true;
    hooks.onPay?.(from);
  };
  const company = scene.kind === 'merge' || scene.kind === 'takeover' ? scene.survivor : scene.chain;
  const color = scene.kind === 'end' ? ACCENT : CHAINS[company].color;
  playFrame(scene.kind, color, { top: hooks.top, onLeave: () => pay(() => null), onEnd: hooks.onEnd }, (f) => {
    if (scene.kind === 'found') found(f, scene, pay);
    else if (scene.kind === 'merge') merge(f, scene, pay);
    else if (scene.kind === 'takeover') takeover(f, scene, pay);
    else if (scene.kind === 'safe') safe(f, scene);
    else endgame(f, scene);
    f.at(LEAVE[scene.kind] + (scene.kind === 'safe' && scene.end ? 900 : 0), () => f.leave());
  });
}

/** The scene as one line (a toast, with reduced motion). */
function quietly(scene: Scene): string {
  switch (scene.kind) {
    case 'found':
      return `${tr('cine.found')} ${CHAINS[scene.chain].name}`;
    case 'merge':
      return tr('dispose.title', { a: CHAINS[scene.survivor].name, b: joinNames(scene.gone.map((c) => CHAINS[c].name)) });
    case 'takeover':
      return tr('dispose.title', { a: CHAINS[scene.survivor].name, b: CHAINS[scene.chain].name });
    case 'safe':
      return `${tr('cine.safeLine', { chain: CHAINS[scene.chain].name })}${scene.end ? ` ${tr('end.can')}` : ''}`;
    case 'end':
      return tr('end.can');
  }
}

type Pay = (from: (seat: number) => DOMRect | null) => void;

/** The investor in the foreground (whoever founded the company or made the merger), coming in from the right at `delay`. */
function investor(f: Frame, who: string, role: string): { el: HTMLElement; enter: (delay: number) => void } {
  const name = h('b', null, who);
  const el = h('div', { class: 'cine-owner' }, investorEl(who), h('small', null, role), name);
  return {
    el,
    enter(delay) {
      f.go(el, [{ transform: 'translateX(70%)', opacity: 0 }, { transform: 'translateX(-4%)', opacity: 1, offset: 0.75 }, { transform: 'none', opacity: 1 }], 620, delay, 'cubic-bezier(.2,.9,.3,1)');
      f.go(name, [{ transform: 'scale(0)' }, { transform: 'scale(1.2)', offset: 0.6 }, { transform: 'none' }], 320, delay + 480);
      f.at(delay + 200, () => sfx('pick'));
    },
  };
}

/** The bonuses of a company taken over, each with the player's face; `at(seat)` is where theirs is on screen. */
function bonusRow(bonuses: Bonus[], chain: number): { el: HTMLElement; at: (seat: number) => DOMRect | null } | null {
  if (!bonuses.length) return null;
  const els = new Map<number, HTMLElement>();
  const el = h(
    'div',
    { class: 'cine-bonus' },
    h('small', null, tr('cine.bonus')),
    chain >= 0 ? chainChip(chain) : null,
    ...bonuses.map((b) => {
      const el = h('span', null, b.seat >= 0 ? portraitEl(b.name, 'tiny') : null, h('b', null, b.name), h('span', { class: 'money' }, money(b.amount)));
      if (b.seat >= 0) els.set(b.seat, el);
      return el;
    }),
  );
  return { el, at: (seat) => els.get(seat)?.getBoundingClientRect() ?? null };
}

/** The buildings taken over swing away and shrink into the survivor, which swells: the bang of a merger at `at`. */
function swallow(f: Frame, main: HTMLElement, gone: HTMLElement[], at: number, color: string): void {
  gone.forEach((g, i) => {
    g.animate(
      [{ transform: 'none', opacity: 1 }, { transform: 'translateX(-20%) rotate(-6deg) scale(1.04)', offset: 0.35 }, { transform: 'translateX(-110%) rotate(-24deg) scale(0)', opacity: 0 }],
      { duration: 560, delay: at + i * 90, easing: 'cubic-bezier(.5,0,.8,.4)', fill: 'forwards' },
    );
  });
  main.animate([{ transform: 'none' }, { transform: 'scale(1.12)', offset: 0.45 }, { transform: 'scale(.97)', offset: 0.75 }, { transform: 'none' }], { duration: 560, delay: at + 200, easing: 'ease-out' });
  f.at(at, () => {
    sfx('merge');
    shake(f.band);
  });
  f.go(f.flash, [{ opacity: 0 }, { opacity: 0.85, offset: 0.15 }, { opacity: 0 }], 520, at + 180, 'ease-out');
  f.at(at + 250, () => confetti(main.getBoundingClientRect(), [color, '#ffffff'], 30));
}

function found(f: Frame, s: Extract<Scene, { kind: 'found' }>, pay: Pay): void {
  const color = CHAINS[s.chain].color;
  const main = building(s.chain);
  main.classList.add('main');
  const owner = investor(f, s.owner, tr('cine.founder'));
  const name = companyName(s.chain);
  const sub = h('div', { class: 'cine-sub' }, `${tr('co.size', { n: s.size })} · ${money(sharePrice(s.chain, s.size))}`);
  f.band.append(heading(f, tr('cine.found')), h('div', { class: 'cine-stage' }, main, owner.el), name, sub);
  // The building rises from the ground up, as if it's being built.
  f.go(main, [{ clipPath: 'inset(100% 0 0 0)', transform: 'translateY(10px)' }, { clipPath: 'inset(0 0 0 0)', transform: 'translateY(-4px)', offset: 0.8 }, { clipPath: 'inset(0 0 0 0)', transform: 'none' }], 800, 700, 'cubic-bezier(.3,.7,.3,1)');
  f.at(1350, () => {
    const r = main.getBoundingClientRect();
    landRing(new DOMRect(r.x + r.width * 0.2, r.bottom - r.width * 0.25, r.width * 0.6, r.width * 0.25));
    confetti(r, [color, '#ffc531', '#ffffff'], 40);
    sfx('found');
  });
  slideIn(f, name, 1500, true);
  slideIn(f, sub, 1650, false);
  owner.enter(1950);
  f.at(2500, () => pay(() => null));
}

function merge(f: Frame, s: Extract<Scene, { kind: 'merge' }>, pay: Pay): void {
  const main = building(s.survivor);
  main.classList.add('main');
  // Up to three companies taken over (a tile can touch four).
  const gone = s.gone.slice(0, 3).map((c) => building(c, s.gone.length > 2 ? 0.5 : 0.62));
  for (const g of gone) g.classList.add('gone');
  const owner = investor(f, s.owner, tr('cine.merger'));
  const name = companyName(s.survivor);
  const sub = h('div', { class: 'cine-sub' }, tr('dispose.title', { a: CHAINS[s.survivor].name, b: joinNames(s.gone.map((c) => CHAINS[c].name)) }));
  const bonus = bonusRow(s.bonuses, s.gone.length > 1 ? s.paid : -1);
  const stage = h('div', { class: 'cine-stage' }, main, h('div', { class: `cine-gone${gone.length > 2 ? ' many' : ''}` }, ...gone), owner.el);
  append(f.band, [heading(f, tr('cine.merge')), stage, name, sub, bonus?.el ?? null]);
  // The buildings meet in the middle, the survivor swallows the others.
  f.go(main, [{ transform: 'translateX(-120%)', opacity: 0 }, { transform: 'translateX(4%)', opacity: 1, offset: 0.8 }, { transform: 'none', opacity: 1 }], 560, 650);
  gone.forEach((g, i) => f.go(g, [{ transform: 'translateX(200%)', opacity: 0 }, { transform: 'translateX(-5%)', opacity: 1, offset: 0.8 }, { transform: 'none', opacity: 1 }], 560, 750 + i * 100));
  swallow(f, main, gone, 1450, CHAINS[s.survivor].color);
  slideIn(f, name, 2000, true);
  slideIn(f, sub, 2150, false);
  owner.enter(2350);
  if (bonus) {
    f.go(bonus.el, [{ transform: 'translateY(30px) scale(.9)', opacity: 0 }, { transform: 'none', opacity: 1 }], 420, 2850);
    f.at(3250, () => pay(bonus.at));
  } else f.at(2850, () => pay(() => null));
}

function takeover(f: Frame, s: Extract<Scene, { kind: 'takeover' }>, pay: Pay): void {
  const main = building(s.survivor);
  main.classList.add('main');
  const gone = building(s.chain, 0.62);
  gone.classList.add('gone');
  // The name is the company that goes now; the survivor stands where the merger left it.
  const name = companyName(s.chain);
  const sub = h('div', { class: 'cine-sub' }, tr('dispose.title', { a: CHAINS[s.survivor].name, b: CHAINS[s.chain].name }));
  const bonus = bonusRow(s.bonuses, -1);
  append(f.band, [heading(f, tr('cine.takeover')), h('div', { class: 'cine-stage' }, main, h('div', { class: 'cine-gone' }, gone)), name, sub, bonus?.el ?? null]);
  f.go(main, [{ transform: 'translateX(-30%)', opacity: 0 }, { transform: 'none', opacity: 1 }], 460, 400);
  f.go(gone, [{ transform: 'translateX(200%)', opacity: 0 }, { transform: 'translateX(-5%)', opacity: 1, offset: 0.8 }, { transform: 'none', opacity: 1 }], 520, 600);
  swallow(f, main, [gone], 1200, CHAINS[s.survivor].color);
  slideIn(f, name, 1700, true);
  slideIn(f, sub, 1850, false);
  if (bonus) {
    f.go(bonus.el, [{ transform: 'translateY(30px) scale(.9)', opacity: 0 }, { transform: 'none', opacity: 1 }], 420, 2250);
    f.at(2650, () => pay(bonus.at));
  } else f.at(2250, () => pay(() => null));
}

function safe(f: Frame, s: Extract<Scene, { kind: 'safe' }>): void {
  const main = building(s.chain, 0.92);
  main.classList.add('main');
  // Corner lines (like the cards' corners) close in on the building and lock on; then a seal stamps on its front.
  const corners = ['tl', 'tr', 'bl', 'br'].map((c) => h('i', { class: c }));
  const lock = h('div', { class: 'cine-lock' }, ...corners);
  const seal = h('div', { class: 'cine-seal' }, icon('lock', 22), tr('cine.safe'));
  main.append(lock, seal);
  const name = companyName(s.chain);
  const sub = h('div', { class: 'cine-sub' }, `${tr('co.size', { n: s.size })} · ${tr('cine.safeSub')}`);
  const note = s.end ? h('div', { class: 'cine-note' }, icon('bell', 18), tr('cine.allSafe')) : null;
  append(f.band, [heading(f, tr('cine.safeTitle')), h('div', { class: 'cine-stage' }, main), name, sub, note]);
  f.go(main, [{ transform: 'translateY(40px)', opacity: 0 }, { transform: 'translateY(-3px)', opacity: 1, offset: 0.8 }, { transform: 'none', opacity: 1 }], 560, 500);
  const out = { tl: [-1, -1], tr: [1, -1], bl: [-1, 1], br: [1, 1] } as const;
  corners.forEach((c, i) => {
    const [x, y] = out[c.className as keyof typeof out];
    f.go(c, [{ transform: `translate(${x * 60}px, ${y * 60}px)`, opacity: 0 }, { transform: `translate(${x * -3}px, ${y * -3}px)`, opacity: 1, offset: 0.85 }, { transform: 'none', opacity: 1 }], 420, 1050 + i * 40, 'cubic-bezier(.5,0,.3,1)');
  });
  f.at(1250, () => sfx('tick'));
  f.go(seal, [{ transform: 'translate(-50%, -50%) scale(2.2)', opacity: 0 }, { transform: 'translate(-50%, -50%) scale(.94)', opacity: 1, offset: 0.7 }, { transform: 'translate(-50%, -50%)', opacity: 1 }], 300, 1550, 'cubic-bezier(.5,0,.7,.4)');
  f.at(1760, () => {
    sfx('lock');
    shake(f.band);
  });
  f.go(f.flash, [{ opacity: 0 }, { opacity: 0.5, offset: 0.15 }, { opacity: 0 }], 420, 1760, 'ease-out');
  slideIn(f, name, 2000, true);
  slideIn(f, sub, 2150, false);
  if (note) {
    f.go(note, [{ transform: 'translateY(16px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 420, 2800);
    f.at(2850, () => sfx('bell'));
  }
}

function endgame(f: Frame, s: Extract<Scene, { kind: 'end' }>): void {
  const bell = h('div', { class: 'cine-bell' }, h('i'), h('i'), h('i'), icon('bell', 96));
  const title = h('div', { class: 'cine-name plain' }, tr('cine.endTitle'));
  const sub = h('div', { class: 'cine-sub' }, s.big ? tr('cine.endBig', { chain: CHAINS[s.chain].name, n: s.size }) : tr('cine.endSafe'));
  const note = h('div', { class: 'cine-note' }, tr('cine.endHow'));
  append(f.band, [heading(f, tr('cine.endgame')), h('div', { class: 'cine-stage short' }, bell), title, sub, note]);
  const svg = bell.querySelector('svg')!;
  f.go(bell, [{ transform: 'translateY(-30px) scale(.8)', opacity: 0 }, { transform: 'none', opacity: 1 }], 480, 450);
  // It swings and rings twice.
  svg.animate(
    [{ rotate: '0deg' }, { rotate: '16deg' }, { rotate: '-13deg' }, { rotate: '10deg' }, { rotate: '-7deg' }, { rotate: '4deg' }, { rotate: '0deg' }],
    { duration: 1600, delay: 900, easing: 'ease-out' },
  );
  [...bell.querySelectorAll('i')].forEach((ring, i) => {
    f.go(ring, [{ transform: 'scale(.5)', opacity: 0.7 }, { transform: 'scale(2.4)', opacity: 0 }], 1100, 950 + i * 380, 'ease-out');
  });
  f.at(950, () => sfx('bell'));
  f.at(1450, () => sfx('bell'));
  slideIn(f, title, 1300, true);
  slideIn(f, sub, 1450, false);
  f.go(note, [{ opacity: 0 }, { opacity: 1 }], 400, 1900);
}
