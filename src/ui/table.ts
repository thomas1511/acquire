import { CHAIN_COUNT, CHAIN_SETS, COLS, EMPTY, LOOSE, RULES, TILES, companiesOf } from '../config';
import { groups, settle, tileLabel } from '../core/board';
import { boardValid } from '../core/engine';
import type { OnlineGame } from '../game/host';
import { displayName, money, tr } from '../i18n';
import { call } from '../net/client';
import { type HandScan, NOTES } from '../net/protocol';
import { type Child, confirmDialog, dialog, fill, h, icon, toast } from './dom';
import { miniBoard } from './home';

/**
 * Continuing a game that is being played at a real table (the board game): in the lobby the host enters the board (by
 * tapping the squares, or from a photo the server reads when it can: GameDetail.scan), every player enters the tiles,
 * money and shares they hold, the host says who is on turn, and Start builds the game from that (protocol.ts: `import`,
 * `setup`, `scan`). A photo is only ever a first guess: the player always sees the result and corrects it.
 */

const err = (code: string): void => toast(tr(`error.${code}` as 'error.offline'), 'error');

/** How long reading a photo may take (ms): the model looks at every square. */
const SCAN_TIMEOUT = 130_000;
/** The longest edge of a photo as it is sent (px): enough to read the labels on the squares. */
const PHOTO_BOARD = 2000;
const PHOTO_HAND = 1568;

// ─── The lobby ───────────────────────────────────────────────────────────────

/** Whether the lobby can start: an ordinary one always, one from a real table once every player entered what they hold. */
export function tableReady(host: OnlineGame): boolean {
  const d = host.detail;
  return !d.import || d.seats.every((s, i) => !s.joined || d.import!.ready[i]);
}

/** The lobby's part about the real table: the offer (host), or the board, who entered what, who is on turn. */
export function tableSection(host: OnlineGame): HTMLElement | null {
  const d = host.detail;
  const imp = d.import;
  const isHost = d.you === d.host && d.you >= 0;
  if (!imp) {
    if (!isHost) return null;
    return h(
      'div',
      { class: 'table-offer' },
      h('button', { class: 'btn outline', onclick: () => boardDialog(host) }, icon(d.scan ? 'camera' : 'grid', 16), tr('table.offer')),
      h('p', { class: 'hint' }, tr(d.scan ? 'table.offerHintPhoto' : 'table.offerHint')),
    );
  }
  const companies = companiesOf(d.options);
  const send = async (change: { first?: number; order?: number[]; board?: null }) => {
    const error = await host.send({ t: 'import', id: d.id, ...change });
    if (error) err(error);
  };
  const stop = async () => {
    if (await confirmDialog(tr('table.stopTitle'), tr('table.stopText'), tr('table.stopYes'), tr('back'), true)) void send({ board: null });
  };
  const moveUp = (i: number) => {
    const order = d.seats.map((s) => s.seat);
    [order[i - 1], order[i]] = [order[i], order[i - 1]];
    void send({ order });
  };
  const tiles = imp.board.filter((c) => c !== EMPTY).length;
  const hotels = new Set(imp.board.filter((c) => c >= 0 && c < CHAIN_COUNT)).size;
  const me = d.seats.findIndex((s) => s.seat === d.you && s.joined);
  const mine = imp.mine;

  return h(
    'div',
    { class: 'table-card' },
    h(
      'div',
      { class: 'tc-head' },
      miniBoard(imp.board, companies),
      h(
        'div',
        { class: 'tc-about' },
        h('b', null, tr('table.title')),
        h('span', { class: 'muted small' }, tr('table.count', { tiles, hotels })),
        isHost
          ? h(
              'div',
              { class: 'row' },
              h('button', { class: 'btn small', onclick: () => boardDialog(host) }, tr('table.editBoard')),
              h('button', { class: 'btn ghost small', onclick: () => void stop() }, tr('table.stop')),
            )
          : null,
      ),
    ),
    h(
      'ol',
      { class: 'tc-players' },
      ...d.seats.map((s, i) =>
        h(
          'li',
          { class: s.joined ? '' : 'invited' },
          h('span', { class: 'tc-no' }, String(i + 1)),
          h('span', { class: 'tc-name' }, displayName(s.name)),
          s.joined ? h('span', { class: `tc-state${imp.ready[i] ? ' ready' : ''}` }, imp.ready[i] ? [icon('check', 14), tr('table.ready')] : tr('table.notReady')) : null,
          isHost
            ? h(
                'button',
                { class: `chip${s.seat === imp.first ? ' on' : ''}`, attrs: { 'aria-pressed': s.seat === imp.first }, onclick: () => s.seat !== imp.first && void send({ first: s.seat }) },
                tr('table.first'),
              )
            : s.seat === imp.first
              ? h('span', { class: 'tc-first' }, tr('table.first'))
              : null,
          isHost && d.seats.length > 2
            ? h('button', { class: 'icon-btn tc-up', disabled: i === 0, onclick: () => moveUp(i), attrs: { 'aria-label': tr('table.up') } }, icon('up', 16))
            : null,
        ),
      ),
    ),
    d.seats.length > 2 ? h('p', { class: 'hint' }, tr(isHost ? 'table.orderHintHost' : 'table.orderHint')) : null,
    me < 0
      ? null
      : mine
        ? h(
            'div',
            { class: 'tc-mine' },
            icon('check', 18),
            h('span', null, tr('table.mineSummary', { tiles: mine.hand.length, cash: money(mine.cash), shares: mine.shares.reduce((a, b) => a + b, 0) })),
            h('button', { class: 'btn small', onclick: () => setupDialog(host) }, tr('table.change')),
          )
        : h(
            'div',
            { class: 'tc-mine todo' },
            h('button', { class: 'btn primary wide', onclick: () => setupDialog(host) }, tr('table.mine')),
            h('p', { class: 'hint' }, tr('table.mineHint')),
          ),
  );
}

