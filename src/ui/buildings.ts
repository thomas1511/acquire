import { CHAINS, LOOSE } from '../config';

/**
 * The buildings on the board, drawn as SVG in an isometric view: seen from a corner, so two walls (the lit one on the
 * left, the shaded one on the right) and the roof, standing on a diamond-shaped footprint.
 * Every company has its own building, so companies differ by shape as well as by colour and letter:
 *   idirect a shop with an awning, JobQ an office, Buro Eigenwijs a gabled office, Yournalist a domed newsroom,
 *   Keydesign a studio with a slanted glass roof, Linku a glass tower, Notizy a stepped tower.
 * Loose buildings are small grey houses. Cheap companies build low, expensive ones high. A company's headquarters is
 * wider and taller, gains storeys as the company grows and flies a flag (gold once the company is safe).
 * On the board a building joins its neighbours of the same company: on those sides its walls run to the edge of its
 * cell, so a company becomes one block of terraced buildings (towers stand on a shared base).
 * Colours come from CSS (.bld in style.css): --c is the company colour; the windows follow day and night.
 */

/** One storey. Units: a cell's diamond on the board is 100 wide, so on the ground a cell is 50 by 50. */
const FH = 13;
/** Half a cell on the ground. */
const CELL = 25;
/** Half the width of a street: a plot is the cell minus this on every side that doesn't join a neighbour. */
export const STREET = 3;
/** On the board, a building's drawing ends at the front corner of its cell: this far below the middle of the cell. */
const PLOT = CELL;
/**
 * The room for a building with an empty plot right behind it (see BuildingSpec.room): it stays low, one storey with a
 * low roof, so the name in the middle of that plot (50 up on the screen) stays in sight.
 */
export const LOW = 42;

/** The preview of a company about to be founded (board.ts). */
export const NEW_COMPANY = 99;

/** The sides where a building joins its neighbour of the same company: the column before and after, the row above and below. */
export const JOIN_W = 1;
export const JOIN_E = 2;
export const JOIN_N = 4;
export const JOIN_S = 8;

export interface BuildingSpec {
  /** A company (0–6), LOOSE, or NEW_COMPANY. */
  kind: number;
  /** Extra storeys of a headquarters; 0 (or absent) for an ordinary building. */
  hq?: number;
  /** A headquarters of a safe company: a gold flag. */
  safe?: boolean;
  /** Which windows are dark at night (any number; the tile is a good one). */
  seed?: number;
  /** The sides it joins its neighbours on (JOIN_*). */
  join?: number;
  /**
   * How high it may rise on the screen above the middle of its plot, flag and antenna included, so the plots behind it
   * stay in sight (absent: as high as it likes). LOW or less: the low version; otherwise it loses storeys until it fits.
   */
  room?: number;
}

export interface Building {
  svg: string;
  /** The drawing's height in % of its width (on the board: of the cell's diamond). */
  height: number;
  /** Where the company's letter goes (the middle of the lit wall), in % of the width: from the left and from the bottom. */
  mark: { x: number; y: number };
  /** Where the building stands (the middle of its footprint), in % of the height from the top. */
  ground: number;
  /** How high it rises above the middle of its plot (flag and antenna included), in the units of its drawing. */
  rise: number;
}

type Pt = [number, number];

const r1 = (v: number): string => String(Math.round(v * 10) / 10);

/** The isometric projection: u runs to the lower right, v to the lower left, z up; (0, 0, 0) is at x = 50, y = 0. */
const iso = (u: number, v: number, z: number): Pt => [50 + u - v, (u + v) / 2 - z];

/** A footprint: u0..u1 by v0..v1. On the board u runs along a row (the columns) and v along a column (the rows). */
interface Foot {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

/** A footprint of a × b around the middle (moved by du, dv). */
const foot = (a: number, b = a, du = 0, dv = 0): Foot => ({ u0: du - a / 2, u1: du + a / 2, v0: dv - b / 2, v1: dv + b / 2 });

class Pen {
  readonly out: string[] = [];
  top = 0;
  bottom = 0;
  /** Where a flag goes: the highest point of the roof. */
  peak: Pt = [50, 0];
  /** Where the company's letter goes. */
  mark: Pt = [50, 0];

