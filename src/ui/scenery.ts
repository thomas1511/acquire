/**
 * The companies' buildings for the scenes (cinematic.ts), drawn like a game cutscene: a low camera on the pavement in
 * two-point perspective, flat-shaded faces with ink outlines, glass with reflections, low detail. Each company has its
 * own building (the same kinds as on the board, buildings.ts): idirect a shop with an awning and a billboard, JobQ an
 * office with ribbon windows, Buro Eigenwijs a gabled office, Yournalist a newsroom with a barrel roof, Keydesign a
 * studio with a slanted roof, Linku a glass tower on a podium, Notizy a stepped art-deco tower.
 *
 * The buildings are modelled as boxes and prisms in 3D, projected, culled and drawn far to near; the colours come from
 * CSS (.scn in style.css, from --c), so one drawing serves every colour.
 */

type V3 = [number, number, number];
interface Decal {
  pts: V3[];
  cls: string;
  /** A letter on a sign: drawn in the plane of the decal. */
  text?: string;
}
interface Face {
  pts: V3[];
  n: V3;
  cls: string;
  decals: Decal[];
}
interface Obj {
  faces: Face[];
  /** Drawn before (−1) or after (1) everything else, e.g. the pavement and the lamp post. */
  order: number;
}

const FLOOR = 3.4;

class Model {
  readonly objs: Obj[] = [];
  add(faces: Face[], order = 0): void {
    this.objs.push({ faces, order });
  }
}

type Box = ReturnType<typeof box>;

/** A box from (x0, y0, z0) to (x1, y1, z1); the front is z0 (towards the camera), the right side x1. */
function box(m: Model, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, mat: string, order = 0) {
  const face = (pts: V3[], n: V3, side: string): Face => ({ pts, n, cls: `${mat} ${side}`, decals: [] });
  const faces = {
    front: face([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], [0, 0, -1], 'f'),
    right: face([[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]], [1, 0, 0], 's'),
    left: face([[x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1]], [-1, 0, 0], 'f'),
    back: face([[x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1]], [0, 0, 1], 's'),
    top: face([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], [0, 1, 0], 't'),
    bottom: face([[x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0]], [0, -1, 0], 'b'),
  };
  m.add(Object.values(faces), order);
  return { ...faces, x0, x1, y0, y1, z0, z1 };
}

/** A prism: a profile in the x–y plane (counter-clockwise) from z0 to z1. The front face gets `front` as material. */
function prism(m: Model, profile: [number, number][], z0: number, z1: number, mat: string, front = mat): Face {
  const n = profile.length;
  const frontFace: Face = { pts: profile.map(([x, y]) => [x, y, z0] as V3).reverse(), n: [0, 0, -1], cls: `${front} f`, decals: [] };
  const faces: Face[] = [frontFace, { pts: profile.map(([x, y]) => [x, y, z1] as V3), n: [0, 0, 1], cls: `${mat} s`, decals: [] }];
  for (let i = 0; i < n; i++) {
    const [ax, ay] = profile[i];
    const [bx, by] = profile[(i + 1) % n];
    const len = Math.hypot(bx - ax, by - ay) || 1;
    const nx = (by - ay) / len;
    const ny = -(bx - ax) / len;
    faces.push({ pts: [[ax, ay, z0], [ax, ay, z1], [bx, by, z1], [bx, by, z0]], n: [nx, ny, 0], cls: `${mat} ${ny > 0.35 ? 't' : nx >= 0 ? 's' : 'f'}`, decals: [] });
  }
  m.add(faces);
  return frontFace;
}