// ─── A board to tap on ───────────────────────────────────────────────────────

interface Look {
  /** empty, loose, chain, taken (on the board, can't be tapped), mine; plus sel / mate. */
  cls: string;
  color?: string;
  off?: boolean;
}

/** The 12 × 9 squares from above, each a button with its label; `look` says how a square shows, paint() redraws. */
function grid(look: (tile: number) => Look, tap: (tile: number) => void): { el: HTMLElement; paint(): void } {
  const cells = Array.from({ length: TILES }, (_, t) => h('button', { type: 'button', class: 'tg-cell', onclick: () => tap(t) }, tileLabel(t)));
  return {
    el: h('div', { class: 'table-grid', style: { '--cols': String(COLS) } }, ...cells),
    paint() {
      cells.forEach((cell, t) => {
        const l = look(t);
        cell.className = `tg-cell ${l.cls}`;
        cell.style.setProperty('--c', l.color ?? 'transparent');
        cell.disabled = !!l.off;
      });
    },
  };
}

/**
 * Let the player take a photo (or pick one): resolves with it as a JPEG of at most `edge` pixels on its longest side
 * (base64 for the server, a data URL to show), or null when they cancelled or the picture can't be read.
 */
function pickPhoto(edge: number): Promise<{ data: string; url: string } | null> {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true });
    let done = false;
    const finish = (photo: { data: string; url: string } | null) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(photo);
    };
    input.addEventListener('cancel', () => finish(null));
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return finish(null);
      try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
        const canvas = h('canvas', { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const url = canvas.toDataURL('image/jpeg', 0.85);
        finish({ data: url.slice(url.indexOf(',') + 1), url });
      } catch {
        toast(tr('table.photoBad'), 'error');
        finish(null);
      }
    });
    document.body.append(input);
    input.click();
  });
}

