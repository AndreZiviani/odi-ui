/*
 * The first captured identity, on Config > Identity: what became of each key
 * since the capture. confd sends presence and equality only, never a value.
 */

import { el } from './dom.js';
import { S } from './state.js';

/* captured/current as confd sends them: [the word, whether it is a change]. */
const STATES = {
  'present/same': ['Same', false],
  'absent/absent': ['Not set', false],
  'present/different': ['Changed', true],
  'present/absent': ['Removed', true],
  'absent/present': ['Added since', true],
};

const labelOf = (key) => (S.META[key] || {}).label || key;

/* When and by what it was taken, '' when the stick knows neither: a build of
   your own has no release name, and the clock may not be set at the first boot. */
function snapshotTaken({ image, taken }) {
  const on = taken && taken !== 'unknown' ? ` on ${taken.slice(0, 16).replace('T', ' ')} UTC` : '';
  const by = image && image !== 'unknown' ? ` by image ${image}` : '';
  return on || by ? `Captured${on}${by}.` : '';
}

/* The sentence that sums the table up, then the table. */
function snapshotRows(keys) {
  const head = el('tr');
  for (const name of ['Setting', 'Since the capture']) {
    const th = el('th', '', name);
    th.setAttribute('scope', 'col');
    head.append(th);
  }
  const thead = el('thead'), body = el('tbody'), changed = [];
  thead.append(head);
  for (const { key, captured, current } of keys) {
    const [word, change] = STATES[`${captured}/${current}`] || [current, true];
    if (change) changed.push(labelOf(key));
    const name = el('span', 'snap-name'), cell = el('th'), state = el('td'), tr = el('tr');
    cell.setAttribute('scope', 'row');
    name.append(el('span', '', labelOf(key)));
    if (labelOf(key) !== key) name.append(el('span', 'mono', key));
    cell.append(name);
    state.append(el('span', change ? 'tag warn' : 'snap-quiet', word));
    tr.append(cell, state);
    body.append(tr);
  }
  const table = el('table', 'data snap');
  table.append(thead, body);
  const said = changed.length
    ? el('p', 'warn', `Changed since the capture: ${changed.join(', ').replace(/, ([^,]*)$/, ' and $1')}.`)
    : el('p', 'good', 'Nothing has changed since the capture.');
  return [said, table];
}

/*
 * The section is a fold: closed while nothing differs. A choice of the owner
 * is kept in this browser, with the differences that were there when they made
 * it: one that was not among them opens the fold again.
 */
const FOLD_KEY = 'confd-identity-fold';

/* The words of the summary line, and one mark for each setting that differs. */
function snapshotState(keys) {
  const differs = [];
  let unknown = false;
  for (const { key, captured, current } of keys) {
    const state = STATES[`${captured}/${current}`];
    if (!state) unknown = true;
    if (!state || state[1]) differs.push(`${key}:${captured}/${current}`);
  }
  const n = differs.length;
  const said = unknown ? 'cannot compare' : !n ? 'same as now' : n === 1 ? '1 setting differs' : `${n} settings differ`;
  return { differs, said };
}

function readFold() {
  try {
    const v = JSON.parse(localStorage.getItem(FOLD_KEY));
    return v && typeof v.open === 'boolean' && Array.isArray(v.seen) ? v : null;
  } catch (e) { return null; }
}

function writeFold(open, seen) {
  try { localStorage.setItem(FOLD_KEY, JSON.stringify({ open, seen })); } catch (e) { /* not kept */ }
}

function snapshotOpen(differs) {
  const was = readFold();
  if (!was) return differs.length > 0;
  /* A difference that went away is forgotten, so it is new if it comes back. */
  const seen = was.seen.filter((d) => differs.includes(d));
  if (seen.length !== was.seen.length) writeFold(was.open, seen);
  return was.open || differs.some((d) => !seen.includes(d));
}

export { snapshotTaken, snapshotRows, snapshotState, snapshotOpen, writeFold };
