import { CHAIN_COUNT, CHAINS, COLS, EMPTY, LOOSE, ROW_LETTERS, ROWS, RULES, TILES } from '../config';
import { chainSizes, neighbors, tileLabel } from '../core/board';
import { tr } from '../i18n';
import { prefs } from '../prefs';
import { type Building, type BuildingSpec, JOIN_E, JOIN_N, JOIN_S, JOIN_W, LOW, NEW_COMPANY, STREET, building, hqStoreys } from './buildings';
import { h, icon } from './dom';
import { pinchZoom } from './zoom';

/**
 * The board: a city block of 12 × 9 plots between streets, seen isometrically (a diamond: A1 at the top, 12 to the
 * lower right, I to the lower left). Empty plots show their name ("5C"); a loose building is a small grey house; a
 * company's buildings are its own kind of building in its colour, with its letter on the wall (so companies differ by
 * more than colour). Neighbouring buildings of one company join up into a block on one shared plot. Each company's
 * headquarters is taller, grows with the company and carries a badge with its size (a lock when it's safe). Your tiles
 * are marked plots whose name floats above the buildings; the selected one shows a see-through preview of the building
 * it would become. New buildings rise out of the ground, rippling out from the tile that caused them.
 *
 * Three layers: the ground (a button per plot, its shape is what you tap), above it the city (a building per plot, in
 * depth order so the ones in front cover the ones behind) and on top the names of your tiles.
 *
 * No plot disappears behind a building: a building with an empty plot right behind it (the plot above, to the left or
 * diagonally behind it on the board) stays low; once those are built on it may rise, up to just under the nearest empty
 * plot further back (see room). So the city grows taller as the board fills up.
 *
 * The top view (the button in the corner, or V): the diamond turns back into the flat 12 × 9 grid, the buildings sink
 * away and each plot shows its company's colour and letter (the headquarters its size). One transform on the ground
 * does it, so tapping keeps working in between. The choice is remembered.
 */

export interface BoardState {
  board: readonly number[];
  /** Your tiles (marked), with what each would do: 'found' | 'grow' | … (see classify). */
  hand: ReadonlyMap<number, string>;
  /** The tile you're about to place (-1: none) and the colour it would get (-1: none / loose, 99: a new company). */
  selected: number;
  preview: number;
  /** The last placed tile (marked), -1 for none. */
  last: number;
  /** Whether tapping your tiles does anything now. */
  interactive: boolean;
}

interface Cell {
  /** The plot (ground layer), its outline and its name (in the top view: the company's letter). */
  el: HTMLButtonElement;
  lot: SVGSVGElement;
  label: HTMLElement;
  /** The building on it (city layer). */
  spot: HTMLElement;
  bld: HTMLElement;
  /** Your tile's name floating above the buildings (tag layer), only while it's in your hand. */
  tag: HTMLElement;
  /** What `lot`, `label` and `bld` show now (redrawn only when this changes), and how high the building rises. */
  lotKey: string;
  labelKey: string;
  key: string;
  ghost: string;
  rise: number;
}

/*
 * Board geometry in units of a plot's diamond width (W): a grid point (row r, column c) lies (c - r) / 2 to the right of
 * and (c + r) / 4 below the top corner. Around the diamond: room for the axis names along the two front edges and for
 * the buildings in the back rising above the top corner.
 */
const SIDE = 0.3;
const TOP = 0.6;
const BOTTOM = 0.45;
const BW = (COLS + ROWS) / 2 + 2 * SIDE;
const BH = TOP + (COLS + ROWS) / 4 + BOTTOM;
const X0 = SIDE + ROWS / 2;
/** A grid point on the board, in W. */
const at = (r: number, c: number): [number, number] => [X0 + (c - r) / 2, TOP + (c + r) / 4];
const pct = (v: number, of: number): string => `${(v / of) * 100}%`;
/** The ground in a plot's own drawing (100 wide, the top corner at 0, 0): u along the row, v along the column, ±25. */
const ground = (u: number, v: number): string => `${50 + u - v},${25 + (u + v) / 2}`;
/** The street around the board, in the ground units of a plot (a plot is 50). */
const RIM = 7;

