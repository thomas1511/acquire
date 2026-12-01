/**
 * The players as investors: a cast of illustrated characters (src/ui/cast/NN.webp), painted like the loading-screen art
 * of an open-world crime game: semi-realistic, fine ink outlines, cel shading with soft gradients, lit from the left like
 * the buildings. Each is a chest-up bust with the head turned three quarters towards the left (towards the building in
 * a scene), on a transparent background, 576×720.
 *
 * A name always gets the same investor, on every device (from a hash of the name). Within one game no two players
 * share a face: castSeats() tells this module who's at the table, and a name that collides moves to the next free one.
 *
 * investorEl: the whole bust (the foreground of a scene). portraitEl: the head in a rounded square frame (the players'
 * bar, the turn banner, the lists).
 */

const FILES = import.meta.glob<string>('./cast/*.webp', { eager: true, query: '?url', import: 'default' });

/**
 * The cast, in file order: who it is, and where the head is for the small frames: [x of the head's centre, y where the
 * crop starts], as fractions of the image's width and height (the crop is a square of 0.6 × the width).
 */
const CAST: readonly (readonly [who: string, x: number, y: number])[] = [
  ['banker, sixties, silver hair, navy pinstripe three-piece suit', 0.489, 0.011],
  ['raider, forties, black bob, charcoal power suit', 0.489, -0.003],
  ['fifties, shaved head, grey beard, camel overcoat', 0.497, 0],
  ['real-estate mogul, aviator sunglasses, tan suit', 0.493, 0],
  ['tech founder, late twenties, turtleneck and blazer', 0.51, 0.025],
  ['thirties, long black hair, cream blazer', 0.512, 0.047],
  ['forties, side parting, moustache, purple tie', 0.491, 0.022],
  ['fifties, grey-streaked curls, emerald blazer', 0.482, 0.007],
  ['thirties, red hair in a bun, glasses, green suit', 0.548, -0.011],
  ['trader, thirties, braces and a loose tie', 0.484, 0.004],
  ['matriarch, seventies, white updo, pearls', 0.522, -0.003],
  ['forties, black beard, black suit, no tie', 0.499, 0.022],
  ['forties, blond, navy blazer, open collar', 0.511, 0.014],
  ['thirties, afro, burgundy suit, gold hoops', 0.497, 0],
  ['sixties, bald, tortoiseshell glasses, bow tie', 0.514, 0.054],
  ['heiress, twenties, platinum blond, leather jacket', 0.505, 0.018],
  ['private equity, fifties, grey stubble, navy suit', 0.48, 0.007],
  ['sixties, grey hair, black suit, thin tie', 0.507, 0.039],
  ['forties, auburn waves, navy suit, silk scarf', 0.492, 0.014],
  ['venture capitalist, thirties, man bun, linen blazer', 0.529, 0.025],
  ['forties, short curls, double-breasted suit, pink shirt', 0.487, -0.018],
  ['sixties, silver pixie cut, black glasses, turtleneck', 0.506, -0.011],
  ['forties, blond buzz cut, black on black', 0.499, 0.025],
  ['forties, side braid, maroon blazer', 0.483, -0.003],
  ['oilman, sixties, white moustache, bolo tie', 0.501, -0.007],
  ['twenties, short twists, grey suit, gold chain', 0.507, 0.025],
  ['twenties, high ponytail, white suit', 0.53, -0.007],
  ['fifties, bald, goatee, purple suit', 0.465, 0.022],
];
const URLS = Object.keys(FILES)
  .sort()
  .map((k) => FILES[k]);
/** The backdrop of the small frames, one per investor (muted, so the face carries the colour). */
const BACK = ['#d3dee8', '#e6dfcf', '#d6e2d3', '#e6d6d9', '#dcd8e8', '#e8dacb', '#d1e3e2'];
const CROP = 0.6;

/** FNV-1a: the same number for the same name. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (const ch of text.trim().toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const own = (name: string): number => hash(name || '?') % CAST.length;

/** Who's at the table (names in seat order), and the faces that gives them. */
let seats: () => readonly string[] = () => [];
let table = new Map<string, number>();
let tableKey = '';

/** The game on screen: its players' names, in seat order. A later seat whose face is taken gets the next free one. */
export function castSeats(names: () => readonly string[]): void {
  seats = names;
  tableKey = '\0';
}

function castOf(name: string): number {
  const names = seats();
  const key = names.join('\n');
  if (key !== tableKey) {
    tableKey = key;
    table = new Map();
    const taken = new Set<number>();
    for (const n of names) {
      if (table.has(n)) continue;
      let i = own(n);
      while (taken.has(i) && taken.size < CAST.length) i = (i + 1) % CAST.length;
      taken.add(i);
      table.set(n, i);
    }
  }
  return table.get(name) ?? own(name);
}

const pct = (n: number) => `${Math.round(n * 10000) / 100}%`;

/** The investor for `name` as HTML. `head`: the head on its backdrop (fills a square `.portrait`); else the bust. */
export function portrait(name: string, head = true): string {
  const i = castOf(name);
  const src = URLS[i];
  if (!head) return `<img src="${src}" alt="" width="576" height="720" decoding="async" draggable="false">`;
  const [, x, y] = CAST[i];
  // The image is 1/CROP frames wide; shift it so the crop square sits in the frame (the frame is square, so top % works).
  const left = -(x - CROP / 2) / CROP;
  const top = -(y * 1.25) / CROP;
  return `<span class="face" style="--back:${BACK[i % BACK.length]}"><img src="${src}" alt="" decoding="async" draggable="false" style="width:${pct(1 / CROP)};left:${pct(left)};top:${pct(top)}"></span>`;
}

/** A portrait as a framed element (`.portrait`, sized by CSS). */
export function portraitEl(name: string, cls = ''): HTMLElement {
  const el = document.createElement('span');
  el.className = `portrait${cls ? ` ${cls}` : ''}`;
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = portrait(name);
  return el;
}

/** The player as the investor in the foreground of a scene: the whole bust, a cut-out. */
export function investorEl(name: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'investor';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = portrait(name, false);
  return el;
}
