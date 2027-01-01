/*
 * "What does your router send?": the VLAN handling of the whole line as one
 * question on Config > VLAN, in place of the rows of the keys that answer it.
 *
 * The firmware has one setting for the line and none for a single service
 * (odi-oss docs/SETTINGS.md, VLAN handling), so there is one question here and
 * no control on the service lanes. A choice stages the keys as a row does:
 * nothing is written before Save. The numbers keep their rows of the schema,
 * inside the choice that uses them.
 *
 * What runs now is what `omcicli vlan` says, never worked out from the keys:
 * a stored key can be refused, or wait for a restart. Read when the view
 * opens, after an apply, on Read again, and with the polls while the OLT has
 * not set up the line yet; the frame counts come from the poll
 * the page makes anyway.
 */

import { joined, trText, setText } from './i18n.js';
import { $, el, get, once } from './dom.js';
import {
  S, EDITS, VLAN_SET, vlanChoice, vlanPicked, vlanNow, twoTags, outerKnown, cfgNum, costBadge, imageAware, settingOf, waitingVlanRisk,
} from './state.js';
import { fetchOmci, fetchMe, attr, unavailable } from './omci.js';
import { filterVids, fields } from './services.js';
import { tagBox } from './lanes.js';
import { vlanPickProblems } from './validate.js';
import { trackLink } from './linkcheck.js';

const TYPE = 'VLAN_CFG_TYPE';
const MODE = 'VLAN_MANU_MODE';
const VID = 'VLAN_MANU_TAG_VID';
const PRI = 'VLAN_MANU_TAG_PRI';
const OUTER = 'VLAN_MANU_OUTER_VID';
const TPID = 'SVLAN_TPID_8100';

/* id, the choice, what it means, the rows it uses. */
const CHOICES = [
  ['olt', trText('delivery.automaticTheStickFollowsThe')`Automatic, the stick follows the OLT`, trText('delivery.theStickAddsRemovesOr')`The stick adds, removes or changes the VLAN by the rules the OLT sends. Once it is in force, the link above shows what to set on the router. With no rules, the stick changes no tag.`, []],
  ['stick', trText('delivery.untaggedTheStickAddsThe')`Untagged, the stick adds the VLAN`, trText('delivery.theStickPutsTheVlan')`The stick puts the VLAN on what the router sends, and takes it off what comes back.`, [VID, PRI]],
  ['router', trText('delivery.taggedWithTheVlanThe')`Tagged with the VLAN, the stick passes it on`, trText('delivery.youSetTheVlanOn')`You set the VLAN on the WAN of the router. The stick changes no tag.`, []],
  ['outer', trText('delivery.taggedAndTheStickAdds')`Tagged, and the stick adds an outer VLAN`, trText('delivery.forALineWithTwo')`For a line with two VLANs: the router sends the one of your provider, and the stick puts the one of the network operator around it.`, [OUTER, PRI]],
  ['both', trText('delivery.untaggedTheStickAddsBoth')`Untagged, the stick adds both VLANs`, trText('delivery.forALineWithTwoVLANs')`For a line with two VLANs and a router that sends none.`, [OUTER, VID, PRI]],
];

/* --- the choice and its keys ------------------------------------------------ */

/* The priority the stick sends for the stored one: 0 above 7. */
const priOf = (V) => (cfgNum(V[PRI]) >= 0 && cfgNum(V[PRI]) <= 7 ? cfgNum(V[PRI]) : 0);

/*
 * The edits that make `id` the stored choice, as a Map of the keys that differ
 * from the stored values V. `num` gives the number typed for a key, else the
 * stored one. A key the choice does not read keeps what it holds, but for the
 * outer VLAN, which would still be read, and the TPID of the switch, which
 * stops the frames of a line with one tag. Only the rules of the OLT can use it
 * without an outer VLAN of the stick (docs/SETTINGS.md, SVLAN_TPID_8100).
 */