/*
 * The top view: the grid of S × S plots (in W) with its top left corner at (FX, FY), room for the column numbers above
 * it. The diamond turns into it by one linear map: a grid point at (X0, TOP) + ((c - r) / 2, (c + r) / 4) has to land on
 * (FX, FY) + S (c, r), which the matrix S [[1, 2], [-1, 2]] (and a shift) does. Labels get the inverse, to stay upright.
 */
const S = 0.65;
const FX = (BW - COLS * S) / 2;
const FY = 0.3;
const FLAT = `translate(${((FX - S * X0 - 2 * S * TOP) / BW) * 100}%, ${((FY + S * X0 - 2 * S * TOP) / BH) * 100}%) matrix(${S}, ${-S}, ${2 * S}, ${2 * S}, 0, 0)`;
const UNFLAT = `matrix(${1 / (2 * S)}, ${1 / (4 * S)}, ${-1 / (2 * S)}, ${1 / (4 * S)}, 0, 0)`;
/** How long turning between the views takes (style.css: .board transitions). */
const MORPH_MS = 500;

export class BoardView {
  readonly el: HTMLElement;
  private cells: Cell[] = [];
  private shown: number[] = new Array<number>(TILES).fill(EMPTY);
  private first = true;
  private flat = prefs.get('lq.view') === 'flat';
  private views: HTMLButtonElement[] = [];
  private morphing = 0;

  constructor(private onPick: (tile: number) => void) {
    const groundLayer = h('div', { class: 'ground' });
    const city = h('div', { class: 'city' });
    const tags = h('div', { class: 'tags' });
    for (let t = 0; t < TILES; t++) {
      const r = Math.floor(t / COLS);
      const c = t % COLS;
      const [x, y] = at(r + 1, c); // the plot's left corner
      const lot = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      lot.setAttribute('class', 'lot');
      lot.setAttribute('viewBox', '0 0 100 50');
      lot.setAttribute('aria-hidden', 'true');
      const label = h('span', { class: 'label' }, tileLabel(t));
      const el = h('button', { class: 'cell', type: 'button', data: { t }, attrs: { tabindex: -1 } }, lot, label);
      Object.assign(el.style, { left: pct(x, BW), top: pct(y - 0.25, BH), width: pct(1, BW), height: pct(0.5, BH) });
      el.addEventListener('click', () => this.onPick(t));
      const bld = h('span', { class: 'bld' });
      const spot = h('span', { class: 'spot', data: { t } }, bld);
      Object.assign(spot.style, { left: pct(x, BW), top: pct(y - 0.75, BH), width: pct(1, BW), height: pct(1, BH) });
      const tag = h('span', { class: 'tag', attrs: { 'aria-hidden': 'true', hidden: true } }, tileLabel(t));
      Object.assign(tag.style, { left: pct(x + 0.5, BW), top: pct(y, BH) });
      this.cells.push({ el, lot, label, spot, bld, tag, lotKey: '', labelKey: '', key: '', ghost: '', rise: 0 });
      groundLayer.append(el);
      tags.append(tag);
    }
    // The city in depth order: the further down and to the right on the board, the further in front.
    const order = Array.from({ length: TILES }, (_, t) => t).sort((a, b) => depth(a) - depth(b) || a - b);
    for (const t of order) city.append(this.cells[t].spot);

    // The names of the columns and rows: along the front edges of the diamond, above and left of the flat grid.
    const axisAt = (iso: [number, number], flat: [number, number]) => ({
      '--ix': pct(iso[0], BW),
      '--iy': pct(iso[1], BH),
      '--fx': pct(flat[0], BW),
      '--fy': pct(flat[1], BH),
    });
    const axis = [
      ...Array.from({ length: COLS }, (_, c) => {
        const [x, y] = at(ROWS, c + 0.5);
        return h('span', { class: 'axis ax-col', style: axisAt([x - 0.14, y + 0.16], [FX + (c + 0.5) * S, FY - 0.15]) }, String(c + 1));
      }),
      ...ROW_LETTERS.split('').map((l, r) => {
        const [x, y] = at(r + 0.5, COLS);
        return h('span', { class: 'axis ax-row', style: axisAt([x + 0.14, y + 0.16], [FX - 0.18, FY + (r + 0.5) * S]) }, l);
      }),
    ];
    const view = (flat: boolean, name: string) => {
      const b = h('button', { class: 'view-btn', type: 'button', onclick: () => this.setView(flat), attrs: { 'aria-label': tr(flat ? 'view.flat' : 'view.iso'), title: `${tr(flat ? 'view.flat' : 'view.iso')} (V)` } }, icon(name, 16));
      this.views.push(b);
      return b;
    };
    // Zoomed in (two fingers, zoom.ts): under the switch a button that shows the whole board again.
    const unzoom = h('button', { class: 'view-btn', type: 'button', hidden: true, onclick: () => zoom.reset(true), attrs: { 'aria-label': tr('view.zoomOut'), title: tr('view.zoomOut') } }, icon('zoomOut', 16));
    const toggle = h('div', { class: 'view-toggle', attrs: { role: 'group', 'aria-label': tr('view.label') } }, view(false, 'cube'), view(true, 'grid'), unzoom);
    this.el = h('div', { class: 'board', style: { 'aspect-ratio': `${BW} / ${BH}`, '--flat': FLAT, '--unflat': UNFLAT }, attrs: { role: 'grid' } });
    const stage = h('div', { class: 'stage' }, ...slab(), groundLayer, city, tags, ...axis);
    this.el.append(stage, toggle);
    const zoom = pinchZoom(this.el, stage, (zoomed) => {
      this.el.classList.toggle('zoomed', zoomed);
      unzoom.hidden = !zoomed;
    });
    this.setView(this.flat, false);
  }

