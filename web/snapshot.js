/*
 * The first captured identity, on Config > Identity: what became of each key
 * since the capture. confd sends presence and equality only, never a value.
 */

import { message, phrase, trText } from './i18n.js';
import { el } from './dom.js';
import { S } from './state.js';

/* captured/current as confd sends them: [the word, whether it is a change]. */
const STATES = {
  'present/same': [trText('snapshot.same')`Same`, false],
  'absent/absent': [trText('snapshot.notSet')`Not set`, false],
  'present/different': [trText('config.changed')`Changed`, true],
  'present/absent': [trText('snapshot.removed')`Removed`, true],
  'absent/present': [trText('snapshot.addedSince')`Added since`, true],
};

const labelOf = (key) => (S.META[key] || {}).label
  ? message('field.' + key + '.label', S.META[key].label) : key;

/* When and by what it was taken, '' when the stick knows neither: a build of
   your own has no release name, and the clock may not be set at the first boot. */
function snapshotTaken({ image, taken }) {
  const on = taken && taken !== 'unknown' ? trText('snapshot.onUtc')` on ${taken.slice(0, 16).replace('T', ' ')} UTC` : '';
  const by = image && image !== 'unknown' ? trText('snapshot.byImage')` by image ${image}` : '';
  return on || by ? trText('snapshot.captured')`Captured${on}${by}.` : '';
}

/* The sentence that sums the table up, then the table. */
function snapshotRows(keys) {
  const head = el('tr');
  for (const name of [trText('restore.setting')`Setting`, trText('snapshot.sinceTheCapture')`Since the capture`]) {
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
    ? el('p', 'warn', trText('snapshot.changedSinceTheCapture')`Changed since the capture: ${phrase(() => changed.join(', ').replace(/, ([^,]*)$/, trText('common.lastInList')` and $1`))}.`)
    : el('p', 'good', trText('snapshot.nothingHasChangedSinceThe')`Nothing has changed since the capture.`);
  return [said, table];
}

export { snapshotTaken, snapshotRows };