/** The photo button with what happens around it: reading (busy), and the photo itself to compare with. */
function photoPart(label: string, edge: number, read: (image: string) => Promise<void>, busyChanged: (busy: boolean) => void): HTMLElement {
  const el = h('div', { class: 'table-photo' });
  let url = '';
  const draw = (busy: boolean) => {
    fill(
      el,
      url ? h('img', { src: url, alt: '' }) : null,
      busy
        ? h('p', { class: 'tp-busy' }, h('span', { class: 'pulse' }), tr('table.reading'))
        : h(
            'button',
            {
              class: `btn ${url ? 'small' : 'outline wide'}`,
              type: 'button',
              onclick: async () => {
                const photo = await pickPhoto(edge);
                if (!photo) return;
                url = photo.url;
                draw(true);
                busyChanged(true);
                await read(photo.data);
                busyChanged(false);
                draw(false);
              },
            },
            icon('camera', 16),
            url ? tr('table.photoAgain') : label,
          ),
      url && !busy ? h('p', { class: 'hint' }, tr('table.photoCheck')) : null,
    );
  };
  draw(false);
  return el;
}

// ─── The host: the board ─────────────────────────────────────────────────────

/** Enter (or correct) what lies on the real board: tap squares, choose each group's company; from a photo when the server reads them. */
export function boardDialog(host: OnlineGame): void {
  const d = host.detail;
  const chains = CHAIN_SETS[companiesOf(d.options)];
  let board = d.import?.board.slice() ?? new Array<number>(TILES).fill(EMPTY);
  let sel = -1;
  let busy = false;

  dialog(tr('table.boardTitle'), (dlg) => {
    dlg.el.classList.add('table-sheet');
    const bar = h('div', { class: 'table-bar' });
    const foot = h('div', { class: 'table-foot' });
    let selGroup: number[] = [];
    const g = grid(
      (t) => {
        const v = board[t];
        const kind = v === EMPTY ? 'empty' : v === LOOSE ? 'loose' : 'chain';
        return { cls: `${kind}${t === sel ? ' sel' : selGroup.includes(t) ? ' mate' : ''}`, color: v >= 0 && v < CHAIN_COUNT ? chains[v].color : undefined, off: busy };
      },
      (t) => {
        if (board[t] === EMPTY) {
          board[t] = LOOSE;
          board = settle(board);
          sel = t;
        } else sel = sel === t ? -1 : t;
        draw();
      },
    );

    const save = async () => {
      const open = groups(board).some((group) => group.length > 1 && board[group[0]] === LOOSE);
      if (open && !(await confirmDialog(tr('table.looseTitle'), tr('table.looseText'), tr('table.looseYes'), tr('back')))) return;
      const error = await host.send({ t: 'import', id: d.id, board });
      if (error) return err(error);
      dlg.close();
    };

    function draw(): void {
      const all = groups(board);
      selGroup = sel >= 0 ? (all.find((group) => group.includes(sel)) ?? []) : [];
      g.paint();
      const used = new Set(board.filter((c) => c >= 0 && c < CHAIN_COUNT));
      const setChain = (chain: number) => {
        for (const t of selGroup) board[t] = chain;
        draw();
      };
      const remove = h(
        'button',
        {
          class: 'btn ghost small',
          type: 'button',
          onclick: () => {
            board[sel] = EMPTY;
            board = settle(board);
            sel = -1;
            draw();
          },
        },
        icon('trash', 14),
        tr('table.remove', { tile: sel >= 0 ? tileLabel(sel) : '' }),
      );
      let content: Child[];
      if (sel < 0) content = [h('p', { class: 'hint' }, tr('table.tapHint'))];
      else if (selGroup.length < 2) content = [h('div', { class: 'tbar-head' }, h('b', null, tr('table.single', { tile: tileLabel(sel) })), remove)];
      else {
        const now = board[sel];
        content = [
          h('div', { class: 'tbar-head' }, h('b', null, tr('table.group', { n: selGroup.length })), remove),
          h(
            'div',
            { class: 'chips' },
            ...chains.map((c, i) =>
              h(
                'button',
                { type: 'button', class: `chip hotel${now === i ? ' on' : ''}`, disabled: used.has(i) && now !== i, style: { '--c': c.color }, onclick: () => setChain(i) },
                h('i', null, c.mark),
                c.name,
              ),
            ),
            h('button', { type: 'button', class: `chip${now === LOOSE ? ' on' : ''}`, onclick: () => setChain(LOOSE) }, tr('table.none')),
          ),
        ];
      }
      fill(bar, ...content);
      const open = all.filter((group) => group.length > 1 && board[group[0]] === LOOSE).length;
      fill(
        foot,
        h('span', { class: 'muted small' }, tr('table.count', { tiles: board.filter((c) => c !== EMPTY).length, hotels: used.size })),
        open ? h('p', { class: 'table-warn' }, tr('table.looseGroups')) : null,
        h(
          'div',
          { class: 'row end' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, tr('cancel')),
          h('button', { class: 'btn primary', type: 'button', disabled: busy || !boardValid(board), onclick: () => void save() }, tr('table.save')),
        ),
      );
    }

    const photo = d.scan
      ? photoPart(
          tr('table.photoBoard'),
          PHOTO_BOARD,
          async (image) => {
            const a = await call<{ board?: unknown }>({ t: 'scan', id: d.id, kind: 'board', image }, SCAN_TIMEOUT);
            if (!a.ok) return err(a.code);
            if (!boardValid(a.data.board)) return err('scan_failed');
            board = a.data.board.slice();
            sel = -1;
            toast(tr('table.scanned', { n: board.filter((c) => c !== EMPTY).length }), 'good');
          },
          (now) => {
            busy = now;
            draw();
          },
        )
      : null;
    draw();
    return [photo, g.el, bar, foot];
  });
}

