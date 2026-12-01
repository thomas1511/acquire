import { type Child, h } from './dom';

/**
 * Effects on top of the game: a tile flying from a player (or your rack) to the board, money and shares floating at a
 * player, coins flying to a player, confetti, a dust ring where a tile lands, a shaking board. Elements in one fixed
 * layer, moved with the Web Animations API and removed when done. Nothing at all with reduced motion.
 */

let layer: HTMLElement | null = null;

/** Whether the device asks for reduced motion (then there are no effects). */
export const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** How long a tile takes to land on the board (flyTile). */
export const FLIGHT_MS = 560;

function fxLayer(): HTMLElement {
  if (!layer || !layer.isConnected) layer = document.body.appendChild(h('div', { class: 'fx-layer', attrs: { 'aria-hidden': 'true' } }));
  return layer;
}

/** Remove every effect still running (leaving the game screen). */
export function clearFx(): void {
  layer?.replaceChildren();
}

const center = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

function run(el: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions): void {
  fxLayer().append(el);
  el.animate(frames, { fill: 'both', ...opts }).finished.then(
    () => el.remove(),
    () => el.remove(),
  );
}

/** A tile with `label` flies in an arc from `from` to `to`. Returns when it lands (ms from now), 0 with reduced motion. */
export function flyTile(label: string, from: DOMRect, to: DOMRect, delay = 0): number {
  if (still()) return 0;
  const size = Math.max(26, Math.min(70, to.width));
  const a = center(from);
  const b = center(to);
  const scale = Math.min(1.7, Math.max(0.7, Math.min(from.width, from.height) / size));
  const lift = Math.min(170, 40 + Math.hypot(b.x - a.x, b.y - a.y) * 0.3);
  const at = (p: { x: number; y: number }, s: number, r: number) => `translate(${p.x - size / 2}px, ${p.y - size / 2}px) scale(${s}) rotate(${r}deg)`;
  const el = h('div', { class: 'fly-tile', style: { width: `${size}px`, height: `${size}px`, 'font-size': `${size * 0.36}px` } }, label);
  const dur = FLIGHT_MS / 0.9;
  run(
    el,
    [
      { transform: at(a, scale, -6), opacity: 0 },
      { transform: at(a, scale * 1.08, -6), opacity: 1, offset: 0.1 },
      { transform: at({ x: (a.x + b.x) / 2, y: Math.min(a.y, b.y) - lift }, 1.35, 8), offset: 0.55 },
      { transform: at(b, 1, 0), opacity: 1, offset: 0.9 },
      { transform: at(b, 0.85, 0), opacity: 0 },
    ],
    { duration: dur, delay, easing: 'cubic-bezier(.4,.1,.4,1)' },
  );
  return delay + dur * 0.9;
}

/** A ring of dust where something lands. */
export function landRing(at: DOMRect, delay = 0): void {
  if (still()) return;
  const c = center(at);
  const size = Math.max(30, at.width * 1.1);
  const el = h('div', { class: 'land-ring', style: { width: `${size}px`, height: `${size}px`, left: `${c.x - size / 2}px`, top: `${c.y - size / 2}px` } });
  run(el, [{ transform: 'scale(.4)', opacity: 0.9 }, { transform: 'scale(1.7)', opacity: 0 }], { duration: 520, delay, easing: 'cubic-bezier(.2,.7,.3,1)' });
  for (let i = 0; i < 7; i++) {
    const angle = (Math.PI * 2 * i) / 7 + rnd(-0.3, 0.3);
    const dist = size * rnd(0.55, 0.85);
    const dot = h('div', { class: 'dust', style: { left: `${c.x}px`, top: `${c.y + at.height * 0.25}px` } });
    run(
      dot,
      [
        { transform: 'translate(-50%, -50%) scale(1)', opacity: 0.85 },
        { transform: `translate(calc(-50% + ${Math.cos(angle) * dist}px), calc(-50% + ${Math.sin(angle) * dist * 0.5 - 6}px)) scale(.3)`, opacity: 0 },
      ],
      { duration: 480, delay, easing: 'ease-out' },
    );
  }
}

