import { CHAIN_SETS } from '../config';
import { h } from './dom';

/**
 * The logo: a block of the city seen from above (company colours and one loose grey building), and the name. The same
 * block is the favicon and the app icon (public/favicon.svg, scripts/icon.html).
 */
export const LOGO_BLOCK: (number | null)[] = [5, 5, null, 6, 7, 1, null, 3, 3];

export function emblem(size = 40): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 30 30');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'emblem');
  LOGO_BLOCK.forEach((c, i) => {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(1 + (i % 3) * 9.5));
    r.setAttribute('y', String(1 + Math.floor(i / 3) * 9.5));
    r.setAttribute('width', '8.5');
    r.setAttribute('height', '8.5');
    r.setAttribute('rx', '1');
    if (c === null) r.setAttribute('class', 'lot');
    else if (c === 7) r.setAttribute('class', 'stone');
    else r.setAttribute('fill', CHAIN_SETS.liquidate[c].color); // the brand: always the house companies
    svg.append(r);
  });
  return svg;
}

export function logo(): HTMLElement {
  return h('div', { class: 'logo' }, emblem(26), h('span', { class: 'wordmark' }, 'Liquidate'));
}