// ─── Every player: what they hold ────────────────────────────────────────────

/** A number with − and + (and typing): 0 to `max()` (asked on every change: what the others left can change meanwhile). */
function stepper(value: number, max: () => number, label: string, set: (n: number) => void): { el: HTMLElement; put(n: number): void } {
  const input = h('input', { class: 'step-n', type: 'text', inputMode: 'numeric', value: String(value), autocomplete: 'off', attrs: { 'aria-label': label, pattern: '[0-9]*' } });
  const put = (n: number) => {
    const v = Math.max(0, Math.min(max(), Number.isFinite(n) ? Math.floor(n) : 0));
    input.value = String(v);
    set(v);
  };
  input.addEventListener('change', () => put(Number(input.value)));
  input.addEventListener('focus', () => input.select());
  const btn = (name: string, step: number) =>
    h('button', { type: 'button', class: 'icon-btn', onclick: () => put(Number(input.value) + step), attrs: { 'aria-label': `${label} ${step > 0 ? '+' : '−'}` } }, icon(name, 16));
  return { el: h('div', { class: 'counter' }, btn('minus', -1), input, btn('plus', 1)), put };
}

/** A cash amount as the fewest bank notes (how many of each of NOTES). */
function notesOf(cash: number): number[] {
  const out = NOTES.map(() => 0);
  for (let i = NOTES.length - 1; i >= 0; i--) {
    out[i] = Math.floor(cash / NOTES[i]);
    cash -= out[i] * NOTES[i];
  }
  return out;
}

