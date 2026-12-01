import { prefs } from '../prefs';

/**
 * Phones that find each other without a network ("airplane mode", see ARCHITECTUUR.md): a link to the devices nearby
 * that have the same screen open, and messages (JSON) between them. What they say to each other is up to the game
 * (src/game/pair.ts).
 *
 * How the messages travel is a Wire. In the iPhone app (ios/) that is Multipeer Connectivity, the technique behind
 * AirDrop: it works with wifi and bluetooth on and no network at all. A browser has no such thing, so on the web there
 * is no link (peerLink() gives null) and the screens that need one don't show. The dev server has a Wire between
 * browser tabs (?peer in the address), to try the screens without two phones.
 */

export interface PeerInfo {
  /** This device's public id for the link (random, kept on the device; not the secret token). */
  id: string;
  name: string;
}

export type PeerEvent =
  /** A device nearby is connected (or changed its name). */
  | { t: 'join'; peer: PeerInfo }
  | { t: 'leave'; id: string }
  | { t: 'msg'; from: string; data: unknown }
  /** What trouble() answers changed. */
  | { t: 'trouble' };

/**
 * Why the link can't find anybody, when it knows: 'denied' is iOS refusing the app the local network (the person said
 * no to the question, or switched it off in Settings). Wifi or bluetooth being off is not something the app is told.
 */
export type Trouble = 'denied' | null;

/** Where a link keeps things on this device (prefs, or per tab on the dev server). */
export interface Store {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface Peer {
  readonly store: Store;
  me(): PeerInfo;
  /**
   * Keep the link up (looking for devices nearby, being found) until the returned function is called. The radio work
   * stops a moment after the last holder let go, so going from one screen to the next keeps the connection.
   */
  hold(): () => void;
  /** The devices connected now. */
  peers(): PeerInfo[];
  /** Send to one device; lost without a word if it isn't connected (the game sends its whole story again later). */
  send(to: string, data: unknown): void;
  on(listener: (e: PeerEvent) => void): () => void;
  trouble(): Trouble;
  /** Open this app's page in the phone's Settings (where the local network is switched on). */
  openSettings(): void;
  /** Keep the screen from locking (a locked phone drops the link), until told otherwise. */
  awake(on: boolean): void;
}

// ─── The wire ────────────────────────────────────────────────────────────────

export type WireEvent =
  | { t: 'join'; id: string; name: string }
  | { t: 'leave'; id: string }
  | { t: 'msg'; from: string; text: string }
  /** `why: 'denied'`: the wire may not search; anything else: it may again. */
  | { t: 'trouble'; why?: string };

/** The transport under a link: start and stop finding devices, text to one of them, and what comes back. */
export interface Wire {
  start(me: PeerInfo): void;
  stop(): void;
  send(to: string, text: string): void;
  listen(listener: (e: WireEvent) => void): void;
  /** What only the app around the page can do. */
  openSettings?(): void;
  awake?(on: boolean): void;
}

/** How long the link stays up after the last holder let go (ms). */
const LINGER = 1500;

export class Link implements Peer {
  private listeners = new Set<(e: PeerEvent) => void>();
  private found = new Map<string, PeerInfo>();
  private holds = 0;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private problem: Trouble = null;
  private lit = false;

  constructor(
    private wire: Wire,
    private info: () => PeerInfo,
    readonly store: Store = prefs,
  ) {
    wire.listen((e) => this.heard(e));
  }

  me(): PeerInfo {
    return this.info();
  }

  hold(): () => void {
    clearTimeout(this.timer);
    this.holds++;
    if (!this.running) {
      this.running = true;
      this.wire.start(this.info());
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.holds > 0) return;
      this.timer = setTimeout(() => {
        if (this.holds > 0) return;
        this.running = false;
        this.wire.stop();
        this.problem = null;
        for (const id of [...this.found.keys()]) {
          this.found.delete(id);
          this.tell({ t: 'leave', id });
        }
      }, LINGER);
    };
  }

  peers(): PeerInfo[] {
    return [...this.found.values()];
  }

  send(to: string, data: unknown): void {
    if (this.running && this.found.has(to)) this.wire.send(to, JSON.stringify(data));
  }