  /** Switch between the city (isometric) and the top view; remembered for next time. */
  setView(flat: boolean, animate = true): void {
    if (animate && flat !== this.flat) {
      // While the ground turns the names hide (they'd turn along) and the city sinks away or rises back.
      this.el.classList.add('morph');
      clearTimeout(this.morphing);
      this.morphing = window.setTimeout(() => this.el.classList.remove('morph'), MORPH_MS);
    }
    this.flat = flat;
    this.el.classList.toggle('flat', flat);
    this.views.forEach((b, i) => b.setAttribute('aria-pressed', String((i === 1) === flat)));
    prefs.set('lq.view', flat ? 'flat' : 'iso');
  }

  toggleView(): void {
    this.setView(!this.flat);
  }

  /** Where tile `t` is on the screen (for effects): its plot. */
  cellRect(t: number): DOMRect {
    return this.cells[t].el.getBoundingClientRect();
  }

  /** Where the headquarters of company `chain` is now, -1 if it doesn't exist. */
  headquartersOf(chain: number): number {
    return headquarters(this.shown)[chain] ?? -1;
  }

  /**
   * Draw `s`; `origin` is the tile changes ripple out from (the last placed tile), -1 for none; `wait` (ms) holds the
   * changes back (while a tile flies to the board).
   */
  update(s: BoardState, origin = -1, wait = 0): void {
    const sizes = chainSizes(s.board);
    const hq = headquarters(s.board);
    const delays = this.first ? null : rippleDelays(this.shown, s.board, origin);
    for (let t = 0; t < TILES; t++) {
      const cell = this.cells[t];
      const { el, spot } = cell;
      const v = s.board[t];
      const before = this.shown[t];
      const mine = s.hand.has(t);
      const selected = t === s.selected;
      const isChain = v >= 0 && v < CHAIN_COUNT;
      let cls = 'cell';
      if (v === LOOSE) cls += ' loose';
      else if (isChain) cls += ' chain';
      else cls += ' empty';
      if (mine) cls += ` mine k-${s.hand.get(t)}`;
      if (selected) cls += ' selected';
      if (t === s.last) cls += ' last';
      el.className = cls;
      if (isChain) el.style.setProperty('--c', CHAINS[v].color);
      else el.style.removeProperty('--c');
      el.tabIndex = mine && s.interactive ? 0 : -1;
      el.disabled = !(mine && s.interactive);
      el.setAttribute('aria-label', cellLabel(t, v, mine));
      cell.tag.hidden = !mine;
      if (mine) cell.tag.className = `tag k-${s.hand.get(t)}${selected ? ' selected' : ''}${s.interactive ? ' live' : ''}`;

      // The plot: one shared plot (no street between) for the buildings of a company that join up.
      const join = isChain ? joins(s.board, t) : 0;
      const lotKey = String(join);
      if (lotKey !== cell.lotKey) {
        cell.lotKey = lotKey;
        cell.lot.innerHTML = lotShape(join);
      }

      // The name on the plot; in the top view a company's plot shows its letter (the headquarters also its size).
      const isHq = isChain && hq[v] === t;
      const labelKey = isChain ? `${v}.${isHq ? sizes[v] : ''}` : '';
      if (labelKey !== cell.labelKey) {
        cell.labelKey = labelKey;
        if (isChain) cell.label.replaceChildren(CHAINS[v].mark, ...(isHq ? [h('small', null, String(sizes[v]))] : []));
        else cell.label.textContent = tileLabel(t);
      }

      // The building: redrawn only when it changes (a headquarters grows with its company, a block with its
      // neighbours, and a building as the plots behind it fill up).
      spot.classList.toggle('loose', v === LOOSE);
      if (isChain) spot.style.setProperty('--c', CHAINS[v].color);
      else spot.style.removeProperty('--c');
      let spec: BuildingSpec | null = null;
      if (v === LOOSE) spec = { kind: LOOSE, seed: t, room: room(s.board, t) };
      else if (isChain) {
        spec = { kind: v, hq: isHq ? hqStoreys(sizes[v]) : 0, safe: isHq && sizes[v] >= RULES.safeSize, seed: t, join, room: room(s.board, t) };
      }
      const key = spec ? `${spec.kind}.${spec.hq ?? 0}.${spec.safe ? 1 : 0}.${join}.${spec.room ?? ''}` : '';
      if (key !== cell.key) {
        cell.key = key;
        const b = spec ? building(spec, true) : null;
        cell.bld.innerHTML = b?.svg ?? '';
        if (b) place(spot, b);
        else for (const k of ['--bh', '--gy', '--mx', '--my']) spot.style.removeProperty(k);
        // The same building, now higher (or lower): it grows to its new height, after whatever caused it.
        const was = cell.rise;
        cell.rise = b?.rise ?? 0;
        if (b && delays && before === v && was > 0 && Math.abs(b.rise - was) > 4) {
          spot.style.setProperty('--from', String(was / b.rise));
          spot.style.setProperty('--delay', `${wait + 250}ms`);
          spot.classList.remove('pop', 'wash', 'grow');
          void spot.offsetWidth; // restart the animation
          spot.classList.add('grow');
        }
      }

      // The letter of the company (painted on the lit wall), and the badge on its headquarters.
      let mark = spot.querySelector<HTMLElement>(':scope > .mark');
      if (isChain) {
        if (!mark) spot.append((mark = h('span', { class: 'mark' })));
        mark.textContent = CHAINS[v].mark;
      } else mark?.remove();
      let badge = spot.querySelector<HTMLElement>('.badge');
      if (isChain && hq[v] === t) {
        if (!badge) spot.append((badge = h('span', { class: 'badge' })));
        badge.replaceChildren(...(sizes[v] >= RULES.safeSize ? [icon('lock', 10)] : []), String(sizes[v]));
        badge.classList.toggle('safe', sizes[v] >= RULES.safeSize);
      } else badge?.remove();

      // The selected tile: a see-through preview of what would stand there.
      const ghostKind = selected ? (s.preview === 99 ? NEW_COMPANY : s.preview >= 0 && s.preview < CHAIN_COUNT ? s.preview : LOOSE) : -1;
      const ghost = ghostKind >= 0 ? `${ghostKind}.${room(s.board, t) ?? ''}` : '';
      if (selected) el.style.setProperty('--pc', ghostKind === NEW_COMPANY ? 'var(--accent)' : ghostKind === LOOSE ? 'var(--stone)' : CHAINS[ghostKind].color);
      else el.style.removeProperty('--pc');
      if (ghost !== cell.ghost) {
        cell.ghost = ghost;
        spot.querySelector('.bld-ghost')?.remove();
        if (ghostKind >= 0) {
          const b = building({ kind: ghostKind, seed: t, room: room(s.board, t) }, true);
          const g = h('span', { class: `bld-ghost${ghostKind === NEW_COMPANY ? ' new' : ghostKind === LOOSE ? ' loose' : ''}` });
          place(g, b);
          if (ghostKind < CHAIN_COUNT) {
            g.style.setProperty('--c', CHAINS[ghostKind].color);
            g.append(h('span', { class: 'mark' }, CHAINS[ghostKind].mark));
          }
          g.insertAdjacentHTML('afterbegin', b.svg);
          spot.append(g);
        }
      }

      if (delays && before !== v) {
        spot.style.setProperty('--delay', `${delays[t] + wait}ms`);
        el.style.setProperty('--delay', `${delays[t] + wait}ms`);
        spot.classList.remove('pop', 'wash', 'grow');
        el.classList.remove('flash');
        void spot.offsetWidth; // restart the animation
        spot.classList.add(before === EMPTY ? 'pop' : 'wash');
        el.classList.add('flash');
      } else if (!delays && v !== EMPTY) {
        // Opening a game: the city rises in a wave from the back.
        spot.style.setProperty('--delay', `${depth(t) * 35}ms`);
        spot.classList.add('pop');
      }
    }
    this.shown = s.board.slice();
    this.first = false;
  }
}

