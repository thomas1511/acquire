import { prefs } from '../prefs';

/**
 * Sound effects, made on the spot with Web Audio (no files, so they work offline too): a tap, picking a tile, a tile
 * landing on the board, coins, spending, your turn, a merger, a new company, winning, a line printed on an order
 * ticket. On unless switched off in the menu or Settings (lq.sound = '0'). Browsers only allow sound after a tap, so
 * the first tap wakes the audio.
 */
export type Sfx = 'tap' | 'pick' | 'place' | 'rise' | 'coin' | 'spend' | 'turn' | 'merge' | 'found' | 'win' | 'tick' | 'bell' | 'lock';

let audio: AudioContext | null = null;
let out: GainNode | null = null;

export const soundOn = (): boolean => prefs.get('lq.sound') !== '0';

export function setSound(on: boolean): void {
  prefs.set('lq.sound', on ? '1' : '0');
  if (on) {
    wake();
    sfx('coin');
  }
}

function wake(): AudioContext | null {
  if (!soundOn()) return null;
  try {
    if (!audio) {
      audio = new AudioContext();
      out = audio.createGain();
      out.gain.value = 0.55;
      out.connect(audio.destination);
    }
  } catch {
    return null;
  }
  if (audio.state === 'suspended') void audio.resume().catch(() => {});
  return audio;
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => void wake(), { capture: true, passive: true });
  // A soft tick for every button (tiles and company cards make their own sounds).
  document.addEventListener(
    'click',
    (e) => {
      const b = (e.target as Element | null)?.closest?.('button');
      if (b && !b.disabled && !b.matches('.tile, .cell, .chain-card')) sfx('tap');
    },
    { capture: true },
  );
}

interface Tone {
  type?: OscillatorType;
  gain?: number;
  /** Glide to this frequency over the tone. */
  to?: number;
}

function tone(a: AudioContext, freq: number, at: number, dur: number, o: Tone = {}): void {
  const osc = a.createOscillator();
  const g = a.createGain();
  osc.type = o.type ?? 'sine';
  osc.frequency.setValueAtTime(freq, at);
  if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, at + dur);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(o.gain ?? 0.2, at + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(g).connect(out!);
  osc.start(at);
  osc.stop(at + dur + 0.03);
}

function noise(a: AudioContext, at: number, dur: number, freq: number, gain: number, to?: number): void {
  const buffer = a.createBuffer(1, Math.ceil(a.sampleRate * dur), a.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = a.createBufferSource();
  src.buffer = buffer;
  const filter = a.createBiquadFilter();
  filter.type = 'bandpass';
  filter.Q.value = 1.2;
  filter.frequency.setValueAtTime(freq, at);
  if (to) filter.frequency.exponentialRampToValueAtTime(to, at + dur);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(filter).connect(g).connect(out!);
  src.start(at);
}

/** Play a sound effect (nothing when sound is off or not allowed yet). */
export function sfx(name: Sfx): void {
  const a = wake();
  if (!a || a.state !== 'running') return;
  const t = a.currentTime + 0.01;
  switch (name) {
    case 'tap':
      tone(a, 880, t, 0.05, { type: 'triangle', gain: 0.05 });
      break;
    case 'pick':
      tone(a, 620, t, 0.07, { type: 'triangle', gain: 0.1 });
      tone(a, 930, t + 0.05, 0.09, { type: 'triangle', gain: 0.09 });
      break;
    case 'place':
      noise(a, t, 0.09, 700, 0.35);
      tone(a, 150, t, 0.16, { gain: 0.4, to: 70 });
      break;
    case 'rise':
      tone(a, 260, t, 0.2, { type: 'triangle', gain: 0.08, to: 620 });
      break;
    case 'coin':
      tone(a, 988, t, 0.08, { type: 'square', gain: 0.045 });
      tone(a, 1319, t + 0.07, 0.28, { type: 'square', gain: 0.045 });
      break;
    case 'spend':
      tone(a, 660, t, 0.1, { type: 'triangle', gain: 0.08, to: 520 });
      tone(a, 440, t + 0.08, 0.14, { type: 'triangle', gain: 0.07, to: 330 });
      break;
    case 'turn':
      [523, 659, 784, 1047].forEach((f, i) => tone(a, f, t + i * 0.085, 0.3, { type: 'triangle', gain: 0.13 }));
      break;
    case 'merge':
      noise(a, t, 0.55, 300, 0.22, 2400);
      tone(a, 120, t + 0.05, 0.6, { gain: 0.35, to: 50 });
      tone(a, 392, t + 0.35, 0.25, { type: 'square', gain: 0.04 });
      tone(a, 523, t + 0.45, 0.35, { type: 'square', gain: 0.04 });
      break;
    case 'found':
      [392, 523, 659].forEach((f, i) => tone(a, f, t + i * 0.09, 0.22, { type: 'square', gain: 0.045 }));
      tone(a, 784, t + 0.27, 0.5, { type: 'triangle', gain: 0.12 });
      break;
    case 'tick':
      noise(a, t, 0.03, 3200, 0.14);
      tone(a, 1760, t, 0.03, { type: 'square', gain: 0.02 });
      break;
    case 'win':
      [523, 659, 784].forEach((f, i) => tone(a, f, t + i * 0.12, 0.2, { type: 'square', gain: 0.05 }));
      [523, 659, 784, 1047].forEach((f) => tone(a, f, t + 0.4, 0.9, { type: 'triangle', gain: 0.07 }));
      break;
    case 'bell':
      // A struck bell: a few inharmonic partials that die away slowly.
      [1, 2.01, 2.76, 4.07].forEach((k, i) => tone(a, 784 * k, t, 1.6 - i * 0.3, { gain: [0.12, 0.05, 0.035, 0.02][i] }));
      noise(a, t, 0.04, 3000, 0.08);
      break;
    case 'lock':
      // A heavy bolt shooting home.
      noise(a, t, 0.07, 1500, 0.3);
      tone(a, 110, t, 0.22, { gain: 0.4, to: 55 });
      noise(a, t + 0.08, 0.04, 2600, 0.18);
      tone(a, 1568, t + 0.08, 0.05, { type: 'square', gain: 0.03 });
      break;
  }
}