/** A rectangle on a box's front (u along x) or right side (u along z), v up from the box's bottom. */
function on(b: Box, side: 'front' | 'right', u0: number, v0: number, u1: number, v1: number, cls: string, text?: string): void {
  const y0 = b.y0 + v0;
  const y1 = b.y0 + v1;
  const pts: V3[] =
    side === 'front'
      ? [[b.x0 + u0, y0, b.z0], [b.x0 + u1, y0, b.z0], [b.x0 + u1, y1, b.z0], [b.x0 + u0, y1, b.z0]]
      : [[b.x1, y0, b.z0 + u0], [b.x1, y0, b.z0 + u1], [b.x1, y1, b.z0 + u1], [b.x1, y1, b.z0 + u0]];
  b[side].decals.push({ pts, cls: `${cls} ${side === 'front' ? 'f' : 's'}`, text });
}

interface Grid {
  /** Height (from the box's bottom) where the first row starts, and how many rows. */
  from: number;
  rows: number;
  cols: number;
  margin?: number;
  /** Window size as a share of its cell. */
  w?: number;
  h?: number;
  row?: number;
  /** Sills under the windows. */
  sills?: boolean;
}

/** A grid of windows, every other one catching the light. */
function windows(b: Box, side: 'front' | 'right', g: Grid): void {
  const len = side === 'front' ? b.x1 - b.x0 : b.z1 - b.z0;
  const margin = g.margin ?? 1.2;
  const row = g.row ?? FLOOR;
  const cell = (len - 2 * margin) / g.cols;
  const w = cell * (g.w ?? 0.58);
  const h = row * (g.h ?? 0.56);
  for (let r = 0; r < g.rows; r++) {
    const v0 = g.from + r * row + (row - h) * 0.55;
    for (let c = 0; c < g.cols; c++) {
      const u0 = margin + c * cell + (cell - w) / 2;
      if (g.sills !== false) on(b, side, u0 - 0.18, v0 - 0.28, u0 + w + 0.18, v0, 'trim');
      on(b, side, u0, v0, u0 + w, v0 + h, 'glass');
      if ((r + c) % 3 === 0) shine(b, side, u0, v0, w, h);
    }
  }
}

/** A light streak across a pane. */
function shine(b: Box, side: 'front' | 'right', u0: number, v0: number, w: number, h: number): void {
  const y0 = b.y0 + v0;
  const y1 = y0 + h;
  const at = (u: number, y: number): V3 => (side === 'front' ? [b.x0 + u, y, b.z0] : [b.x1, y, b.z0 + u]);
  b[side].decals.push({ pts: [at(u0 + w * 0.12, y0), at(u0 + w * 0.42, y0), at(u0 + w * 0.88, y1), at(u0 + w * 0.58, y1)], cls: 'shine' });
}

/** Vertical strips (pilasters, mullions) at the edges of `cols` columns. */
function strips(b: Box, side: 'front' | 'right', cols: number, width: number, cls: string, v0 = 0, v1 = b.y1 - b.y0, margin = 1.2): void {
  const len = side === 'front' ? b.x1 - b.x0 : b.z1 - b.z0;
  const cell = (len - 2 * margin) / cols;
  for (let c = 0; c <= cols; c++) {
    const u = margin + c * cell;
    on(b, side, u - width / 2, v0, u + width / 2, v1, cls);
  }
}

/** Horizontal bands (floor lines). */
function bands(b: Box, side: 'front' | 'right', from: number, rows: number, height: number, cls: string, row = FLOOR): void {
  const len = side === 'front' ? b.x1 - b.x0 : b.z1 - b.z0;
  for (let r = 0; r <= rows; r++) on(b, side, 0, from + r * row - height / 2, len, from + r * row + height / 2, cls);
}

/** A sign plate with the company's letter. */
function sign(b: Box, side: 'front' | 'right', u: number, v: number, size: number, letter: string): void {
  on(b, side, u - 0.15, v - 0.15, u + size + 0.15, v + size + 0.15, 'ink');
  on(b, side, u, v, u + size, v + size, 'plate', letter);
}