  on(listener: (e: PeerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  trouble(): Trouble {
    return this.problem;
  }

  openSettings(): void {
    this.wire.openSettings?.();
  }

  awake(on: boolean): void {
    if (on === this.lit) return;
    this.lit = on;
    this.wire.awake?.(on);
  }

  private heard(e: WireEvent): void {
    if (!this.running) return;
    if (e.t === 'join') {
      if (typeof e.id !== 'string' || !e.id || e.id === this.info().id) return;
      const peer = { id: e.id, name: String(e.name ?? '') };
      const known = this.found.get(peer.id);
      if (known && known.name === peer.name) return;
      this.found.set(peer.id, peer);
      this.tell({ t: 'join', peer });
    } else if (e.t === 'leave') {
      if (this.found.delete(e.id)) this.tell({ t: 'leave', id: e.id });
    } else if (e.t === 'trouble') {
      const problem: Trouble = e.why === 'denied' ? 'denied' : null;
      if (problem === this.problem) return;
      this.problem = problem;
      this.tell({ t: 'trouble' });
    } else if (e.t === 'msg' && this.found.has(e.from)) {
      let data: unknown;
      try {
        data = JSON.parse(e.text);
      } catch {
        return;
      }
      this.tell({ t: 'msg', from: e.from, data });
    }
  }

  private tell(e: PeerEvent): void {
    for (const l of [...this.listeners]) l(e);
  }
}

// ─── The iPhone app ──────────────────────────────────────────────────────────

interface Bridge {
  postMessage(message: unknown): void;
}

/** The app around the page (ios/Liquidate/PeerLink.swift), if this page runs in it. */
const bridge = (): Bridge | null =>
  (globalThis as { webkit?: { messageHandlers?: { lqPeer?: Bridge } } }).webkit?.messageHandlers?.lqPeer ?? null;

/** Whether this page runs inside the app (which has no server next to it, and no service worker). */
export const inApp = (): boolean => bridge() !== null;

function appWire(app: Bridge): Wire {
  return {
    start: (me) => app.postMessage({ t: 'start', id: me.id, name: me.name }),
    stop: () => app.postMessage({ t: 'stop' }),
    send: (to, text) => app.postMessage({ t: 'send', to, text }),
    openSettings: () => app.postMessage({ t: 'settings' }),
    awake: (on) => app.postMessage({ t: 'awake', on }),
    listen(listener) {
      // The app calls this with every WireEvent.
      (globalThis as { lqPeer?: (e: WireEvent) => void }).lqPeer = listener;
    },
  };
}

// ─── The dev server: between browser tabs ────────────────────────────────────

type TabMessage = { k: 'here'; id: string; name: string; reply?: boolean } | { k: 'bye'; id: string } | { k: 'msg'; to: string; from: string; text: string };

function tabWire(): Wire {
  const channel = new BroadcastChannel('lq-peer');
  let me: PeerInfo | null = null;
  let tell: (e: WireEvent) => void = () => {};
  channel.onmessage = (e: MessageEvent<TabMessage>) => {
    const m = e.data;
    if (!me) return;
    if (m.k === 'here') {
      tell({ t: 'join', id: m.id, name: m.name });
      if (!m.reply) channel.postMessage({ k: 'here', id: me.id, name: me.name, reply: true } satisfies TabMessage);
    } else if (m.k === 'bye') tell({ t: 'leave', id: m.id });
    else if (m.to === me.id) tell({ t: 'msg', from: m.from, text: m.text });
  };
  const bye = () => {
    if (me) channel.postMessage({ k: 'bye', id: me.id } satisfies TabMessage);
  };
  addEventListener('pagehide', bye);
  return {
    start(info) {
      // ?peer=Bram&denied: a phone that isn't allowed to search.
      if (new URLSearchParams(location.search).has('denied')) return tell({ t: 'trouble', why: 'denied' });
      me = info;
      channel.postMessage({ k: 'here', id: info.id, name: info.name } satisfies TabMessage);
    },
    stop() {
      bye();
      me = null;
    },
    send(to, text) {
      if (me) channel.postMessage({ k: 'msg', to, from: me.id, text } satisfies TabMessage);
    },
    listen(listener) {
      tell = listener;
    },
  };
}

/** Every tab is its own "phone": what the link keeps stays in the tab. */
const tabStore: Store = {
  get: (key) => sessionStorage.getItem(key),
  set: (key, value) => sessionStorage.setItem(key, value),
  remove: (key) => sessionStorage.removeItem(key),
};

// ─── This device's link ──────────────────────────────────────────────────────

const newId = (): string => {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

function idIn(store: Store): string {
  let id = store.get('lq.peer');
  if (!id || !/^[0-9a-f]{12}$/.test(id)) {
    id = newId();
    store.set('lq.peer', id);
  }
  return id;
}

let link: Peer | null | undefined;

/**
 * This device's link to phones nearby, or null where there is none (a browser). `name` is the player's name, asked
 * whenever the link starts.
 */
export function peerLink(name: () => string): Peer | null {
  if (link !== undefined) return link;
  const app = bridge();
  if (app) link = new Link(appWire(app), () => ({ id: idIn(prefs), name: name() }));
  else if (import.meta.env?.DEV && typeof BroadcastChannel !== 'undefined' && new URLSearchParams(location.search).has('peer')) {
    // ?peer=Bram: this tab plays as Bram.
    const as = new URLSearchParams(location.search).get('peer');
    link = new Link(tabWire(), () => ({ id: idIn(tabStore), name: as || name() }), tabStore);
  } else link = null;
  return link;
}