  constructor(private seed: number) {}

  see(y: number): void {
    this.top = Math.min(this.top, y);
    this.bottom = Math.max(this.bottom, y);
  }

  poly(cls: string, pts: Pt[]): void {
    for (const p of pts) this.see(p[1]);
    this.out.push(`<polygon class="${cls}" points="${pts.map((p) => `${r1(p[0])},${r1(p[1])}`).join(' ')}"/>`);
  }

  path(cls: string, d: string, top: number): void {
    this.see(top);
    this.out.push(`<path class="${cls}" d="${d}"/>`);
  }

  circle(cls: string, cx: number, cy: number, r: number): void {
    this.see(cy - r);
    this.out.push(`<circle class="${cls}" cx="${r1(cx)}" cy="${r1(cy)}" r="${r1(r)}"/>`);
  }

  line(cls: string, x1: number, y1: number, x2: number, y2: number): void {
    this.see(Math.min(y1, y2));
    this.out.push(`<line class="${cls}" x1="${r1(x1)}" y1="${r1(y1)}" x2="${r1(x2)}" y2="${r1(y2)}"/>`);
  }

  /** The lit wall of a footprint (facing the lower left), from z0 up; along it runs from its left corner. */
  left(f: Foot, z0 = 0): Face {
    return new Face(this, iso(f.u0, f.v1, z0), [1, 0.5], f.u1 - f.u0, -f.u0, false);
  }

  /** The shaded wall (facing the lower right), from z0 up; along it runs from its front corner. */
  right(f: Foot, z0 = 0): Face {
    return new Face(this, iso(f.u1, f.v1, z0), [1, -0.5], f.v1 - f.v0, f.v1, true);
  }

  /** A block on footprint `f` from z0 to z1: both walls and (unless `roof` is false) the flat roof. */
  box(f: Foot, z0: number, z1: number, roof = true): { left: Face; right: Face } {
    const left = this.left(f, z0);
    const right = this.right(f, z0);
    left.quad('f', 0, 0, left.len, z1 - z0);
    right.quad('s', 0, 0, right.len, z1 - z0);
    if (roof) this.roof(f, z1, 't');
    this.peak = iso((f.u0 + f.u1) / 2, (f.v0 + f.v1) / 2, z1);
    return { left, right };
  }

  /** A flat roof: the footprint at height z. */
  roof(f: Foot, z: number, cls: string): void {
    this.poly(cls, [iso(f.u0, f.v0, z), iso(f.u1, f.v0, z), iso(f.u1, f.v1, z), iso(f.u0, f.v1, z)]);
  }

  /** Whether window `i` is dark at night: about one in four, fixed per building. */
  dark(i: number): boolean {
    const v = Math.sin(this.seed * 12.9898 + i * 78.233) * 43758.5453;
    return v - Math.floor(v) < 0.26;
  }

  /** A flag on the peak, on a pole this high. */
  flag(safe: boolean, pole = 17): void {
    const [x, y] = this.peak;
    this.line('pole', x, y, x, y - pole);
    this.poly(safe ? 'flag gold' : 'flag', [[x, y - pole], [x + 13, y - pole + 3.5], [x, y - pole + 7]]);
  }
}

/** A wall: draws in its own coordinates (along it from its left end, and up) onto the screen. */
class Face {
  constructor(
    private pen: Pen,
    private o: Pt,
    private dir: Pt,
    /** How long the wall is. */
    readonly len: number,
    /** Where along it the middle of the cell is (doors and letters go there, also on a wall that runs on). */
    readonly mid: number,
    /** The shaded wall: its windows are a bit darker. */
    private shaded: boolean,
  ) {}

  at(x: number, y: number): Pt {
    return [this.o[0] + this.dir[0] * x, this.o[1] + this.dir[1] * x - y];
  }

