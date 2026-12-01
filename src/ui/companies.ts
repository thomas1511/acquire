import { CHAIN_SETS, type Companies, COMPANY_SETS, companiesOf } from '../config';
import { tr } from '../i18n';
import { prefs } from '../prefs';
import { h } from './dom';

/**
 * Which companies a game is played with (a new game, against the computer, the lobby): the house companies or the
 * hotels of the classic board game. Only names and colours differ, so this is all the screen needs.
 */
export function companiesChoice(current: Companies, pick: (companies: Companies) => void): HTMLElement {
  return h(
    'div',
    { class: 'seg co-choice' },
    ...COMPANY_SETS.map((set) =>
      h(
        'button',
        { type: 'button', class: set === current ? 'on' : '', attrs: { 'aria-pressed': set === current }, onclick: () => set !== current && pick(set) },
        h('span', { class: 'co-strip', attrs: { 'aria-hidden': 'true' } }, ...CHAIN_SETS[set].map((c) => h('i', { style: { '--c': c.color } }))),
        tr(`companies.${set}`),
      ),
    ),
  );
}

/** The choice in a form (a new game, against the computer): label, the two sets, the seven of the chosen one. */
export function companiesField(current: Companies, pick: (companies: Companies) => void): HTMLElement[] {
  return [
    h('label', { class: 'field-label' }, tr('lobby.companies')),
    companiesChoice(current, pick),
    companyRow(current),
    h('p', { class: 'hint' }, tr('lobby.companiesHint')),
  ];
}

/** The set chosen last on this device (new games start with it). */
export const savedCompanies = (): Companies => companiesOf({ companies: prefs.get('lq.companies') ?? undefined });
export const saveCompanies = (companies: Companies): void => prefs.set('lq.companies', companies);

/** The seven companies of a set, cheapest first: letter and name in their colour. */
export function companyRow(companies: Companies): HTMLElement {
  return h(
    'ul',
    { class: 'co-row', attrs: { 'aria-label': tr('lobby.companies') } },
    ...CHAIN_SETS[companies].map((c, i) => h('li', { class: 'chain-tag', style: { '--c': c.color, '--i': String(i) } }, h('i', null, c.mark), c.name)),
  );
}