/** A street lamp at (x, z). */
function lamp(m: Model, x: number, z: number, height = 6.5): void {
  box(m, x - 0.14, x + 0.14, 0, height, z - 0.14, z + 0.14, 'metal', 1);
  box(m, x - 0.14, x + 1.6, height - 0.25, height, z - 0.14, z + 0.14, 'metal', 1);
  box(m, x + 1.1, x + 1.7, height - 0.55, height - 0.25, z - 0.3, z + 0.3, 'lampglow', 1);
}

/** The pavement under a building and a kerb in front. */
function pavement(m: Model, x0: number, x1: number, z0: number, z1: number): void {
  box(m, x0, x1, -0.35, 0, z0, z1, 'walk', -1);
}

/** The model for company `kind` and how to look at it. */
function model(kind: number, letter: string): { m: Model; look: View } {
  const m = new Model();
  switch (kind) {
    case 0: {
      // idirect: a shop with an awning and a billboard on the roof.
      const W = 18;
      const D = 11;
      const H = 7.8;
      pavement(m, -5, W + 5, -5, D + 2);
      const b = box(m, 0, W, 0, H, 0, D, 'wall');
      on(b, 'front', 0, 0, W, 3.5, 'base');
      on(b, 'front', 0.8, 0.35, 6.6, 3.0, 'glass');
      on(b, 'front', 7.2, 0.35, 12.6, 3.0, 'glass');
      shine(b, 'front', 0.8, 0.35, 5.8, 2.65);
      shine(b, 'front', 7.2, 0.35, 5.4, 2.65);
      on(b, 'front', 13.3, 0, 15.3, 2.9, 'door');
      on(b, 'front', 15.9, 0.35, 17.3, 3.0, 'glass');
      windows(b, 'front', { from: 4.0, rows: 1, cols: 5, h: 0.62 });
      on(b, 'right', 0, 0, D, 3.5, 'base');
      windows(b, 'right', { from: 0.2, rows: 1, cols: 2, h: 0.6 });
      windows(b, 'right', { from: 4.0, rows: 1, cols: 3, h: 0.62 });
      const awning = box(m, 0.4, W - 0.4, 3.0, 3.55, -2.3, 0, 'awn');
      for (let i = 0; i < 12; i++) if (i % 2) on(awning, 'front', (i * (W - 0.8)) / 12, 0, ((i + 1) * (W - 0.8)) / 12, 0.55, 'stripe');
      box(m, -0.3, W + 0.3, H, H + 0.6, -0.3, D + 0.3, 'trim');
      // The billboard.
      box(m, 6.2, 6.5, H + 0.6, H + 2.4, 5, 5.3, 'metal');
      box(m, 11.5, 11.8, H + 0.6, H + 2.4, 5, 5.3, 'metal');
      const board = box(m, 4.5, 13.5, H + 2.4, H + 6.4, 4.7, 5.0, 'trim');
      on(board, 'front', 0.35, 0.35, 8.65, 3.65, 'plate');
      sign(board, 'front', 3.4, 0.75, 2.4, letter);
      lamp(m, -2.5, -3.6);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.5, eye: 1.6, dist: 34 } };
    }
    case 1: {
      // JobQ: an office with ribbon windows and units on the roof.
      const W = 16;
      const D = 13;
      const H = 5 * FLOOR + 0.4;
      pavement(m, -5, W + 5, -6, D + 2);
      const b = box(m, 0, W, 0, H, 0, D, 'wall');
      on(b, 'front', 0, 0, W, 3.7, 'base');
      on(b, 'front', 0.6, 0.3, 5.8, 3.0, 'glass');
      on(b, 'front', 10.2, 0.3, 15.4, 3.0, 'glass');
      shine(b, 'front', 0.6, 0.3, 5.2, 2.7);
      on(b, 'front', 6.5, 0, 9.5, 3.0, 'door');
      for (let r = 0; r < 4; r++) {
        const v = 4.4 + r * FLOOR;
        for (const side of ['front', 'right'] as const) {
          const len = side === 'front' ? W : D;
          on(b, side, 0.7, v - 0.25, len - 0.7, v, 'trim');
          on(b, side, 0.7, v, len - 0.7, v + 1.9, 'glass');
          for (let u = 0.7; u <= len - 0.7 + 0.01; u += (len - 1.4) / 6) on(b, side, u - 0.1, v, u + 0.1, v + 1.9, 'mullion');
          if (r % 2 === 0) shine(b, side, len * 0.3, v, len * 0.25, 1.9);
        }
      }
      on(b, 'right', 0, 0, D, 3.7, 'base');
      windows(b, 'right', { from: 0.2, rows: 1, cols: 3, h: 0.7 });
      box(m, 5.7, 10.3, 3.0, 3.35, -1.6, 0, 'trim');
      sign(b, 'front', 7.25, 3.05, 1.5, letter);
      box(m, -0.3, W + 0.3, H, H + 0.55, -0.3, D + 0.3, 'trim');
      box(m, 2, 6, H + 0.55, H + 2.0, 6, 9.5, 'roof');
      box(m, 9.5, 12, H + 0.55, H + 1.5, 5, 8, 'roof');
      lamp(m, -2.5, -3.8);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.52, eye: 1.6, dist: 44 } };
    }
    case 2: {
      // Buro Eigenwijs: a gabled office with pilasters.
      const W = 14;
      const D = 15;
      const H = 5 * FLOOR + 0.6;
      pavement(m, -5, W + 5, -6, D + 2);
      const b = box(m, 0, W, 0, H, 0, D, 'wall');
      on(b, 'front', 0, 0, W, 3.8, 'base');
      strips(b, 'front', 4, 0.55, 'trim', 3.8, H);
      windows(b, 'front', { from: 3.9, rows: 4, cols: 4 });
      on(b, 'front', 5.6, 0, 8.4, 3.0, 'door');
      on(b, 'front', 1.0, 0.5, 4.4, 3.0, 'glass');
      on(b, 'front', 9.6, 0.5, 13.0, 3.0, 'glass');
      on(b, 'right', 0, 0, D, 3.8, 'base');
      strips(b, 'right', 4, 0.5, 'trim', 3.8, H);
      windows(b, 'right', { from: 3.9, rows: 4, cols: 4 });
      windows(b, 'right', { from: 0.3, rows: 1, cols: 4, h: 0.62 });
      bands(b, 'front', 3.8, 0, 0.4, 'trim');
      bands(b, 'right', 3.8, 0, 0.4, 'trim');
      const gable = prism(m, [[-0.6, H], [W + 0.6, H], [W / 2, H + 6]], -0.5, D + 0.5, 'roofc', 'wall');
      const disc = Array.from({ length: 14 }, (_, i) => {
        const a = (Math.PI * 2 * i) / 14;
        return [W / 2 + Math.cos(a) * 1.15, H + 2.1 + Math.sin(a) * 1.15, -0.5] as V3;
      });
      gable.decals.push({ pts: disc, cls: 'glass f' });
      sign(b, 'front', 6.25, 3.15, 1.5, letter);
      lamp(m, -2.5, -3.8);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.5, eye: 1.6, dist: 46 } };
    }
    case 3: {
      // Yournalist: a newsroom with a barrel roof and a big fan window.
      const W = 17;
      const D = 13;
      const H = 4 * FLOOR + 0.6;
      pavement(m, -5, W + 5, -6, D + 2);
      const b = box(m, 0, W, 0, H, 0, D, 'wall');
      on(b, 'front', 0, 0, W, 3.8, 'base');
      strips(b, 'front', 5, 0.5, 'trim', 3.8, H);
      windows(b, 'front', { from: 3.9, rows: 3, cols: 5 });
      on(b, 'front', 6.8, 0, 10.2, 3.2, 'door');
      on(b, 'front', 0.9, 0.5, 5.8, 3.0, 'glass');
      on(b, 'front', 11.2, 0.5, 16.1, 3.0, 'glass');
      shine(b, 'front', 11.2, 0.5, 4.9, 2.5);
      on(b, 'right', 0, 0, D, 3.8, 'base');
      windows(b, 'right', { from: 3.9, rows: 3, cols: 4 });
      windows(b, 'right', { from: 0.3, rows: 1, cols: 4, h: 0.62 });
      box(m, -0.3, W + 0.3, H, H + 0.5, -0.3, D + 0.3, 'trim');
      const arc: [number, number][] = [[-0.2, H + 0.5], [W + 0.2, H + 0.5]];
      for (let i = 1; i < 10; i++) {
        const a = (Math.PI * i) / 10;
        arc.push([W / 2 + Math.cos(a) * (W / 2 + 0.2), H + 0.5 + Math.sin(a) * 5.5]);
      }
      const roof = prism(m, arc, -0.2, D + 0.2, 'dome', 'trim');
      const fan: V3[] = [[W / 2 - 4.6, H + 0.9, -0.2], [W / 2 + 4.6, H + 0.9, -0.2]];
      for (let i = 1; i < 10; i++) {
        const a = (Math.PI * i) / 10;
        fan.push([W / 2 + Math.cos(a) * 4.6, H + 0.9 + Math.sin(a) * 3.9, -0.2]);
      }
      roof.decals.push({ pts: fan, cls: 'glass f' });
      for (let i = 1; i < 5; i++) {
        const a = (Math.PI * i) / 5;
        roof.decals.push({ pts: [[W / 2 - 0.08, H + 0.9, -0.2], [W / 2 + 0.08, H + 0.9, -0.2], [W / 2 + Math.cos(a) * 4.6, H + 0.9 + Math.sin(a) * 3.9, -0.2]], cls: 'mullion f' });
      }
      sign(b, 'front', 7.75, 3.4, 1.5, letter);
      lamp(m, -2.5, -3.8);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.5, eye: 1.6, dist: 46 } };
    }
    case 4: {
      // Keydesign: a studio with a slanted roof and tall glass.
      const W = 16;
      const D = 13;
      const H = 5 * FLOOR + 0.4;
      pavement(m, -5, W + 5, -6, D + 2);
      const b = box(m, 0, W, 0, H, 0, D, 'wall');
      on(b, 'front', 0, 0, W, 3.7, 'base');
      on(b, 'front', 0.7, 0.3, 9.5, 3.1, 'glass');
      shine(b, 'front', 0.7, 0.3, 8.8, 2.8);
      on(b, 'front', 10.4, 0, 13, 3.0, 'door');
      for (let c = 0; c < 3; c++) {
        on(b, 'front', 0.9 + c * 5, 4.3, 0.9 + c * 5 + 4.2, H - 0.6, 'glass');
        for (let r = 1; r < 4; r++) on(b, 'front', 0.9 + c * 5, 4.3 + r * FLOOR - 0.1, 0.9 + c * 5 + 4.2, 4.3 + r * FLOOR + 0.1, 'mullion');
        shine(b, 'front', 0.9 + c * 5, 4.3, 4.2, H - 4.9);
      }
      on(b, 'right', 0, 0, D, 3.7, 'base');
      windows(b, 'right', { from: 3.9, rows: 4, cols: 3, w: 0.75 });
      const roof = prism(m, [[-0.3, H], [W + 0.3, H], [W + 0.3, H + 0.6], [-0.3, H + 6.5]], -0.3, D + 0.3, 'trim', 'wall');
      roof.decals.push({ pts: [[0.9, H + 0.6, -0.3], [W - 1.2, H + 0.6, -0.3], [0.9, H + 5.2, -0.3]], cls: 'glass f' });
      sign(b, 'front', 11.0, 3.2, 1.4, letter);
      lamp(m, -2.5, -3.8);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.5, eye: 1.6, dist: 48 } };
    }
    case 5: {
      // Linku: a glass tower on a stone podium, with an antenna.
      const W = 20;
      const D = 17;
      pavement(m, -5, W + 5, -6, D + 2);
      const base = box(m, 0, W, 0, 7.2, 0, D, 'wall');
      on(base, 'front', 0.8, 0.3, 8.2, 3.2, 'glass');
      on(base, 'front', 11.8, 0.3, 19.2, 3.2, 'glass');
      on(base, 'front', 8.8, 0, 11.2, 3.0, 'door');
      shine(base, 'front', 0.8, 0.3, 7.4, 2.9);
      windows(base, 'front', { from: 3.6, rows: 1, cols: 6, w: 0.7 });
      windows(base, 'right', { from: 0.2, rows: 2, cols: 5, w: 0.7 });
      sign(base, 'front', 9.3, 3.15, 1.4, letter);
      box(m, -0.3, W + 0.3, 7.2, 7.7, -0.3, D + 0.3, 'trim');
      const top = 7.7 + 11 * FLOOR;
      const t = box(m, 2.5, W - 2.5, 7.7, top, 2.5, D - 2.5, 'glass');
      for (const side of ['front', 'right'] as const) {
        const len = side === 'front' ? W - 5 : D - 5;
        for (let u = 0; u <= len + 0.01; u += len / 6) on(t, side, u - 0.12, 0, u + 0.12, top - 7.7, 'mullion');
        bands(t, side, 0, 11, 0.16, 'mullion');
        const at = (u: number, y: number): V3 => (side === 'front' ? [t.x0 + u, y, t.z0] : [t.x1, y, t.z0 + u]);
        t[side].decals.push({ pts: [at(len * 0.1, 7.7), at(len * 0.38, 7.7), at(len * 0.95, top - 2), at(len * 0.67, top - 2)], cls: 'shine' });
      }
      box(m, 2.2, W - 2.2, top, top + 0.7, 2.2, D - 2.2, 'trim');
      box(m, W / 2 - 1.5, W / 2 + 1.5, top + 0.7, top + 2.2, D / 2 - 1.5, D / 2 + 1.5, 'roof');
      box(m, W / 2 - 0.15, W / 2 + 0.15, top + 2.2, top + 9, D / 2 - 0.15, D / 2 + 0.15, 'metal');
      box(m, W / 2 - 0.3, W / 2 + 0.3, top + 9, top + 9.6, D / 2 - 0.3, D / 2 + 0.3, 'beacon');
      lamp(m, -2.5, -3.8);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.5, eye: 1.6, dist: 66 } };
    }
    default: {
      // Notizy: a stepped art-deco tower with a spire.
      const W = 18;
      const D = 16;
      pavement(m, -5, W + 5, -6, D + 2);
      const h1 = 6 * FLOOR + 0.6;
      const a = box(m, 0, W, 0, h1, 0, D, 'wall');
      on(a, 'front', 0, 0, W, 3.8, 'base');
      on(a, 'front', 7.2, 0, 10.8, 3.4, 'door');
      on(a, 'front', 1, 0.5, 6.2, 3.1, 'glass');
      on(a, 'front', 11.8, 0.5, 17, 3.1, 'glass');
      strips(a, 'front', 5, 0.7, 'trim', 3.8, h1);
      windows(a, 'front', { from: 3.9, rows: 5, cols: 5, w: 0.5, sills: false });
      on(a, 'right', 0, 0, D, 3.8, 'base');
      strips(a, 'right', 4, 0.7, 'trim', 3.8, h1);
      windows(a, 'right', { from: 3.9, rows: 5, cols: 4, w: 0.5, sills: false });
      sign(a, 'front', 8.25, 3.55, 1.5, letter);
      box(m, -0.3, W + 0.3, h1, h1 + 0.5, -0.3, D + 0.3, 'trim');
      const h2 = h1 + 0.5 + 3 * FLOOR;
      const b = box(m, 2.5, W - 2.5, h1 + 0.5, h2, 2.5, D - 2.5, 'wall');
      strips(b, 'front', 4, 0.6, 'trim', 0, h2 - h1 - 0.5);
      windows(b, 'front', { from: 0.2, rows: 3, cols: 4, w: 0.5, sills: false });
      strips(b, 'right', 3, 0.6, 'trim', 0, h2 - h1 - 0.5);
      windows(b, 'right', { from: 0.2, rows: 3, cols: 3, w: 0.5, sills: false });
      box(m, 2.2, W - 2.2, h2, h2 + 0.45, 2.2, D - 2.2, 'trim');
      const h3 = h2 + 0.45 + 2 * FLOOR;
      const c = box(m, 5, W - 5, h2 + 0.45, h3, 5, D - 5, 'wall');
      strips(c, 'front', 3, 0.5, 'trim', 0, h3 - h2 - 0.45, 0.8);
      windows(c, 'front', { from: 0.1, rows: 2, cols: 3, w: 0.45, sills: false, margin: 0.8 });
      windows(c, 'right', { from: 0.1, rows: 2, cols: 2, w: 0.45, sills: false, margin: 0.8 });
      box(m, 4.7, W - 4.7, h3, h3 + 0.4, 4.7, D - 4.7, 'trim');
      prism(m, [[W / 2 - 1.6, h3 + 0.4], [W / 2 + 1.6, h3 + 0.4], [W / 2, h3 + 10]], D / 2 - 1.6, D / 2 + 1.6, 'trim');
      lamp(m, -2.5, -3.8);
      return { m, look: { cx: W / 2, cz: D / 2, angle: 0.5, eye: 1.6, dist: 66 } };
    }
  }
}