  poly(cls: string, pts: Pt[]): void {
    this.pen.poly(cls, pts.map(([x, y]) => this.at(x, y)));
  }

  quad(cls: string, x: number, y: number, w: number, h: number): void {
    this.poly(cls, [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
  }

  /** A circle on the wall (an ellipse on the screen). */
  circle(cls: string, x: number, y: number, r: number): void {
    const [cx, cy] = this.at(x, y);
    this.pen.see(cy - r);
    this.pen.out.push(`<circle class="${cls}" r="${r1(r)}" transform="matrix(1 ${this.dir[1]} 0 1 ${r1(cx)} ${r1(cy)})"/>`);
  }

  /** Windows on storeys `from`..`to - 1` (0 is the ground floor) of the whole wall; as many columns as fit. */
  windows(from: number, to: number, tall = false, cols = Math.max(1, Math.round(this.len / 12.5))): void {
    const ww = Math.min(10, (this.len - 6) / cols - 3);
    const wh = tall ? FH - 4 : 7;
    const gap = (this.len - cols * ww) / (cols + 1);
    const cls = (i: number) => (this.pen.dark(i) ? 'w2' : 'w') + (this.shaded ? ' dim' : '');
    for (let f = from; f < to; f++) {
      const y = f * FH + (FH - wh) / 2;
      for (let c = 0; c < cols; c++) this.quad(cls(f * 7 + c + (this.shaded ? 3 : 0)), gap + c * (ww + gap), y, ww, wh);
    }
  }

  /** A door on the ground floor, in the middle of the cell. */
  door(dw = 8, at = this.mid): void {
    this.quad('d', at - dw / 2, 0, dw, FH - 2.5);
  }

  /** Mark the middle of storey `floor` (in the middle of the cell) as the place for the company's letter. */
  markAt(floor: number): void {
    this.pen.mark = this.at(this.mid, (floor + 0.5) * FH);
  }
}

/** The SVG for one building; `plot`: standing on a cell of the board (its bottom is the cell's front corner), or tight (an icon). */
export function building(spec: BuildingSpec, plot = false): Building {
  // Too high for its room? Take storeys off (a headquarters' extra ones first) until it fits.
  let p = draw(spec, 0);
  for (let cut = 1; spec.room !== undefined && p.top < -spec.room && cut <= 8; cut++) p = draw(spec, cut);
  const top = Math.floor(p.top) - 2;
  const bottom = plot ? PLOT : Math.ceil(p.bottom) + 1;
  const height = bottom - top;
  return {
    svg: `<svg viewBox="0 ${top} 100 ${height}" aria-hidden="true" focusable="false">${p.out.join('')}</svg>`,
    height,
    mark: { x: p.mark[0], y: bottom - p.mark[1] },
    ground: (-top / height) * 100,
    rise: -p.top,
  };
}

/** Draw `spec` with `cut` storeys fewer than it would have (see building). */
function draw(spec: BuildingSpec, cut: number): Pen {
  const hq = spec.hq ?? 0;
  const join = spec.join ?? 0;
  const low = (spec.room ?? Infinity) <= LOW;
  const p = new Pen(spec.seed ?? 0);
  const g = hq ? 4 : 0;
  /** How many storeys: `base` plus a headquarters' extra ones, less the ones cut off, at least `min`; low: just `min`. */
  const storeys = (base: number, min = 1) => (low ? min : Math.max(min, base + hq - cut));
  /** Footprint `f`, running on to the edge of the cell on the sides where it joins a neighbour. */
  const ext = (f: Foot): Foot => ({
    u0: join & JOIN_W ? -CELL : f.u0,
    u1: join & JOIN_E ? CELL : f.u1,
    v0: join & JOIN_N ? -CELL : f.v0,
    v1: join & JOIN_S ? CELL : f.v1,
  });
  // The shadow on the ground, to the right (the light comes from the upper left).
  const shadow = (f: Foot) => p.poly('sh', [iso(f.u0 + 4, f.v0 - 2, 0), iso(f.u1 + 4, f.v0 - 2, 0), iso(f.u1 + 4, f.v1 - 2, 0), iso(f.u0 + 4, f.v1 - 2, 0)]);
  /**
   * A gable roof over footprint `f` from height h, its ridge running front to back and its gable on the lit wall. Both
   * halves show, the left one lit. Next to a joined neighbour the eaves stop at the edge (a valley between the roofs).
   */
  const gable = (f: Foot, h: number, rise: number) => {
    const a = f.u1 - f.u0;
    const um = (f.u0 + f.u1) / 2;
    const k = rise / (a / 2);
    const el = join & JOIN_W ? 0 : 2.5;
    const er = join & JOIN_E ? 0 : 2.5;
    const back = join & JOIN_N ? f.v0 : f.v0 - 1;
    const front = join & JOIN_S ? f.v1 : f.v1 + 2;
    p.left(f).poly('f', [[0, 0], [a, 0], [a, h], [a / 2, h + rise], [0, h]]);
    p.poly('t', [iso(f.u0 - el, back, h - el * k), iso(um, back, h + rise), iso(um, front, h + rise), iso(f.u0 - el, front, h - el * k)]);
    p.poly('r', [iso(um, back, h + rise), iso(f.u1 + er, back, h - er * k), iso(f.u1 + er, front, h - er * k), iso(um, front, h + rise)]);
    p.peak = iso(um, f.v1, h + rise);
  };

  switch (spec.kind) {
    case 0: {
      // idirect: a shop. A big window and a striped awning downstairs, a flat roof with a parapet.
      const f = ext(foot(40 + g, 30 + g));
      const floors = storeys(2);
      const h = floors * FH + 3;
      shadow(f);
      const { left, right } = p.box(f, 0, h, false);
      p.roof(f, h, 't');
      const rim = (on: number) => (join & on ? 0 : 3);
      p.roof({ u0: f.u0 + rim(JOIN_W), u1: f.u1 - rim(JOIN_E), v0: f.v0 + rim(JOIN_N), v1: f.v1 - rim(JOIN_S) }, h, 'r');
      left.windows(1, floors);
      right.windows(0, floors, false, 2);
      left.quad('w', left.mid - 16, 2, 22, FH - 4.5);
      left.door(8, left.mid + 11);
      left.markAt(low ? 0 : 1);
      // The awning sticks out of the lit wall over the shop window (and runs on along a row of shops).
      if (!(join & JOIN_S)) {
        const out = 6;
        const stripes = Math.max(4, Math.round(left.len / 6));
        for (let i = 0; i < stripes; i++) {
          const ua = f.u0 + (left.len * i) / stripes;
          const ub = f.u0 + (left.len * (i + 1)) / stripes;
          p.poly(i % 2 ? 'aw' : 'awc', [iso(ua, f.v1, FH + 1), iso(ub, f.v1, FH + 1), iso(ub, f.v1 + out, FH - 4), iso(ua, f.v1 + out, FH - 4)]);
        }
        if (!(join & JOIN_E)) p.poly('awc', [iso(f.u1, f.v1, FH + 1), iso(f.u1, f.v1 + out, FH - 4), iso(f.u1, f.v1, FH - 4)]);
      }
      break;
    }
    case 1: {
      // JobQ: an office with a unit on the roof.
      const f = ext(foot(38 + g));
      const floors = storeys(3);
      const h = floors * FH + 2;
      shadow(f);
      const { left, right } = p.box(f, 0, h);
      left.windows(low ? 0 : 1, floors);
      right.windows(0, floors);
      left.door(11);
      left.markAt(low ? 0 : 1);
      const peak = p.peak;
      p.box(foot(14, 11, -6, -5), h, h + (low ? 4 : 7));
      p.peak = peak;
      break;
    }
    case 2: {
      // Buro Eigenwijs: a gabled office (a pointed roof, a round window in the gable).
      const f = ext(foot(38 + g, 36 + g));
      const floors = storeys(3);
      const h = floors * FH;
      const rise = low ? 9 : 15;
      shadow(f);
      const right = p.right(f);
      right.quad('s', 0, 0, right.len, h);
      gable(f, h, rise);
      const left = p.left(f);
      left.circle('w', left.len / 2, h + rise * 0.4, low ? 2.2 : 3.2);
      left.windows(1, floors);
      right.windows(0, floors, false, Math.max(2, Math.round(right.len / 16)));
      left.door();
      left.markAt(low ? 0 : 1);
      break;
    }
    case 3: {
      // Yournalist: a newsroom with a dome.
      const f = ext(foot(38 + g));
      const floors = storeys(3);
      const h = floors * FH + 2;
      shadow(f);
      const { left, right } = p.box(f, 0, h, false);
      p.roof(f, h, 'r');
      left.windows(low ? 0 : 1, floors);
      right.windows(0, floors);
      left.door();
      left.markAt(low ? 0 : 1);
      // A hemisphere on the roof: its outline is an ellipse √2 r wide and √1.5 r high, its base one √2 r by r/√2.
      const r = low ? 9 + g / 4 : 13 + g / 3;
      const [cx, cy] = iso(0, 0, h);
      const rx = r * Math.SQRT2;
      const top = r * Math.sqrt(1.5);
      const base = r * Math.SQRT1_2;
      p.path('t', `M${r1(cx - rx)},${r1(cy)} A${r1(rx)},${r1(top)} 0 0 1 ${r1(cx + rx)},${r1(cy)} A${r1(rx)},${r1(base)} 0 0 1 ${r1(cx - rx)},${r1(cy)} Z`, cy - top);
      p.path('hl', `M${r1(cx - rx * 0.62)},${r1(cy - top * 0.45)} A${r1(rx * 0.7)},${r1(top * 0.7)} 0 0 1 ${r1(cx - rx * 0.1)},${r1(cy - top * 0.86)}`, cy - top);
      p.circle('f', cx, cy - top - 1.5, low ? 2 : 2.6);
      p.peak = [cx, cy - top - 3];
      break;
    }
    case 4: {
      // Keydesign: a studio with a slanted roof and a glass strip in it (a row of them: a sawtooth roof).
      const f = ext(foot(38 + g));
      const floors = storeys(3);
      const h = floors * FH;
      // Low, the slant stops just under the room (its high side is at the back, which joining moves further back).
      const s = low ? Math.max(3, Math.min(9, LOW - h + (f.u0 + f.v0) / 2)) : 17;
      shadow(f);
      const a = f.u1 - f.u0;
      const left = p.left(f);
      const right = p.right(f);
      right.quad('s', 0, 0, right.len, h);
      left.poly('f', [[0, 0], [a, 0], [a, h], [0, h + s]]);
      const z = (u: number) => h + (s * (f.u1 - u)) / a;
      p.poly('t', [iso(f.u0, f.v0, z(f.u0)), iso(f.u1, f.v0, h), iso(f.u1, f.v1, h), iso(f.u0, f.v1, z(f.u0))]);
      const ga = f.u0 + a * 0.28;
      const gb = f.u0 + a * 0.5;
      p.poly('w', [iso(ga, f.v0 + 4, z(ga)), iso(gb, f.v0 + 4, z(gb)), iso(gb, f.v1 - 4, z(gb)), iso(ga, f.v1 - 4, z(ga))]);
      left.windows(1, floors);
      right.windows(0, floors, false, Math.max(2, Math.round(right.len / 16)));
      left.door();
      left.markAt(low ? 0 : 1);
      p.peak = iso(f.u0 + 4, (f.v0 + f.v1) / 2, z(f.u0 + 4));
      break;
    }
    case 5: {
      // Linku: a glass tower with an antenna; joined towers stand on a shared base.
      const core = foot(28 + g);
      const floors = storeys(5, 2);
      const h = floors * FH + (low ? 0 : 2);
      const base = join ? (low ? 1 : 2) * FH : 0;
      shadow(join ? ext(foot(40)) : core);
      if (join) {
        const b = p.box(ext(foot(40)), 0, base);
        b.left.windows(0, base / FH, true);
        b.right.windows(0, base / FH, true);
        b.left.door(10);
      }
      const { left, right } = p.box(core, base, h);
      p.roof(foot(28 + g - 6), h, 'r');
      left.windows(0, floors - base / FH, true);
      right.windows(0, floors - base / FH, true);
      if (!join) left.door(10);
      left.markAt(join ? 0 : low ? 0 : 1);
      if (!hq) {
        const [ax, ay] = p.peak;
        const mast = low ? 7 : 13;
        p.line('pole', ax, ay, ax, ay - mast);
        p.circle('tip', ax, ay - mast, 2);
      }
      break;
    }
    case 6: {
      // Notizy: a stepped tower with a spire; the lowest step joins its neighbours.
      const f = ext(foot(40 + g));
      const lower = storeys(2);
      const h = lower * FH;
      shadow(f);
      const base = p.box(f, 0, h);
      base.left.windows(1, lower);
      base.right.windows(0, lower);
      base.left.door();
      base.left.markAt(low ? 0 : 1);
      // Low: one step on top; otherwise two.
      const mid = p.box(foot(26 + g), h, h + (low ? 1 : 2) * FH);
      mid.left.windows(0, low ? 1 : 2);
      mid.right.windows(0, low ? 1 : 2);
      if (!low) {
        const top = p.box(foot(14 + g), h + 2 * FH, h + 3 * FH);
        top.left.windows(0, 1);
        top.right.windows(0, 1);
      }
      if (!hq) {
        const [sx, sy] = p.peak;
        const spire = low ? 7 : 12;
        p.poly('t', [[sx - 3, sy], [sx, sy - spire], [sx + 3, sy]]);
      }
      break;
    }
    case NEW_COMPANY: {
      // A company about to be founded: an office with a star.
      const f = foot(38);
      const h = low ? FH + 9 : 3 * FH + 2;
      shadow(f);
      const { left, right } = p.box(f, 0, h);
      left.windows(0, 1);
      right.windows(0, low ? 1 : 3, false, 2);
      const cx = left.len / 2;
      const cy = low ? h * 0.72 : h * 0.6;
      const [big, small] = low ? [5.5, 2.5] : [10, 4.5];
      left.poly(
        'star',
        Array.from({ length: 10 }, (_, i) => {
          const a = (Math.PI / 5) * i + Math.PI / 2;
          const rr = i % 2 ? small : big;
          return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)] as Pt;
        }),
      );
      left.markAt(low ? 0 : 1);
      break;
    }
    default: {
      // A loose building: a small grey house.
      const f = foot(32, 28);
      const h = low ? FH + 2 : FH + 5;
      shadow(f);
      const right = p.right(f);
      right.quad('s', 0, 0, right.len, h);
      gable(f, h, low ? 9 : 12);
      const left = p.left(f);
      left.quad('w', 3, 4, 7, 7);
      left.quad('w', left.len - 10, 4, 7, 7);
      left.door(7);
      right.quad('w dim', right.len / 2 - 4, 4, 8, 7);
      left.markAt(0);
    }
  }
  if (hq) p.flag(spec.safe === true, low ? 9 : 17);
  return p;
}

/** Extra storeys for a headquarters: one, plus one at 6 and at 11 buildings (safe). */
export function hqStoreys(size: number): number {
  return 1 + (size >= 6 ? 1 : 0) + (size >= 11 ? 1 : 0);
}

/** A building as an element for the interface (company lists, choices, the logo): `.bld-icon` with its colour set. */
export function buildingIcon(kind: number, opts: { hq?: number; safe?: boolean; seed?: number } = {}): HTMLElement {
  const el = document.createElement('span');
  el.className = `bld-icon${kind === LOOSE ? ' loose' : ''}`;
  el.setAttribute('aria-hidden', 'true');
  if (kind >= 0 && kind < CHAINS.length) el.style.setProperty('--c', CHAINS[kind].color);
  el.innerHTML = building({ kind, ...opts }).svg;
  return el;
}