/** Enter the tiles, the bank notes and the shares you hold at the real table (from a photo when the server reads them). */
export function setupDialog(host: OnlineGame): void {
  const d = host.detail;
  const imp = d.import;
  if (!imp) return;
  const chains = CHAIN_SETS[companiesOf(d.options)];
  let hand = imp.mine?.hand.slice() ?? [];
  let notes = notesOf(imp.mine?.cash ?? 0);
  let shares = imp.mine?.shares.slice() ?? new Array<number>(CHAIN_COUNT).fill(0);
  let busy = false;
  const cash = () => notes.reduce((sum, n, i) => sum + n * NOTES[i], 0);

  dialog(tr('table.mineTitle'), (dlg) => {
    dlg.el.classList.add('table-sheet');
    const tilesHead = h('div', { class: 'ts-head' });
    const cashHead = h('div', { class: 'ts-head' });
    const g = grid(
      (t) => {
        const v = imp.board[t];
        if (v !== EMPTY) return { cls: `taken ${v === LOOSE ? 'loose' : 'chain'}`, color: v < CHAIN_COUNT ? chains[v].color : undefined, off: true };
        return { cls: hand.includes(t) ? 'mine' : 'empty', off: busy };
      },
      (t) => {
        if (hand.includes(t)) hand = hand.filter((x) => x !== t);
        else if (hand.length >= RULES.handSize) return toast(tr('table.tilesMax'));
        else hand = [...hand, t];
        heads();
      },
    );
    function heads(): void {
      g.paint();
      fill(
        tilesHead,
        h('label', { class: 'field-label' }, tr('table.tiles')),
        h('span', { class: 'ts-tiles' }, ...[...hand].sort((a, b) => a - b).map((t) => h('span', { class: 'tile-tag' }, tileLabel(t)))),
        h('span', { class: 'muted small' }, tr('table.tilesCount', { n: hand.length, max: RULES.handSize })),
      );
      fill(cashHead, h('label', { class: 'field-label' }, tr('table.cash')), h('b', { class: 'money' }, money(cash())));
    }
    const noteSteps = NOTES.map((value, i) =>
      stepper(notes[i], () => 99, tr('table.note', { value: money(value) }), (n) => {
        notes[i] = n;
        heads();
      }),
    );
    // What the other players left of each company, as the lobby knows it now (it keeps polling behind the sheet).
    const left = (i: number) => Math.min(RULES.shares, host.detail.import?.left[i] ?? RULES.shares);
    const shareSteps = chains.map((c, i) =>
      stepper(shares[i], () => left(i), c.name, (n) => {
        shares[i] = n;
      }),
    );
    const saveBtn = h('button', { class: 'btn primary wide', type: 'button' }, tr('table.save'));
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      const error = await host.send({ t: 'setup', id: d.id, hand, cash: cash(), shares });
      saveBtn.disabled = false;
      if (error) return err(error);
      toast(tr('table.saved'), 'good');
      dlg.close();
    };
    const photo = d.scan
      ? photoPart(
          tr('table.photoMine'),
          PHOTO_HAND,
          async (image) => {
            const a = await call<Partial<HandScan>>({ t: 'scan', id: d.id, kind: 'hand', image }, SCAN_TIMEOUT);
            if (!a.ok) return err(a.code);
            const seen = a.data;
            if (Array.isArray(seen.hand) && seen.hand.length) hand = seen.hand.filter((t) => imp.board[t] === EMPTY).slice(0, RULES.handSize);
            if (Array.isArray(seen.notes)) {
              notes = NOTES.map((_, i) => Number(seen.notes![i]) || 0);
              noteSteps.forEach((s, i) => s.put(notes[i]));
            }
            if (Array.isArray(seen.shares)) {
              shares = chains.map((_, i) => Number(seen.shares![i]) || 0);
              shareSteps.forEach((s, i) => s.put(shares[i]));
            }
            toast(tr('table.scannedMine'), 'good');
          },
          (now) => {
            busy = now;
            saveBtn.disabled = now;
            heads();
          },
        )
      : null;
    heads();
    return [
      photo,
      tilesHead,
      h('p', { class: 'hint' }, tr('table.tilesHint')),
      g.el,
      cashHead,
      h('div', { class: 'ts-rows' }, ...NOTES.map((value, i) => h('div', { class: 'ts-row' }, h('span', { class: 'ts-note' }, money(value)), noteSteps[i].el))),
      h('div', { class: 'ts-head' }, h('label', { class: 'field-label' }, tr('table.sharesLabel'))),
      h(
        'div',
        { class: 'ts-rows' },
        ...chains.map((c, i) =>
          h(
            'div',
            { class: 'ts-row' },
            h('span', { class: 'chain-tag', style: { '--c': c.color } }, h('i', null, c.mark), c.name),
            imp.left[i] < RULES.shares ? h('span', { class: 'muted small' }, tr('table.sharesMax', { n: imp.left[i] })) : null,
            shareSteps[i].el,
          ),
        ),
      ),
      saveBtn,
    ];
  });
}
