import type { Options } from '../core/engine';
import { tr } from '../i18n';
import { h } from './dom';

export type Secrecy = Pick<Options, 'hideCash' | 'hideShares'>;

/**
 * Whether the players see each other's cash and shares (a new game, against the computer, the lobby): two switches, on
 * meaning visible (the default). Off, viewFor leaves the others' cash or shares out until the game is over.
 */
export function secrecyFields(current: Secrecy, set: (change: Secrecy) => void): HTMLElement[] {
  const field = (key: keyof Secrecy, label: 'lobby.showCash' | 'lobby.showShares', hint: 'lobby.showCashHint' | 'lobby.showSharesHint') =>
    h(
      'label',
      { class: 'switch' },
      h('input', { type: 'checkbox', checked: !current[key], onchange: (e: Event) => set({ [key]: !(e.target as HTMLInputElement).checked }) }),
      h('span', null, tr(label), h('small', null, tr(hint))),
    );
  return [field('hideCash', 'lobby.showCash', 'lobby.showCashHint'), field('hideShares', 'lobby.showShares', 'lobby.showSharesHint')];
}
