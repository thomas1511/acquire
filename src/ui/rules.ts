import { RULES } from '../config';
import { money, tr, trList } from '../i18n';
import type { Ctx, Screen } from './ctx';
import { h, icon, rich } from './dom';
import { valueCardStatic } from './valuecard';

/** The rules, short, with the value card (prices and bonuses, worked out from src/config.ts). */
export function rulesScreen(ctx: Ctx): Screen {
  const section = (key: 'rules.goal' | 'rules.turn' | 'rules.found' | 'rules.merge' | 'rules.end' | 'rules.tiles' | 'rules.two', title: string) =>
    h('section', { class: 'card' }, h('h2', null, title), h('ul', null, ...trList(key).map((line) => h('li', null, ...rich(line)))));
  const el = h(
    'div',
    { class: 'screen page' },
    h(
      'header',
      { class: 'topbar' },
      h('button', { class: 'icon-btn', onclick: () => (history.length > 1 ? history.back() : ctx.go('#/')), attrs: { 'aria-label': tr('back') } }, icon('back')),
      h('div', { class: 'tb-title' }, h('h1', null, tr('rules.title'))),
    ),
    h(
      'div',
      { class: 'rules' },
      h('p', { class: 'lead' }, ...rich(tr('rules.intro', { cash: money(RULES.startCash), n: RULES.handSize }))),
      section('rules.goal', tr('rules.goalTitle')),
      section('rules.turn', tr('rules.turnTitle')),
      section('rules.found', tr('rules.foundTitle')),
      section('rules.merge', tr('rules.mergeTitle')),
      section('rules.tiles', tr('rules.tilesTitle')),
      section('rules.end', tr('rules.endTitle')),
      section('rules.two', tr('rules.twoTitle')),
      h('section', { class: 'card' }, h('h2', null, tr('rules.pricesTitle')), h('p', { class: 'hint' }, tr('rules.pricesText')), valueCardStatic()),
    ),
  );
  return { el, destroy() {} };
}