function choiceKeys(id, V, num = (k) => V[k]) {
  const out = new Map();
  if (id === vlanChoice(V)) return out;
  const two = twoTags(id);
  const want = {
    [TYPE]: id !== 'olt' ? '1' : cfgNum(V[TYPE]) === 1 ? '0' : V[TYPE],
    [MODE]: id === 'stick' || id === 'both' ? '1' : id !== 'olt' && cfgNum(V[MODE]) === 1 ? '0' : V[MODE],
    [VID]: id === 'stick' || id === 'both' ? num(VID) : V[VID],
    /* Above 7, or none, is sent as 0. */
    [PRI]: id === 'olt' || id === 'router' ? V[PRI] : String(priOf({ [PRI]: num(PRI) })),
    [OUTER]: two ? num(OUTER) : '',
    [TPID]: two ? '1' : V[TPID] === '1' && (id !== 'olt' || twoTags(vlanChoice(V))) ? '0' : V[TPID],
  };
  for (const k of VLAN_SET) if ((want[k] || '') !== (V[k] || '')) out.set(k, want[k] || '');
  /* Every key fits already and the outer VLAN is still to be typed: without
     an edit the choice would not show as changed. */
  if (two && !want[OUTER]) out.set(OUTER, '');
  return out;
}

/* The key that does not fit a stored choice: put there by hand, or by a restore
   of part of a backup. [key, value that fits], or null. */
function missingKey(V) {
  const id = vlanChoice(V);
  if (twoTags(id)) return V[TPID] !== '1' ? [TPID, '1'] : null;
  return id !== 'olt' && V[TPID] === '1' ? [TPID, '0'] : null;
}

/* The numbers typed under a choice that is no longer the one picked, so going
   through the choices to compare them loses none. */
let KEPT = {};
const num = (k) => (EDITS.has(k) ? EDITS.get(k) : KEPT[k] !== undefined ? KEPT[k] : S.VALUES[k]) || '';

/* --- the drawings ----------------------------------------------------------- */

const SENT = 'sent';
const NAMES = { [SENT]: trText('delivery.routerTag')`router tag`, '?': trText('delivery.vlan')`VLAN ?` };
const tagName = (v) => NAMES[v] || 'VLAN ' + v;
/* A number as typed, `?` for one that is not there or not a number yet. */
const vidOf = (v) => (/^\d{1,7}$/.test(v) ? String(Number(v)) : '?');

/* The tags on both sides of the stick, [outer, inner] each. */
function sides(id) {
  const o = vidOf(num(OUTER));
  const i = vidOf(num(VID));
  return {
    stick: { pon: [null, i], wan: [null, null] },
    router: { pon: [null, SENT], wan: [null, SENT] },
    outer: { pon: [o, SENT], wan: [null, SENT] },
    both: { pon: [o, i], wan: [null, null] },
  }[id];
}

function drawing(id) {
  const box = el('div', 'deliver-path');
  const s = sides(id);
  const side = (cap, tags, other) => {
    const c = el('span', 'deliver-side');
    c.append(el('small', '', cap), tagBox(tags, other, s ? trText('delivery.untagged')`untagged` : trText('delivery.setByTheOlt')`set by the OLT`, tagName));
    return c;
  };
  const none = [null, null];
  box.append(side(trText('delivery.onTheFibre')`On the fibre`, s ? s.pon : none, s ? s.wan : none), el('i', 'deliver-wire'),
    side(trText('delivery.atTheRouter')`At the router`, s ? s.wan : none, s ? s.pon : none));
  return box;
}

/* --- what runs now ---------------------------------------------------------- */