/** Money and shares appear at a player: gains rise into them, losses drop away. */
export function floatAt(at: DOMRect, gain: boolean, delay: number, ...content: Child[]): void {
  if (still()) return;
  const c = center(at);
  const el = h('div', { class: `float-at ${gain ? 'gain' : 'loss'}`, style: { left: `${c.x}px`, top: `${at.bottom + 4}px` } }, ...content);
  const frames: Keyframe[] = gain
    ? [
        { transform: 'translate(-50%, 26px) scale(.5)', opacity: 0 },
        { transform: 'translate(-50%, 6px) scale(1.15)', opacity: 1, offset: 0.18 },
        { transform: 'translate(-50%, 4px) scale(1)', opacity: 1, offset: 0.78 },
        { transform: 'translate(-50%, -18px) scale(.7)', opacity: 0 },
      ]
    : [
        { transform: 'translate(-50%, -10px) scale(.6)', opacity: 0 },
        { transform: 'translate(-50%, 4px) scale(1.12)', opacity: 1, offset: 0.18 },
        { transform: 'translate(-50%, 6px) scale(1)', opacity: 1, offset: 0.75 },
        { transform: 'translate(-50%, 34px) scale(.9)', opacity: 0 },
      ];
  run(el, frames, { duration: 1900, delay, easing: 'ease-out' });
}

/** `n` coins burst out at `from` and fly to `to`. Returns when the first one arrives (ms from now). */
export function coinsTo(from: DOMRect, to: DOMRect, n: number, delay = 0): number {
  if (still()) return 0;
  const a = center(from);
  const b = center(to);
  for (let i = 0; i < n; i++) {
    const spread = { x: a.x + rnd(-70, 70), y: a.y + rnd(-60, 30) };
    const el = h('div', { class: 'fx-coin' });
    run(
      el,
      [
        { transform: `translate(${a.x}px, ${a.y}px) scale(.2)`, opacity: 0 },
        { transform: `translate(${spread.x}px, ${spread.y}px) scale(1.1)`, opacity: 1, offset: 0.35 },
        { transform: `translate(${b.x}px, ${b.y}px) scale(.6)`, opacity: 1, offset: 0.95 },
        { transform: `translate(${b.x}px, ${b.y}px) scale(.4)`, opacity: 0 },
      ],
      { duration: 900, delay: delay + i * 55, easing: 'cubic-bezier(.5,0,.6,1)' },
    );
  }
  return delay + 860;
}

/** Confetti: a burst at `at`, or (null) a shower over the whole screen. */
export function confetti(at: DOMRect | null, colors: readonly string[], n = 40, delay = 0): void {
  if (still()) return;
  for (let i = 0; i < n; i++) {
    const burst = at !== null;
    const start = burst ? center(at) : { x: rnd(0, innerWidth), y: -20 };
    const angle = rnd(-Math.PI, 0);
    const v = rnd(70, 190);
    const mid = burst ? { x: start.x + Math.cos(angle) * v, y: start.y + Math.sin(angle) * v } : { x: start.x + rnd(-60, 60), y: rnd(innerHeight * 0.2, innerHeight * 0.5) };
    const end = { x: mid.x + rnd(-60, 60), y: burst ? mid.y + rnd(160, 320) : innerHeight + 30 };
    const el = h('i', { class: 'confetti', style: { background: colors[i % colors.length] } });
    const spin = rnd(-720, 720);
    run(
      el,
      [
        { transform: `translate(${start.x}px, ${start.y}px) rotate(0deg) scale(.6)`, opacity: 1 },
        { transform: `translate(${mid.x}px, ${mid.y}px) rotate(${spin / 2}deg) scale(1)`, opacity: 1, offset: burst ? 0.3 : 0.45 },
        { transform: `translate(${end.x}px, ${end.y}px) rotate(${spin}deg) scale(.9)`, opacity: 0 },
      ],
      { duration: burst ? rnd(1200, 1900) : rnd(2400, 3600), delay: delay + (burst ? 0 : rnd(0, 900)), easing: 'cubic-bezier(.2,.6,.45,1)' },
    );
  }
}

/** Shake an element (the board, at a merger). */
export function shake(el: HTMLElement, delay = 0): void {
  if (still()) return;
  el.animate(
    [
      { transform: 'translate(0, 0)' },
      { transform: 'translate(-5px, 2px) rotate(-.4deg)' },
      { transform: 'translate(5px, -2px) rotate(.4deg)' },
      { transform: 'translate(-4px, -1px)' },
      { transform: 'translate(3px, 2px)' },
      { transform: 'translate(-1px, 0)' },
      { transform: 'translate(0, 0)' },
    ],
    { duration: 460, delay, easing: 'ease-out' },
  );
}