interface View {
  cx: number;
  cz: number;
  /** Rotation about the vertical axis (radians): the front turns away to the left. */
  angle: number;
  eye: number;
  dist: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/**
 * The order to paint objects in (far to near). Two objects separated by a plane along an axis: the one on the camera's
 * side of it may hide the other, never the other way round, so it's painted later (a cornice on top of a wall is behind
 * the wall when the camera is below it; an awning in front of the wall is in front). The rest by nearest point.
 */
function paintOrder(objs: Obj[], cam: V3, depth: (p: V3) => number): { o: Obj }[] {
  const items = objs.map((o) => {
    const pts = o.faces.flatMap((f) => f.pts);
    const lo = [0, 1, 2].map((k) => Math.min(...pts.map((p) => p[k])));
    const hi = [0, 1, 2].map((k) => Math.max(...pts.map((p) => p[k])));
    return { o, lo, hi, near: Math.min(...pts.map(depth)) };
  });
  const eps = 1e-6;
  /** -1: a before b, 1: b before a, 0: no say. */
  const rel = (a: (typeof items)[number], b: (typeof items)[number]): number => {
    if (a.o.order !== b.o.order) return a.o.order < b.o.order ? -1 : 1;
    for (let k = 0; k < 3; k++) {
      if (a.hi[k] <= b.lo[k] + eps) return cam[k] <= a.hi[k] ? 1 : -1; // a below/left/in front of b along k
      if (b.hi[k] <= a.lo[k] + eps) return cam[k] <= b.hi[k] ? -1 : 1;
    }
    return 0;
  };
  // Kahn's algorithm over "must be painted before", nearest-point depth breaking ties.
  const n = items.length;
  const before = items.map(() => new Set<number>());
  const indeg = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const r = rel(items[i], items[j]);
      const [x, y] = r < 0 ? [i, j] : r > 0 ? [j, i] : [-1, -1];
      if (x >= 0 && !before[x].has(y)) {
        before[x].add(y);
        indeg[y]++;
      }
    }
  const out: { o: Obj }[] = [];
  const done = new Array<boolean>(n).fill(false);
  for (let step = 0; step < n; step++) {
    let pick = -1;
    for (let i = 0; i < n; i++) if (!done[i] && indeg[i] === 0 && (pick < 0 || items[i].near > items[pick].near)) pick = i;
    if (pick < 0) for (let i = 0; i < n; i++) if (!done[i] && (pick < 0 || items[i].near > items[pick].near)) pick = i; // a cycle: farthest first
    done[pick] = true;
    out.push(items[pick]);
    for (const j of before[pick]) indeg[j]--;
  }
  return out;
}