/**
 * How high the building on tile `t` may rise (BuildingSpec.room) so that no empty plot disappears behind it. A plot
 * dr rows and dc columns behind it shows 25 (dr + dc) higher on the screen, (dc - dr) / 2 plots to the side; the ones
 * straight behind (dc = dr) and half a plot to the side (|dc - dr| = 1, which only the building's side corners reach,
 * some 19 lower than its back) are in its way. LOW when an empty one is right behind it (the plot above, to the left or
 * diagonally behind it); otherwise up to just under the name of the nearest empty one further back; no limit if none.
 */
function room(board: readonly number[], t: number): number | undefined {
  const r = Math.floor(t / COLS);
  const c = t % COLS;
  let room = Infinity;
  for (let dr = 0; dr <= r; dr++) {
    for (let dc = Math.max(0, dr - 1); dc <= Math.min(c, dr + 1); dc++) {
      if (dr + dc === 0 || board[(r - dr) * COLS + (c - dc)] !== EMPTY) continue;
      if (dr + dc <= 2) return LOW;
      room = Math.min(room, 25 * (dr + dc) - 8 + (dr === dc ? 0 : 19));
    }
  }
  return room === Infinity ? undefined : room;
}

/** How far in front tile `t` stands (row + column). */
function depth(t: number): number {
  return Math.floor(t / COLS) + (t % COLS);
}