/* The lines of `omcicli vlan` this page reads, null without the first one. */
function parseVlan(raw) {
  const line = (name) => { const m = new RegExp('^' + name + ' +(.+)$', 'm').exec(raw || ''); return m ? m[1].trim() : ''; };
  if (!line('vlan mode')) return null;
  return {
    manual: line('manual tag'), handling: line('handling'), outer: line('outer tag'), tpid: /^0x8100/.test(line('svlan tpid')),
    /* The line names every VLAN key that waits, the ones outside the choice too. */
    waits: line('not applied').replace(/ *\(.*$/, '').split(/[ ,]+/).filter((k) => VLAN_SET.includes(k)),
  };
}

/* The reasons of omcid for leaving the outer VLAN out that need other words
   here; any other is shown as it says it. The last field: no other rule runs
   meanwhile. */
const WHY = [
  [/S-VLAN TPID is not 0x8100/, (V) => (V[TPID] === '1'
    ? trText('delivery.theStickHasToRestart')`the stick has to restart first, as it takes up two tags only when it starts.` : trText('delivery.svlanTpid8100IsOff')`SVLAN_TPID_8100 is off.`)],
  [/no service of the line carries it/, (V) => trText('delivery.theOltSetUpNo')`the OLT set up no service on VLAN ${vidOf(V[OUTER] || '')}.`],
  [/no service yet/, () => trText('delivery.theOltHasSetUp')`the OLT has set up no service yet.`],
  [/takes VLAN_MANU_TAG_PRI/, (V) => trText('delivery.theServiceOnVlanDoes')`the service on VLAN ${vidOf(V[OUTER] || '')} does not take this priority, or the rule was refused. Nothing passes.`, true],
];

/*
 * Whether the stored choice is what runs: { ok, text }, ok null when not known.
 * r is parseVlan(), V the stored values.
 */
function inForce(r, V) {
  if (!r) return { ok: null, text: trText('delivery.theStickDoesNotSay')`The stick does not say what runs now.` };
  const id = vlanChoice(V);
  const tag = /^applied: vid (\d+) pri (\d+)/.exec(r.manual);
  const out = /^applied: vid (\d+) pri (\d+)/.exec(r.outer);
  if (r.waits.length) return { ok: false, text: trText('delivery.savedAndNotAppliedYet')`Saved and not applied yet: ${r.waits.join(', ')}.` };
  const runs = out ? trText('delivery.theStickAddsVlan')`The stick adds VLAN ${out[1]}${tag ? trText('delivery.aroundVlanBothWithPriority')` around VLAN ${tag[1]}, both with priority ${out[2]}.` : trText('delivery.aroundTheTagOfThe')` around the tag of the router, with priority ${out[2]}.`}`
    : tag ? trText('delivery.theStickAddsVlanWith')`The stick adds VLAN ${tag[1]} with priority ${tag[2]}.`
    : /^OLT rules/.test(r.handling) ? trText('delivery.theRulesOfTheOlt')`The rules of the OLT decide.`
    : r.handling ? trText('delivery.theStickChangesNoTag')`The stick changes no tag.` : '';
  if (twoTags(id)) {
    if (out) {
      const same = Number(out[1]) === Number(V[OUTER]) && Number(out[2]) === priOf(V)
        && (id === 'both' ? !!tag && Number(tag[1]) === Number(V[VID]) : !tag);
      return same ? { ok: true, text: runs } : { ok: false, text: trText('delivery.theStickStillDoesWhat')`The stick still does what was set before. ${runs}` };
    }
    if (!r.outer) return { ok: null, text: trText('delivery.theStickDoesNotSaywhat')`The stick does not say what it does with the outer VLAN.` };
    const said = r.outer.replace(/^.*?not applied: */, '');
    const w = WHY.find(([re]) => re.test(said));
    // Translate the whole continuation. No language has to derive a
    // mid-sentence form by lowercasing an already translated sentence.
    const meanwhile = !runs || (w && w[2]) ? ''
      : tag ? trText('delivery.meanwhileTagged')` Meanwhile: the stick adds VLAN ${tag[1]} with priority ${tag[2]}.`
      : /^OLT rules/.test(r.handling) ? trText('delivery.meanwhileOlt')` Meanwhile: the rules of the OLT decide.`
      : trText('delivery.meanwhilePass')` Meanwhile: the stick changes no tag.`;
    return { ok: false, text: trText('delivery.theOuterVlanIsNot')`The outer VLAN is not added: ${w ? w[1](V) : said + '.'}${meanwhile}` };
  }
  if (id === 'stick' && /^not applied/.test(r.manual)) return { ok: false, text: trText('delivery.noVlanIsAddedIt')`No VLAN is added: it needs a VLAN ID and a priority.` };
  if (out || (tag && (id !== 'stick' || Number(tag[1]) !== Number(V[VID]) || Number(tag[2]) !== priOf(V)))
      || (r.handling && (id !== 'olt') === /^OLT rules/.test(r.handling))) {
    return { ok: false, text: runs ? trText('delivery.theStickStillDoesWhat')`The stick still does what was set before. ${runs}`
      : trText('delivery.theStickStillDoesWhatwas')`The stick still does what was set before.` };
  }
  if (id !== 'olt' && r.tpid && V[TPID] === '1') return { ok: false, text: trText('delivery.svlanTpid8100IsOn')`SVLAN_TPID_8100 is on with no outer VLAN, so the stick drops what comes down with one tag.` };
  if (vlanHeld(V, r)) return { ok: false, text: trText('delivery.theStickHasToRestartit')`The stick has to restart: it still works for two tags, and drops what comes down with one.` };
  if (!runs) return { ok: null, text: trText('delivery.theStickDoesNotSay')`The stick does not say what runs now.` };
  return { ok: true, text: runs };
}

/* --- the services of the OLT ------------------------------------------------ */

/* The VLAN filters of the OLT (class 84), read once per page load: they change
   only when the OLT provisions the line again. */
let FILTERS = null;
const filterDump = () => { if (!FILTERS) FILTERS = fetchMe('84').catch(() => null); return FILTERS; };
const filterVidsOnce = () => filterDump().then((d) => (!d || unavailable(d) ? [] : filterVids(d)));
/* Read them again at the next draw (scripts/web-check.mjs, which swaps the dump). */
const forgetFilterVids = () => { FILTERS = null; FACTS = null; };

/* The forward operations of class 84 that pass a frame only when its VLAN is
   in the list, untagged ones not at all (G.988 table 9.3.11-1). */
const BY_LIST = [0x04, 0x10, 0x1d, 0x0c, 0x14, 0x21];

/*
 * The only VLANs the OLT set up a service on, or null when that is not certain:
 * every bridge port (class 47) towards a GEM port has to have a filter that
 * passes nothing else. A port of a kind this page does not know, a filter it
 * cannot read, or a forward operation the owner replaced (RTK_DEVINFO_SPECVER)
 * leaves it open. The multicast port (type 6) carries no service of the router.
 */
function onlyVids(ports, filters, V) {
  const whole = (d) => d && !unavailable(d) && !d.truncated && d.rows === d.instances.length && !d.instances.some((x) => x.truncated);
  if (!whole(ports) || !whole(filters) || V.RTK_DEVINFO_SPECVER) return null;
  const type = (x) => Number(attr(x, 'TPType'));
  if (!ports.instances.every((x) => [1, 3, 5, 6, 11].includes(type(x)))) return null;
  const gem = ports.instances.filter((x) => type(x) === 3 || type(x) === 5);
  const by = new Map(filters.instances.map((x) => [Number(x.id), x]));
  const vids = new Set();
  for (const p of gem) {
    const f = by.get(Number(p.id));
    const own = f ? f.attrs.filter(([k]) => /^FilterTbl\[/i.test(k)) : [];
    if (!own.length || own.length !== Number(attr(f, 'NumOfEntries')) || !BY_LIST.includes(Number(attr(f, 'FwdOp')))) return null;
    for (const [, v] of own) {
      const vid = fields(v).VID;
      if (!/^\d+$/.test(vid || '')) return null;
      vids.add(Number(vid));
    }
  }
  return gem.length ? [...vids] : null;
}

/* The VLAN of the fibre side typed for a choice, as the OLT looks at it. */
const onFibre = (id) => (twoTags(id) ? num(OUTER) : id === 'stick' ? num(VID) : '');

/* --- after a change --------------------------------------------------------- */

/* The keys omcid was last known to run, to tell an apply that changed the VLAN
   handling from any other, and the tracker of the link check started afresh at
   that change, so nothing the router sent before it counts. */
let RAN = null;
let WAIT = null;
const AFTER_RESTART = 'odi-vlan-changed';
const store = (f) => { try { return f(globalThis.sessionStorage); } catch (e) { return null; } };
const keysOf = (V) => VLAN_SET.map((k) => V[k] || '').join();

/* What the router did since: '' while there is nothing to follow. */
function sinceText(w) {
  if (!w) return '';
  const lead = trText('delivery.sinceTheChange')`Since the change: `;
  if (w.off) return trText('delivery.theStickIsNotRegistered')`${lead}the stick is not registered with the OLT, so nothing can be seen yet.`;
  const y = w.T && w.T.way;
  if (y && y.way === 'unanswered') {
    return trText('delivery.yourRouterSendsAndNothing')`${lead}your router sends, and nothing comes back for three minutes. Compare the VLAN and who adds it with what your provider says, or go back to the choice you had.`;
  }
  if (w.T && w.T.held && w.T.held.held) {
    return trText('delivery.somethingOnTheRouterSide')`${lead}something on the router side sends, and the stick lets none of it out. Compare the choice with what your router sends: untagged, or with the VLAN.`;
  }
  /* Some OLTs send unicast of their own, also to a router that never sent. */
  const sent = y && (y.asks > 0 || y.outUcast !== null || y.asked > y.start);
  if (sent && y.sawIn) return trText('delivery.yourRouterSendsAndAnswers')`${lead}your router sends, and answers come back.`;
  if (y && y.asks && y.way === 'quiet') return trText('delivery.yourRouterSendsLittleAnd')`${lead}your router sends little, and nothing has come back yet.`;
  if (y && y.asks) return trText('delivery.yourRouterSendsNoAnswer')`${lead}your router sends. No answer yet: give it three minutes.`;
  return trText('delivery.waitingForYourRouterTo')`${lead}waiting for your router to send.`;
}

/* The line has been in O5 for a minute: before that the OLT may still be
   writing the MIB, and what is not there yet is no proof. An image that does
   not say how long is counted in polls. */
let STEADY = false;
let IN_O5 = 0;
const STEADY_S = 60;
const STEADY_POLLS = 5;
/* An answer from before the OLT set up the line is asked again with the polls,
   EARLY_TRIES times at most. */
const EARLY = /no service yet|the rules in force were not built with it/;
const EARLY_TRIES = 20;
let TRIES = 0;

/* One status poll (app.js), with what trackLink() takes. */
function vlanPoll(p) {
  const o5 = !!p.facts && p.facts.state === 'O5';
  const age = String((p.st || {}).in_state_s ?? '').trim();
  IN_O5 = o5 ? IN_O5 + 1 : 0;
  STEADY = o5 && (/^\d+$/.test(age) ? Number(age) >= STEADY_S : IN_O5 >= STEADY_POLLS);
  if (!o5) forgetFilterVids();
  if (HOST && NOW.asked) {
    if (o5 && NOW.r && EARLY.test(NOW.r.outer) && TRIES < EARLY_TRIES) { TRIES++; readVlan(); }
    else if (STEADY && !FACTS) readFacts();
  }
  if (RAN === null && imageAware()) {
    RAN = keysOf(S.VALUES);
    if (store((s) => s.getItem(AFTER_RESTART))) { store((s) => s.removeItem(AFTER_RESTART)); WAIT = { T: null, off: false }; }
  }
  if (!WAIT) return;
  WAIT.T = trackLink(WAIT.T, p).T;
  WAIT.off = !(p.facts && p.facts.state === 'O5');
  paintSince();
}

/* An apply of omcid worked (save.js says so with an event). */
function vlanApplied() {
  const now = keysOf(S.VALUES);
  if (RAN !== null && now !== RAN) {
    WAIT = { T: null, off: false };
    /* A change that waits for a restart starts over with the page after it. */
    store((s) => (vlanHeld(S.VALUES, NOW.r) ? s.setItem(AFTER_RESTART, '1') : s.removeItem(AFTER_RESTART)));
  }
  RAN = now;
  paintSince();
  if (HOST && NOW.asked) readVlan();
}

/* --- the card --------------------------------------------------------------- */

/* Whether the VLAN handling of V waits for a restart: the switch takes the
   TPID of the outer tag when the stick starts, on and off alike. */
const vlanHeld = (V, r) => (twoTags(vlanChoice(V)) ? !(r && r.tpid) : !!(r && r.tpid) && V[TPID] !== '1');

/* The last answer about what runs, kept over a redraw. */
const NOW = { r: null, error: '', asked: false };
let FACTS = null;
let HOST = null;
let PARTS = {};
let REDRAW = () => {};
let CHOOSING = false;

async function readVlan() {
  NOW.asked = true;
  const d = await fetchOmci({ cmd: 'vlan' }, { timeout: 10000 });
  NOW.r = d.ok ? parseVlan(d.raw) : null;
  NOW.error = d.ok ? '' : d.error;
  paint();
  if (STEADY && !FACTS) await readFacts();
}

/* The VLANs of the OLT are looked up once, not at every draw: two more reads
   of the MIB. The override of the filters can change after it, see paint(). */
async function readFacts() {
  const mine = FACTS = { only: null };
  mine.only = onlyVids(await fetchMe('47').catch(() => null), await filterDump(), {});
  paint();
}

/* Whether omcid reads a key under the choice stored in V. */
const reads = (V, k) => {
  const id = vlanChoice(V);
  return k === TYPE || (id !== 'olt' && (k === MODE || k === OUTER)) || CHOICES.find(([c]) => c === id)[3].includes(k);
};

/*
 * What to say when a live apply of `pairs`, still to be written, takes a VLAN
 * change saved earlier along, or null. omcid compares its store with what it
 * runs and names the keys, as numbers, so 010 is 10. A key of `pairs` is no
 * longer the earlier change, and one the choice does not read changes nothing.
 * An omcid before odi-oss v1.19.0 never names them, and asking it loads the
 * store, so only a firmware with the outer VLAN, a later one, is asked. The
 * line is the last of the answer: a cut one may lack it. Not certain, it is
 * said as such, and only when `own`, what the change itself does, is empty.
 */
async function waitingRisk(pairs, own) {
  const d = S.FW.outer_vid ? await fetchOmci({ cmd: 'vlan' }, { timeout: 10000 }) : null;
  const r = d && d.ok && !d.truncated ? parseVlan(d.raw) : null;
  let V = S.VALUES;
  /* What waits may be stored since this page read the values: from another one, or with flash set. */
  if (r && r.waits.length) { try { V = await get('/api/values', { timeout: 10000 }); } catch (e) { /* the ones it has */ } }
  const after = { ...V, ...Object.fromEntries(pairs) };
  if (r) return r.waits.some((k) => !pairs.some(([p]) => p === k) && reads(after, k)) ? waitingVlanRisk(after, true) : null;
  return own ? null : waitingVlanRisk(after);
}

/* The view came on screen, on a page opened there before the first draw. */
let WANTED = false;
const showVlan = () => { WANTED = true; TRIES = 0; return HOST ? readVlan() : undefined; };

/* Why a choice cannot be taken, or ''. */
const blocked = (id) => (twoTags(id) && !outerKnown() ? (S.FW.outer_vid === false
  ? trText('delivery.thisFirmwareHasNoSetting')`This firmware has no setting for it. Update the firmware to use it.` : trText('delivery.theStickDidNotSay')`The stick did not say whether this firmware can do it. Reload the page.`) : '');

function choose(id) {
  for (const k of [VID, PRI, OUTER]) if (EDITS.has(k)) KEPT[k] = EDITS.get(k);
  const keys = choiceKeys(id, S.VALUES, num);
  for (const k of VLAN_SET) EDITS.delete(k);
  for (const [k, v] of keys) EDITS.set(k, v);
  S.VLAN_PICK = id;
  CHOOSING = true;
  REDRAW(id === 'stick' || twoTags(id));
  CHOOSING = false;
  const again = $('#vlan-' + id);
  if (again) again.focus();
  document.dispatchEvent(new Event('edits-changed'));
}

const fill = (node, ...kids) => { node.textContent = ''; node.append(...kids); };
const say = (node, text) => { if (node.textContent !== text) setText(node, text); node.hidden = !text; };

/* What saving the edits costs and stops, beside the choice before the save. */
function costOf(id) {
  if (![...EDITS.keys()].some((k) => VLAN_SET.includes(k))) return null;
  const after = vlanNow();
  if (twoTags(id)) {
    return vlanHeld(after, NOW.r) ? ['reboot', trText('delivery.worksOnlyAfterARestart')`Works only after a restart of the stick, about two minutes without internet. ${id === 'both' ? trText('delivery.untilThenTheStickAdds')`Until then the stick adds the inner VLAN alone.` : trText('delivery.untilThenWhatTheRouter')`Until then what the router sends passes as is.`}`]
      : ['live', trText('delivery.worksAtOnceTheStick')`Works at once: the stick has started for two tags.`];
  }
  const [was, now] = [S.VALUES, after].map((v) => v[TPID] === '1');
  if (now && !was) return ['reboot', trText('delivery.afterTheNextRestartThe')`After the next restart the stick drops everything that comes down with one VLAN tag. Only a line whose OLT sends rules with two tags needs SVLAN_TPID_8100.`];
  /* Never started with it, so nothing is dropped and nothing waits. */
  return was && !now && !(NOW.r && !NOW.r.tpid)
    ? ['reboot', trText('delivery.restartTheStickRightAfter')`Restart the stick right after the save: until then it still works for two tags, and drops what comes down with one.`] : null;
}

/* Everything that follows the numbers and the answers, with the rows left alone. */
function paint() {
  if (!HOST) return;
  const id = vlanPicked();
  for (const [c] of CHOICES) fill(PARTS[c], drawing(c));
  const vid = onFibre(id);
  const n = /^\d+$/.test(vid) ? Number(vid) : 0;
  /* The owner replaced a forward operation: the filters are not what they say. */
  const only = FACTS && !S.VALUES.RTK_DEVINFO_SPECVER && FACTS.only;
  say(PARTS.none, n && only && !only.includes(n)
    ? trText('delivery.theOltSetUpNoservice')`The OLT set up no service on VLAN ${n}. It has VLAN ${only.sort((a, b) => a - b).join(', ')}.` : '');
  /* Why Save is off, in sight: these are not told under a field. */
  const todo = vlanPickProblems();
  say(PARTS.todo, todo.length ? trText('delivery.notReadyToSave')`Not ready to save: ${joined(todo.map(([, w]) => w), '; ')}.` : '');
  const cost = costOf(id);
  PARTS.cost.hidden = !cost;
  if (cost) fill(PARTS.cost, costBadge(cost[0]), el('span', '', joined([' ', cost[1]])));
  const f = inForce(NOW.r, S.VALUES);
  const text = !NOW.asked ? trText('delivery.reading')`Reading…` : NOW.error ? trText('delivery.theStickCouldNotBe')`The stick could not be asked: ${NOW.error}` : f.text;
  fill(PARTS.now, el('b', f.ok === true ? 'good' : f.ok === false ? 'warn' : '', f.ok === true ? trText('delivery.theSavedChoiceIsIn')`The saved choice is in force. ` : f.ok === false ? trText('delivery.theSavedChoiceIsNot')`The saved choice is not in force. ` : ''),
    el('span', '', text));
  paintSince();
}
function paintSince() { if (HOST) say(PARTS.since, sinceText(WAIT)); }

/* Whether the card takes the place of the rows: on an image that says what it
   reads, with every key of the choices that are not new. */
const hasCard = () => imageAware() && [TYPE, MODE, VID, PRI].every((k) => settingOf(k) && S.SCHEMA.some((r) => r.name === k));

/*
 * The card, at the top of `host`; answers the names of the rows it takes over.
 * row(name) draws the row of a key, redraw(fillVid) all of them again.
 */
function renderDelivery(host, row, redraw) {
  HOST = host;
  REDRAW = redraw;
  if (![...EDITS.keys()].some((k) => VLAN_SET.includes(k))) {
    S.VLAN_PICK = null;
    if (!CHOOSING) KEPT = {};
  }
  if (!S.VLAN_PICK) S.VLAN_PICK = vlanChoice(vlanNow());
  const id = S.VLAN_PICK;
  PARTS = {};
  const set = el('fieldset', 'deliver');
  set.append(el('legend', '', trText('delivery.whatDoesYourRouterSend')`What does your router send?`));
  for (const [c, label, help, keys] of CHOICES) {
    const no = blocked(c);
    const li = el('div', 'deliver-choice' + (c === id ? ' on' : '') + (no ? ' off' : ''));
    const r = el('input');
    r.type = 'radio';
    r.name = 'vlan-delivery';
    r.id = 'vlan-' + c;
    r.value = c;
    r.checked = c === id;
    r.disabled = !!no && c !== id;
    r.setAttribute('aria-describedby', 'vlan-help-' + c);
    r.onchange = () => choose(c);
    const name = el('label', '', label);
    name.htmlFor = r.id;
    const body = el('div', 'deliver-body');
    body.id = 'vlan-help-' + c;
    const about = el('p', 's-help', help);
    if (twoTags(c)) about.append(el('b', '', trText('delivery.experimental')` Experimental.`));
    body.append(about);
    if (no) body.append(el('p', 's-warn', no));
    PARTS[c] = el('div', '');
    li.append(r, name, body, PARTS[c]);
    if (c === id) li.append(picked(c, keys, row));
    set.append(li);
  }
  PARTS.now = el('p', 'deliver-now');
  PARTS.since = el('p', 'deliver-since');
  PARTS.since.setAttribute('role', 'status');
  const again = el('button', 'quiet', trText('omci.readAgain')`Read again`);
  again.type = 'button';
  again.onclick = () => { forgetFilterVids(); return once(again, readVlan); };
  const foot = el('div', 'deliver-foot');
  foot.append(PARTS.now, again, PARTS.since);
  host.append(set, foot);
  paint();
  if (WANTED && !NOW.asked) readVlan();
  return [TYPE, MODE, VID, PRI, OUTER, ...(twoTags(id) ? [TPID] : [])];
}

/* The part of the choice that is picked: its numbers, what it stops and costs. */
function picked(id, keys, row) {
  const box = el('div', 'deliver-more');
  for (const k of keys) { const r = row(k); if (r) box.append(r); }
  PARTS.none = el('p', 's-warn');
  PARTS.cost = el('p', 'deliver-cost');
  PARTS.todo = el('p', 's-warn');
  box.append(PARTS.todo, PARTS.none, PARTS.cost);
  if (twoTags(id)) {
    box.append(el('p', 's-help', trText('delivery.whileItRunsOnlyThe')`While it runs, only the service on the outer VLAN works: every other service of the line stops, TV and phone too, and IGMP snooping does not run. The page of the stick answers on its untagged address only, not inside a VLAN of the line.`));
  }
  const lacks = !EDITS.has(TPID) && id === vlanChoice(S.VALUES) && missingKey(S.VALUES);
  if (lacks) {
    const on = lacks[1] === '1';
    const p = el('p', 's-warn deliver-lacks', on ? trText('delivery.svlanTpid8100IsOffand')`SVLAN_TPID_8100 is off, and the outer VLAN needs it. `
      : trText('delivery.svlanTpid8100IsOnwith')`SVLAN_TPID_8100 is on with no outer VLAN: once the stick has started with it, nothing comes down with one tag. `);
    const b = el('button', 'chip', on ? trText('delivery.turnItOn')`Turn it on` : trText('delivery.turnItOff')`Turn it off`);
    b.type = 'button';
    b.onclick = () => { EDITS.set(lacks[0], lacks[1]); REDRAW(false); document.dispatchEvent(new Event('edits-changed')); };
    p.append(b);
    box.append(p);
  }
  return box;
}

document.addEventListener('edits-changed', () => { if (HOST) paint(); });
document.addEventListener('omci-applied', vlanApplied);

export {
  renderDelivery, hasCard, showVlan, waitingRisk, vlanPoll, filterVidsOnce, forgetFilterVids,
  choiceKeys, missingKey, parseVlan, inForce, onlyVids, sinceText, CHOICES,
};