function render(m: Model, v: View): { svg: string; width: number; height: number } {
  const sin = Math.sin(v.angle);
  const cos = Math.cos(v.angle);
  const cam: V3 = [v.cx + v.dist * sin, v.eye, v.cz - v.dist * cos];
  const proj = (p: V3): [number, number, number] => {
    const x = p[0] - v.cx;
    const z = p[2] - v.cz;
    const X = x * cos + z * sin;
    const Z = -x * sin + z * cos + v.dist;
    return [(X / Z) * 100, (-(p[1] - v.eye) / Z) * 100, Z];
  };
  const visible = (f: Face) => {
    const c = f.pts.reduce((s, p) => [s[0] + p[0] / f.pts.length, s[1] + p[1] / f.pts.length, s[2] + p[2] / f.pts.length] as V3, [0, 0, 0] as V3);
    return f.n[0] * (cam[0] - c[0]) + f.n[1] * (cam[1] - c[1]) + f.n[2] * (cam[2] - c[2]) > 1e-6;
  };
  const keyed = paintOrder(m.objs, cam, (p) => proj(p)[2]);
  const out: string[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const pts2 = (pts: V3[]) =>
    pts
      .map((p) => {
        const [x, y] = proj(p);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        return `${r2(x)},${r2(y)}`;
      })
      .join(' ');
  for (const { o } of keyed) {
    const faces = o.faces.filter(visible).sort((a, b) => depth(b) - depth(a));
    for (const f of faces) {
      out.push(`<polygon class="${f.cls}" points="${pts2(f.pts)}"/>`);
      for (const d of f.decals) {
        out.push(`<polygon class="${d.cls} d" points="${pts2(d.pts)}"/>`);
        if (d.text) {
          // The letter in the plane of its sign: map the unit square onto the sign's corners.
          const [bl, br, , tl] = d.pts.map(proj);
          const tr = proj(d.pts[2]);
          void br;
          const a = tr[0] - tl[0];
          const b = tr[1] - tl[1];
          const c = bl[0] - tl[0];
          const dd = bl[1] - tl[1];
          out.push(`<text class="sign-letter" transform="matrix(${r2(a)} ${r2(b)} ${r2(c)} ${r2(dd)} ${r2(tl[0])} ${r2(tl[1])})" x=".5" y=".8" font-size=".78" text-anchor="middle">${d.text}</text>`);
        }
      }
    }
  }
  function depth(f: Face): number {
    return f.pts.reduce((s, p) => s + proj(p)[2], 0) / f.pts.length;
  }
  const pad = (maxX - minX) * 0.02;
  const width = maxX - minX + pad * 2;
  const height = maxY - minY + pad * 2;
  return {
    svg: `<svg class="scn" preserveAspectRatio="xMidYMax meet" viewBox="${r2(minX - pad)} ${r2(minY - pad)} ${r2(width)} ${r2(height)}" aria-hidden="true" focusable="false">${out.join('')}</svg>`,
    width,
    height,
  };
}

const cache = new Map<string, { svg: string; width: number; height: number }>();

/** The scene building of company `kind` (0–6) with its letter: SVG markup and its size (aspect). */
export function sceneBuilding(kind: number, letter: string): { svg: string; width: number; height: number } {
  const key = `${kind}${letter}`;
  let hit = cache.get(key);
  if (!hit) {
    const { m, look } = model(kind, letter);
    hit = render(m, look);
    cache.set(key, hit);
  }
  return hit;
}