/** The sides on which tile `t` joins a neighbour of the same company (JOIN_*). */
function joins(board: readonly number[], t: number): number {
  const v = board[t];
  const r = Math.floor(t / COLS);
  const c = t % COLS;
  let j = 0;
  if (c > 0 && board[t - 1] === v) j |= JOIN_W;
  if (c < COLS - 1 && board[t + 1] === v) j |= JOIN_E;
  if (r > 0 && board[t - COLS] === v) j |= JOIN_N;
  if (r < ROWS - 1 && board[t + COLS] === v) j |= JOIN_S;
  return j;
}

/** A plot (in its button's 100 × 50 drawing): a slab with a kerb at the front, running on to the joined neighbours. */
function lotShape(join: number): string {
  const s = (side: number) => (join & side ? 0 : STREET);
  const u0 = -25 + s(JOIN_W);
  const u1 = 25 - s(JOIN_E);
  const v0 = -25 + s(JOIN_N);
  const v1 = 25 - s(JOIN_S);
  const top = [ground(u0, v0), ground(u1, v0), ground(u1, v1), ground(u0, v1)].join(' ');
  const k = 2.5; // the kerb
  const down = (p: string) => p.replace(/,([-\d.]+)$/, (_, y: string) => `,${Number(y) + k}`);
  const kerbs = [
    join & JOIN_S ? '' : `<polygon class="kerb" points="${ground(u0, v1)} ${ground(u1, v1)} ${down(ground(u1, v1))} ${down(ground(u0, v1))}"/>`,
    join & JOIN_E ? '' : `<polygon class="kerb dark" points="${ground(u1, v1)} ${ground(u1, v0)} ${down(ground(u1, v0))} ${down(ground(u1, v1))}"/>`,
  ].join('');
  return `${kerbs}<polygon class="top" points="${top}"/>`;
}

