/**
 * Zooming in on the board with two fingers, like on a map (the page itself doesn't zoom, app.ts). One finger on the
 * board still scrolls the page; once zoomed in it moves the board around instead, and a tap still picks a plot.
 * Pinching back out (or the button) shows the whole board again. `stage` is what zooms, inside `view`, which clips it.
 */

/** How far you can zoom in. */
const MAX = 3;
/** Under this you zoom all the way out when you let go. */
const SNAP = 1.08;
/** A finger that moves this far (px) moves the board instead of tapping. */
const SLOP = 8;

export interface Zoom {
  /** Show the whole board again. */
  reset(animate?: boolean): void;
}

interface Point {
  x: number;
  y: number;
}

export function pinchZoom(view: HTMLElement, stage: HTMLElement, changed: (zoomed: boolean) => void): Zoom {
  // stage: translate(x, y) scale(s), from its top left corner.
  let s = 1;
  let x = 0;
  let y = 0;
  let zoomed = false;
  /** Two fingers down: where they started, and the zoom then. */
  let pinch: { s: number; x: number; y: number; d: number; m: Point } | null = null;
  /** One finger down while zoomed in: where it started, and the zoom then. */
  let drag: { x: number; y: number; p: Point } | null = null;
  /** Whether the fingers on the board moved it (then their tap picks nothing). */
  let moved = false;

  const local = (t: Touch): Point => {
    const r = view.getBoundingClientRect();
    return { x: t.clientX - r.left, y: t.clientY - r.top };
  };
  const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y) || 1;

  function show(): void {
    const w = view.clientWidth;
    const h = view.clientHeight;
    s = Math.min(MAX, Math.max(1, s));
    // The board always fills the view: no empty edge beside it.
    x = Math.min(0, Math.max(w - w * s, x));
    y = Math.min(0, Math.max(h - h * s, y));
    stage.style.transform = s > 1 ? `translate(${x}px, ${y}px) scale(${s})` : '';
    if (zoomed !== s > 1) {
      zoomed = s > 1;
      changed(zoomed);
    }
  }

  function startPinch(e: TouchEvent): void {
    const a = local(e.touches[0]);
    const b = local(e.touches[1]);
    pinch = { s, x, y, d: dist(a, b), m: mid(a, b) };
    drag = null;
    moved = true;
    stage.classList.add('zooming');
  }

  function startDrag(e: TouchEvent): void {
    pinch = null;
    drag = zoomed ? { x, y, p: local(e.touches[0]) } : null;
  }

  view.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length >= 2) {
        if (e.cancelable) e.preventDefault(); // a pinch on the board: neither scrolling nor zooming the page
        startPinch(e);
      } else {
        moved = false;
        startDrag(e);
      }
    },
    { passive: false },
  );

  view.addEventListener(
    'touchmove',
    (e) => {
      if (pinch && e.touches.length >= 2) {
        if (e.cancelable) e.preventDefault();
        const a = local(e.touches[0]);
        const b = local(e.touches[1]);
        const m = mid(a, b);
        // The point of the board that was between the fingers stays between them.
        const k = Math.min(MAX, Math.max(1, (pinch.s * dist(a, b)) / pinch.d));
        x = m.x - ((pinch.m.x - pinch.x) / pinch.s) * k;
        y = m.y - ((pinch.m.y - pinch.y) / pinch.s) * k;
        s = k;
        show();
      } else if (drag && e.touches.length === 1) {
        const p = local(e.touches[0]);
        const dx = p.x - drag.p.x;
        const dy = p.y - drag.p.y;
        if (!moved && Math.hypot(dx, dy) < SLOP) return;
        moved = true;
        if (e.cancelable) e.preventDefault();
        x = drag.x + dx;
        y = drag.y + dy;
        show();
      }
    },
    { passive: false },
  );

  const end = (e: TouchEvent) => {
    if (e.touches.length >= 2) startPinch(e);
    else if (e.touches.length === 1) startDrag(e); // one finger left after pinching: it moves the board on
    else {
      pinch = null;
      drag = null;
      stage.classList.remove('zooming');
      if (zoomed && s < SNAP) reset(true);
    }
  };
  view.addEventListener('touchend', end);
  view.addEventListener('touchcancel', end);

  // Moving the board is no tap: the plot under the finger isn't picked.
  view.addEventListener(
    'click',
    (e) => {
      if (!moved) return;
      moved = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );

  // Another size (a phone turned): the whole board again.
  let width = 0;
  new ResizeObserver(() => {
    if (view.clientWidth === width) return;
    width = view.clientWidth;
    if (zoomed) reset();
  }).observe(view);

  function reset(animate = false): void {
    if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      stage.classList.add('unzoom');
      window.setTimeout(() => stage.classList.remove('unzoom'), 300);
    }
    s = 1;
    x = 0;
    y = 0;
    show();
  }

  return { reset };
}
