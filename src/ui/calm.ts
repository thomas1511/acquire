/**
 * Calm: looping animations (a plot that beckons, a waving flag, a breathing card, a pulsing dot) only play for a while
 * after something happened, a touch, a key or a change in the game. Then they come to rest, so a phone that lies on the
 * table with a game open doesn't draw a new frame 60 to 120 times a second and get hot. Anything that happens wakes them.
 */

/** How long looping animations keep playing after the last thing that happened (ms). */
const AWAKE_MS = 10_000;
/** Loops that come to rest where they are instead of at their start (a ticker that scrolls). */
const IN_PLACE = new Set(['ticker']);
/** Loops that keep going (a spinner says something is still loading). */
const KEEP = new Set(['spin']);

let timer = 0;
const resting = new Set<Animation>();

/** Something happened: looping animations play (again) for AWAKE_MS. */
export function stir(): void {
  clearTimeout(timer);
  timer = window.setTimeout(rest, AWAKE_MS);
  for (const a of resting) if (a.playState === 'paused') a.play(); // one that ended in the meantime stays gone
  resting.clear();
}

function rest(): void {
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running' || a.effect?.getTiming().iterations !== Infinity) continue;
    const name = (a as { animationName?: string }).animationName ?? '';
    if (KEEP.has(name)) continue;
    if (!IN_PLACE.has(name)) a.currentTime = 0;
    a.pause();
    resting.add(a);
  }
}

/** Start watching for things that happen (once, at startup). */
export function startCalm(): void {
  const opts = { capture: true, passive: true };
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove']) window.addEventListener(type, stir, opts);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && stir());
  stir();
}