/** The board itself: a slab of street with a thick edge at the front, and (behind it) the glow when it's your turn. */
function slab(): SVGSVGElement[] {
  const p = (r: number, c: number): string => {
    const [x, y] = at(r, c);
    return `${Math.round(x * 1000) / 10},${Math.round(y * 1000) / 10}`;
  };
  // RIM ground units around the grid, in rows and columns (a plot is 50).
  const e = RIM / 50;
  const n = p(-e, -e);
  const east = p(-e, COLS + e);
  const s = p(ROWS + e, COLS + e);
  const w = p(ROWS + e, -e);
  const T = 9;
  const down = (pt: string) => pt.replace(/,([-\d.]+)$/, (_, y: string) => `,${Number(y) + T}`);
  const svg = (cls: string, inner: string) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    el.setAttribute('class', cls);
    el.setAttribute('viewBox', `0 0 ${BW * 100} ${BH * 100}`);
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = inner;
    return el;
  };
  return [
    svg('slab-glow', `<polygon points="${n} ${east} ${down(east)} ${down(s)} ${down(w)} ${w}"/>`),
    svg(
      'slab',
      `<polygon class="side" points="${w} ${s} ${down(s)} ${down(w)}"/>` +
        `<polygon class="side dark" points="${s} ${east} ${down(east)} ${down(s)}"/>` +
        `<polygon class="street" points="${n} ${east} ${s} ${w}"/>`,
    ),
  ];
}

/** Tell CSS how building `b` stands on its plot: its height, where it stands, where its letter goes. */
function place(el: HTMLElement, b: Building): void {
  el.style.setProperty('--bh', `${b.height}%`);
  el.style.setProperty('--gy', `${b.ground}%`);
  el.style.setProperty('--mx', `${b.mark.x}%`);
  el.style.setProperty('--my', `${b.mark.y}%`);
}

function cellLabel(t: number, v: number, mine: boolean): string {
  const what = v === LOOSE ? '■' : v >= 0 && v < CHAIN_COUNT ? CHAINS[v].name : '';
  return `${tileLabel(t)}${what ? ` ${what}` : ''}${mine ? ' ★' : ''}`;
}

/** Per company, the building with the most neighbours of the same company (its headquarters, for the badge). */
function headquarters(board: readonly number[]): number[] {
  const best = new Array<number>(CHAIN_COUNT).fill(-1);
  const score = new Array<number>(CHAIN_COUNT).fill(-1);
  for (let t = 0; t < TILES; t++) {
    const c = board[t];
    if (c < 0 || c >= CHAIN_COUNT) continue;
    const n = neighbors(t).filter((x) => board[x] === c).length;
    if (n > score[c]) {
      score[c] = n;
      best[c] = t;
    }
  }
  return best;
}

/** How long (ms) each changed cell waits before it changes: rippling outward from `origin` over changed cells. */
function rippleDelays(before: readonly number[], after: readonly number[], origin: number): number[] {
  const delays = new Array<number>(TILES).fill(0);
  if (origin < 0) return delays;
  const dist = new Array<number>(TILES).fill(-1);
  dist[origin] = 0;
  const todo = [origin];
  while (todo.length) {
    const t = todo.shift()!;
    for (const n of neighbors(t)) {
      if (dist[n] < 0 && (before[n] !== after[n] || after[n] !== EMPTY)) {
        dist[n] = dist[t] + 1;
        todo.push(n);
      }
    }
  }
  for (let t = 0; t < TILES; t++) delays[t] = Math.max(0, dist[t]) * 60;
  return delays;
}
