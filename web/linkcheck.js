/*
 * The link check: five stages a line goes through, from light on the fibre to
 * traffic, and one finding for the first stage that fails:
 *   stage   the stage it is about, null when the line works
 *   cls     'bad', 'warn' or 'good'
 *   head    the state in a few plain words, without a full stop: the headline of Status
 *   what    what it means, '' when head says it all
 *   todo    the one thing to do, or ''
 *   links   the pages to do it on, keys of PAGES in status.js
 *   seen    the evidence it rests on; '' where there is nothing to do or nothing is wrong
 *   text    what and todo in one, for the setup wizard; after head on a line that works
 *
 * "Not in O5" covers very different faults. An OLT that does not know the
 * serial number leaves the ONU in O3 without an ONU-ID; one that refuses the
 * password ranges it and throws it out again; an O7 is the OLT switching the
 * laser off; a MIB reset loop is OMCI failing after registration; and a line
 * can be provisioned and still carry nothing. Each of those has its own fix,
 * so each gets its own finding instead of one hint for all of them.
 *
 * Everything here is pure: linkCheck() takes the facts, plain values the page
 * already reads (/api/status, `omcicli state`, the GEM port count, the port
 * counters), and returns the stages. make check drives it with each case.
 * A fact the image does not report (the stock firmware has no
 * /proc/odi_gpon and no `omcicli state`) is null, and the stage that needs it
 * says "unknown" rather than guessing.
 */

import { joined, ending, trText } from './i18n.js';
import { attr } from './omci.js';
import { OPTICS } from './status.js';

/* Polls of the Status tab (15 s apart): see trackLink(). */
const POLL_S = 15;
const STALL_NOT_O5 = 4;
const STALL_IN_O5 = 8;
const IDLE_FAIL = 3;
const FIBRE_PORT = '2';
const HOST_PORT = '0';
const CPU_PORT = '3';
/*
 * When "the router sends and nothing comes back" is said: no answer from the
 * fibre for WAY_MS, while unicast and broadcast frames go out at SENT_MIN in
 * that time or more. A router that has a connection gets unicast answers well
 * within that time (ARP, PPPoE echo, DNS), and one that is asking for one
 * repeats its broadcast. Multicast is not counted: a router announces itself
 * with it whether or not anything answers, and a few of them do so with one
 * broadcast a minute, which SENT_MIN is above.
 *
 * A unicast frame alone is not an answer: some OLTs send a few of their own on
 * lines where the router never got a connection. So it counts as one when the
 * router sends unicast too, or, for a router that only asks (ARP), when there
 * is one for every ASK_PER_ANSWER frames it sent in the last WAY_MS, or more.
 */
const WAY_MS = 180000;
const SENT_MIN = 4;
const ASK_PER_ANSWER = 3;
/* The ports are read one after the other, so a frame of the stick itself can
   be in one count and not yet in the other. That only lowers the difference,
   for one poll: by up to 16 frames in a third of the polls of a stick under
   heavy management load, and hardly ever without it. So the highest of
   DIFF_POLLS polls is taken, and SKEW frames on top. */
const DIFF_POLLS = 4;
const SKEW = 3;
/*
 * How long O5 lasts before the OLT ends it. Lines that refused the password
 * ended it 0.1 to 0.2 s after O5, lines that refused the vendor id or the
 * software version after 3 to 17 s. The driver counts in steps of about a
 * second, so what lies between the two bounds names both. Past SETTLED_MS
 * the line had registered, and the cause is not read from the length.
 */
const O5_ATONCE_MS = 1000;
const O5_LATER_MS = 2000;
const SETTLED_MS = 60000;
/*
 * When the O5 under way has outlasted the ones that were cut, so those no
 * longer say what the line does: twice their average, and KEPT_MS at least,
 * past the longest of the refused ones above.
 */
const KEPT_MS = 20000;
/*
 * Polls without a new try to register after which the earlier ones say nothing
 * about the line any more: a corrected password can be followed by a wrong
 * serial number. Six minutes: some OLTs let a line they refused try again only
 * after about four.
 */
const TRIES_OLD = 24;
/* Polls in O5 with next to no upstream grant (GRANTS_MIN a second) since the
   poll before, after which that is said. An OLT that serves a line grants it a
   thousand times a second or more; the few of the ranging itself can be added
   to the total late, as the driver counts once a second. For the same reason
   polls closer than GRANTS_APART_MS (a refresh by hand) say nothing. */
const NO_GRANTS = 2;
const GRANTS_APART_MS = 5000;
const GRANTS_MIN = 0.5;
/* Polls after the last one without grants that it is still said for: past the
   time between two O5 of such a line, and short of blaming it for the next
   fault. */
const NO_GRANTS_KEPT = 8;
/* Frames without an answer after which a silence does not start the time over. */
const ASKS_KEPT = 4;
/* A pause of a router that got its answers until then: a restart, for
   example. It has the whole time for an answer again. */
const PAUSE_MS = 60000;
/* What was sent before a silence this long says nothing about what is sent
   after it: past twice the pause of a DHCP client between two bursts. */
const ASKS_OLD_MS = 660000;
const WAITING = [trText('linkcheck.connectedTheSetUpIs')`Connected, the set-up is not done yet`, trText('linkcheck.theStickIsConnectedAnd')`The stick is connected and waits for your provider to set up the line.`];
const NOTHING_OUT = trText('linkcheck.nothingGoesOutNow')`, nothing goes out now`;
const HELD_BACK = [NOTHING_OUT, trText('linkcheck.somethingOnTheRouterSide')`Something on the router side sends, but the stick lets none of it out on the fibre.`,
  trText('linkcheck.ifTheRouterIsOn')`If the router is on, check the VLAN setting (the stick or the router tags) and that its WAN is the port the stick is in.`, 'config/vlan'];
/* One text for a fibre port without a byte and for one that only receives: a
   quiet line goes from one to the other and back, and the page would too. */
const ROUTER_OFF = [NOTHING_OUT, trText('linkcheck.thatIsNormalWhileThe')`That is normal while the router is off.`, trText('linkcheck.ifItIsOnCheck')`If it is on, check the VLAN setting (the stick or the router tags) and that its WAN is the port the stick is in.`, 'config/vlan'];
/* omcid's loop threshold (odi-oss events.c, MIBLOOP_RESETS). */
const LOOP_RESETS = 3;

const STAGES = [
  ['light', trText('linkcheck.light')`Light`],
  ['registered', trText('linkcheck.registered')`Registered`],
  ['omci', trText('linkcheck.omciWithTheOlt')`OMCI with the OLT`],
  ['services', trText('linkcheck.servicesSetUp')`Services set up`],
  ['traffic', trText('linkcheck.traffic')`Traffic`],
];

/*
 * `omcicli state` as { state, mibSync, resets, asks }; resets is null on an
 * omcid without the line (before AndreZiviani/odi-oss#393). asks: how many
 * kinds of request of the OLT omcid did not know (unknown) and answered with
 * a failure (refused), 0 without the lines. Null for no answer.
 */
function omciState(raw) {
  if (!raw || !/^onu state\s*:/m.test(raw)) return null;
  const m = (re) => { const r = re.exec(raw); return r ? r : null; };
  const st = m(/^onu state\s*:\s*(O\d)/m);
  const sync = m(/^mib sync\s*:\s*(\d+)/m);
  const r = m(/^mib resets\s*:\s*olt (\d+)\s+local (\d+)\s+olt in last (\d+) s (\d+)\s+loop (yes|no)/m);
  const unk = m(/^unknowns\s*:\s*me (\d+)\s+msg (\d+)/m);
  /* One line for each kind, and past 16 of them their number. */
  const more = m(/^ +(\d+) more in /m);
  return {
    state: st ? st[1] : null,
    mibSync: sync ? Number(sync[1]) : null,
    resets: r ? {
      olt: Number(r[1]), local: Number(r[2]), windowS: Number(r[3]),
      recent: Number(r[4]), loop: r[5] === 'yes',
    } : null,
    asks: { unknown: unk ? Number(unk[1]) + Number(unk[2]) : 0,
      refused: (raw.match(/^ +rejected /gm) || []).length + (more ? Number(more[1]) : 0) },
  };
}

/* /api/status onu_id: the number, null for none (-1), undefined when the
   image does not report it (the stock firmware). */
function onuIdOf(v) {
  if (v === undefined || v === null || !/^-?\d+$/.test(String(v).trim())) return undefined;
  const n = Number(String(v).trim());
  return n >= 0 && n < 255 ? n : null;
}

/* /api/status alloc_ids, "N id id ...": the count, null when not reported. */
function allocCount(v) {
  if (v === undefined || v === null) return null;
  const m = /^\s*(\d+)/.exec(String(v));
  return m ? Number(m[1]) : null;
}

/* /api/status o7_hold, "keep K held H": a kept Emergency Stop in force. */
const o7Held = (v) => /\bheld 1\b/.test(String(v || ''));

/*
 * Receive power outside what the stick is made for: '' inside it, or not read.
 * Compared as shown, with one decimal. A reading that cannot be true is none:
 * all ones is 8.2 dBm, more than an OLT sends, and below RX_O5_MIN it is three
 * steps of 0.1 uW or less, on which no line stays in O5.
 */
const RX_MAX = 8;
const RX_O5_MIN = -35;
function lightOff(rx, state) {
  if (typeof rx !== 'number' || rx > RX_MAX || (state === 'O5' && rx < RX_O5_MIN)) return '';
  const v = Number(rx.toFixed(1));
  return v < OPTICS.rx.winLo ? 'weak' : v > OPTICS.rx.winHi ? 'strong' : '';
}

/*
 * Why nothing of the router goes out, for the two causes the MIB names. Asked
 * only when heldBack() says so. omcid builds a service from each Ethernet port
 * (class 11) or VEIP (329) a bridge port (47) points to, by its id alone, and
 * sends the tag of the stick (`pri`, null when it adds none) to the GEM port
 * its 802.1p mapper (130) names for that priority. A mapper that names one
 * GEM port for all it names carries every priority. Only what is certain is
 * said: null when a table was not read whole, or a bridge port is of another
 * kind. An IW TP (266) of option 6 is the broadcast GEM and no service.
 *   services  parseServices(); a rule that is live upstream ends the first,
 *             one that adds a tag the second
 *   mib       { class: dump }, as fetchMe() returns them
 */
function deadEnd(services, mib, pri) {
  const rows = (c) => (mib[c].instances || []).map((x) => ({ id: Number(x.id), v: (k) => Number(attr(x, k)) }));
  const whole = (...cs) => cs.every((c) => mib[c] && mib[c].ok && !mib[c].truncated && mib[c].rows === mib[c].instances.length
    && !mib[c].instances.some((x) => x.truncated));
  const y = services && services.summary;
  if (!y || y.rebuild_pending !== '0' || y.pending !== '0' || y.dry_run !== '0' || !whole('47')) return null;
  const up = services.rows.filter((x) => x.state === 'live' && x.kind === 'forward' && x.dir !== '2');
  const ports = rows('47').map((x) => ({ type: x.v('TPType'), to: x.v('TPPointer') }));
  const uni = ports.filter((x) => x.type === 1 || x.type === 11);
  if (!up.length && uni.length && whole('11', '329')) {
    const have = [...rows('11'), ...rows('329')].map((x) => x.id);
    if (!uni.some((x) => have.includes(x.to))) {
      return { why: 'port', veip: uni.some((x) => x.type === 11) && !rows('329').length, to: uni.map((x) => x.to), have };
    }
  }
  if (pri === null || up.some((x) => x.inner_action === 'push' || x.outer_action === 'push') || !whole('130', '266')) return null;
  const iw = new Map(rows('266').map((x) => [x.id, x.v('IwOpt')]));
  const maps = new Map(rows('130').map((x) => [x.id, x.v]));
  const to = ports.filter((x) => !uni.includes(x) && x.type !== 6 && !(x.type === 5 && iw.get(x.to) === 6));
  const split = to.every((x) => {
    const m = x.type === 3 && maps.get(x.to);
    if (!m) return false;
    const names = [0, 1, 2, 3, 4, 5, 6, 7].map((p) => m('IwTpPtrPbit' + p));
    const used = (n) => n !== 0 && n !== 0xffff && iw.has(n);
    return new Set(names.filter(used)).size > 1 && !used(names[pri]);
  });
  return to.length && split ? { why: 'priority', pri } : null;
}

/*
 * The checks, in order. f:
 *   state      'O1'..'O7' or null      los   LOS or LOF asserted
 *   rx         receive power in dBm or null
 *   onuId      the ONU-ID the OLT assigned, null for none, undefined when
 *              the image does not report it
 *   alloc      Alloc-IDs assigned, or null when not reported
 *   o7Held     the stick keeps an OLT disable (GPON_KEEP_DISABLE)
 *   stalled    long enough before O5 that it is not still registering
 *   ranged     since the stall began the line got an ONU-ID or reached O4,
 *              O5 or O6 (true), never did (false), or not tracked (undefined)
 *   drops      { n, ms, loop, trying }: how often the OLT ended an O5 since the line was
 *              last settled and how long those lasted on average, null when
 *              that says nothing (o5Drops()); loop when it has gone on for
 *              minutes and the O5 under way is not longer than those; trying
 *              when that O5 may still be cut like them. Null for none, when not
 *              reported, or when the last try is long ago
 *   noGrants   the OLT gave no upstream time while the line was in O5
 *   settled    whether the line was registered for a minute or more before
 *              (since the page was opened, or by the totals)
 *   omci       omciState(), or null
 *   gem        GEM port network CTPs in the MIB, or null
 *   traffic    { in, out }: bytes on the fibre port since the last sample,
 *              null until there are two samples, undefined when the caller
 *              does not measure it (the setup wizard)
 *   idle       how many samples in a row moved no byte on the fibre port
 *   way        which way frames went lately, trafficWay()
 *   dead       deadEnd(), or null
 *   refused    how many VLAN tables of the OLT omcid could not apply, when it says so
 *   safe       a safe-mode boot, which keeps the fibre off
 *   trial      the phase of a login trial that runs (identitytrial.js), or ''
 *   identity   whether the stored identity is reported (the switch of Config, ONU
 *              identity); undefined when the page does not know
 */
function linkCheck(f) {
  const out = STAGES.map(([key, name]) => ({ key, name, status: 'wait', evidence: '' }));
  const at = (k) => out.find((s) => s.key === k);
  const done = (k, status, evidence) => { Object.assign(at(k), { status, evidence }); };
  const verdict = (k, cls, head, what, todo = '', ...links) => ({ state: (f && f.state) || null, stages: out, finding: {
    stage: k, cls, head, what, todo, links, seen: todo && cls !== 'good' ? at(k).evidence : '',
    text: joined([cls === 'good' && joined([head, '.']), what, todo].filter(Boolean), ' ') } });

  /* Requests of the OLT the stick did not know or refused. A line that works has
     some too, so they are shown beside a fault of the OMCI, never as one. */
  const withAsks = (v) => {
    const a = (f.omci && f.omci.asks) || { unknown: 0, refused: 0 };
    const said = joined([a.unknown && trText('linkcheck.notKnown')`${a.unknown} not known`, a.refused && trText('linkcheck.refused')`${a.refused} refused`].filter(Boolean), trText('common.and')` and `);
    if (said) v.finding.seen = joined([v.finding.seen, trText('linkcheck.kindsOfRequestOfThe')`. Kinds of request of the OLT: ${said} (working lines have some too; the diagnostics bundle lists them in omcid-unknown.txt)`]);
    return v;
  };

  if (!f) {
    for (const s of out) s.status = 'unknown';
    return verdict(null, 'warn', trText('linkcheck.noAnswerFromTheStick')`No answer from the stick`, trText('linkcheck.noAnswerFromTheStickyet')`No answer from the stick yet.`);
  }

  /* A safe-mode boot never reaches O5: the stick has restarted since the page heard of it. */
  if (f.safe && f.state !== 'O5') {
    for (const s of out) s.status = 'unknown';
    return verdict(null, 'warn', trText('linkcheck.safeModeTheFibreIs')`Safe mode, the fibre is off`, trText('linkcheck.theLineStaysDownUntil')`The line stays down until the stick restarts in the normal way. The bar at the top says more.`);
  }

  /* 1. Light. */
  const rxText = f.rx === null || f.rx === undefined ? trText('linkcheck.noReceiveReading')`no receive reading` : trText('linkcheck.receiveDbm')`receive ${f.rx.toFixed(1)} dBm`;
  const off = lightOff(f.rx, f.state);
  const strength = off === 'weak' ? trText('linkcheck.weak')`weak` : trText('linkcheck.strong')`strong`;
  const range = trText('linkcheck.theStickIsMadeFor')`The stick is made for ${OPTICS.rx.winLo} to ${OPTICS.rx.winHi} dBm.`;
  const lightTodo = off === 'weak' ? trText('linkcheck.cleanTheConnectorsAndCheck')`Clean the connectors and check the fibre for a tight bend. If it stays weak, ask your ISP to check the line.`
    : trText('linkcheck.askYourIspToCheck')`Ask your ISP to check the power: the line may need an attenuator.`;
  if (f.los) {
    done('light', 'fail', trText('linkcheck.losOrLofAsserted')`LOS or LOF asserted, ${rxText}`);
    /* Below the scale there is no light to speak of: that is the finding after this. */
    if (off && f.rx >= OPTICS.rx.lo) return verdict('light', 'bad', trText('linkcheck.theLightIsToo')`The light is too ${strength}`, trText('linkcheck.theLightOnTheFibre')`The light on the fibre is too ${strength} to use (loss of signal or framing). ${range}`, lightTodo);
    return verdict('light', 'bad', trText('linkcheck.noUsableLightOnThe')`No usable light on the fibre`, trText('linkcheck.withoutLightTheStickCannot')`Without light the stick cannot connect (loss of signal or framing).`, trText('linkcheck.checkThatTheFibreIs')`Check that the fibre is in the right port, that the connector is all the way in, and that it is clean.`);
  }
  done('light', 'ok', off ? joined([rxText, strength], ', ') : rxText);

  /* The bar of the trial says how it goes, and ends it by itself. */
  if (f.trial === 'applying' || f.trial === 'reverting') {
    done('registered', 'wait', f.state || trText('linkcheck.noState')`no state`);
    return verdict('registered', 'warn', f.trial === 'applying' ? trText('linkcheck.tryingTheNewLogin')`Trying the new login` : trText('linkcheck.goingBackToTheLogin')`Going back to the login before`,
      trText('linkcheck.theInternetIsDownWhile')`The internet is down while the stick registers. The bar at the top says how it goes.`);
  }

  /* 2. Registered with the OLT. */
  /* null: the image says there is none; undefined: it does not say. */
  const id = f.onuId;
  if (f.state === 'O7') {
    done('registered', 'fail', joined(['O7', f.o7Held ? trText('linkcheck.disableKeptAcrossRestarts')`, disable kept across restarts` : '']));
    return verdict('registered', 'bad', trText('linkcheck.yourProviderSwitchedTheConnection')`Your provider switched the connection off`, trText('linkcheck.theOltDisabledThisOnu')`The OLT disabled this ONU (O7, emergency stop): the laser is off until the OLT enables it again.${f.o7Held ? trText('linkcheck.gponKeepDisableKeepsIt')` GPON_KEEP_DISABLE keeps it across restarts of the stick.` : ''}`,
      trText('linkcheck.thatIsYourIspS')`That is your ISP's decision, not a setting here: ask them why.`, ...(f.o7Held ? ['config/line'] : []));
  }
  const drops = f.drops || null;
  /* Every advice to check the identity: with the switch off no value set
     there reaches the OLT, so changing one alone does nothing. */
  const idOff = f.identity === false
    ? trText('linkcheck.theStickReportsTheImage')` The stick reports the image defaults now, not the values stored there: "Report the stored identity" turns them on.` : '';
  const loop = !!(drops && drops.loop);
  const held = drops && drops.ms !== null ? drops.ms : undefined;
  /* The OLT accepted this stick for a while: a restart or a change on its side
     drops a line too, and then no setting here is at fault. */
  const before = f.settled ? trText('linkcheck.thisLineWasRegisteredBefore')` This line was registered before, so if you changed nothing, wait some minutes and ask your ISP first.` : '';
  const trying = !!(drops && drops.trying);
  if (f.noGrants) {
    done('registered', 'fail', trText('linkcheck.noUpstreamTimeFromThe')`${f.state || trText('linkcheck.noState')`no state`}, no upstream time from the OLT`);
    return verdict('registered', 'bad', trText('linkcheck.connectedButNotAllowedTo')`Connected, but not allowed to send`, trText('linkcheck.theOltRegisteredThisStick')`The OLT registered this stick but gives it no time to send, so nothing goes out and the connection starts over from time to time.`, trText('linkcheck.noSettingHereIsKnown')`No setting here is known to cause that: ask your ISP to check the line on the OLT.`);
  }
  /* Before the credentials: a poor receive can end the registration as well.
     Not when the OLT is seen to cut each O5, which light does not do so evenly. */
  if (off && f.state !== 'O5' && f.stalled && held === undefined) {
    done('registered', 'fail', f.state || trText('linkcheck.noState')`no state`);
    done('light', 'fail', at('light').evidence);
    return verdict('light', 'bad', trText('linkcheck.theLightIsToo')`The light is too ${strength}`, trText('linkcheck.theLightOnTheFibreis')`The light on the fibre is too ${strength}, which can keep the line from registering. ${range}`, lightTodo);
  }
  if (f.state !== 'O5' || loop || trying) {
    const where = joined([f.state || trText('linkcheck.noState')`no state`,
      id === null ? trText('linkcheck.noOnuId')`, no ONU-ID` : typeof id === 'number' ? trText('linkcheck.onuId')`, ONU-ID ${id}` : '',
      drops ? trText('linkcheck.droppedTime')`, dropped ${drops.n} time${ending(drops.n === 1 ? '' : 's')}${held === undefined ? '' : trText('linkcheck.afterInO5')` after ${held < O5_ATONCE_MS ? trText('linkcheck.lessThanASecond')`less than a second` : trText('linkcheck.aboutS')`about ${Math.round(held / 1000)} s`} in O5`}` : '']);
    if ((!f.stalled || trying) && !loop) {
      done('registered', 'wait', where);
      return verdict('registered', 'warn', trText('linkcheck.connectingToYourProvider')`Connecting to your provider`, trText('linkcheck.registeringWithTheOlt')`Registering with the OLT…`);
    }
    done('registered', 'fail', where);
    /*
     * The driver forgets the ONU-ID on every fall back to O2/O3, so the ID
     * seen now does not tell a refused serial from a refused password. What
     * does is whether the line got further since it stalled (f.ranged: an
     * ONU-ID, O4, O5 or O6 seen): an OLT that does not know the serial never
     * assigns an ID; one that refuses the password ranges the ONU, asks for
     * the password in O5 and deactivates it. The LOID is checked later, over
     * OMCI, so it does not keep a line from registering. How long O5 lasted
     * tells a refused password from a refused identity.
     */
    const dropped = trText('linkcheck.yourProviderStartsTheConnection')`Your provider starts the connection, then drops it`;
    if (held < O5_ATONCE_MS) {
      return verdict('registered', 'bad', dropped, trText('linkcheck.theOltRangesThisStick')`The OLT ranges this stick and drops it again in less than a second. That usually means it refuses the PLOAM password (GPON_PLOAM_PASSWD).`, trText('linkcheck.checkThePasswordWithYour')`Check the password with your ISP. If it is right, check what the stick reports in Config, ONU identity, the OMCC version first.${before}${idOff}`,
        'config/line', 'config/identity');
    }
    if (held >= O5_LATER_MS) {
      return verdict('registered', 'bad', dropped, trText('linkcheck.theOltRegistersThisStick')`The OLT registers this stick and drops it again after about ${Math.round(held / 1000)} s. A refused PLOAM password usually ends it at once, so it more likely refuses something the stick reports.`,
        trText('linkcheck.checkTheVendorIdAnd')`Check the vendor ID and the software and hardware versions (Config, ONU identity).${before}${idOff}`, 'config/identity');
    }
    if (f.state === 'O4') {
      return verdict('registered', 'bad', trText('linkcheck.theConnectionDoesNotComplete')`The connection does not complete`, trText('linkcheck.theOltAssignedAnOnu')`The OLT assigned an ONU-ID but ranging does not complete (O4). That is rarely a setting.`, trText('linkcheck.lookAtTheEventOnu')`Look at the event=onu_state lines in the log for what ends each try.`, 'system/logs');
    }
    if (f.ranged === true) {
      return verdict('registered', 'bad', dropped, trText('linkcheck.theOltRangesThisStickand')`The OLT ranges this stick and then drops it again before it can stay registered. With light on the fibre that usually means it refuses the PLOAM password (GPON_PLOAM_PASSWD), or something the stick reports.`, trText('linkcheck.checkThePasswordWithYourISP')`Check the password with your ISP, and what is in Config, ONU identity (vendor ID, software and hardware versions).${before}${idOff}`, 'config/line', 'config/identity');
    }
    if (f.ranged === false && (f.state === 'O2' || f.state === 'O3')) {
      return verdict('registered', 'bad', trText('linkcheck.yourProviderDoesNotAnswer')`Your provider does not answer this stick`, trText('linkcheck.theOltHasNotAssigned')`The OLT has not assigned an ONU-ID since the line stalled: it most likely does not know this serial number (GPON_SN).`, trText('linkcheck.checkItWithYourIsp')`Check it with your ISP.${before}`, 'config/line');
    }
    return verdict('registered', 'bad', trText('linkcheck.theStickDoesNotGet')`The stick does not get connected`, trText('linkcheck.stillNotOperationalWithLight')`Still not operational. With light on the fibre, being stuck before O5 usually means a wrong serial number or PLOAM password.`, trText('linkcheck.checkBothWithYourIsp')`Check both with your ISP.`, 'config/line');
  }
  done('registered', 'ok', joined(['O5', typeof id === 'number' ? trText('linkcheck.onuId')`, ONU-ID ${id}` : '',
    f.alloc === null || f.alloc === undefined ? '' : trText('linkcheck.allocId')`, ${f.alloc} Alloc-ID${ending(f.alloc === 1 ? '' : 's')}`]));

  /* 3. OMCI with the OLT. */
  const o = f.omci || null;
  const r = o && o.resets;
  /* omcid keeps the loop flag until a whole window passes without a reset,
     so a loop that has just stopped still has it with fewer recent resets:
     that is said, not failed. */
  const looping = r && r.loop && r.recent >= LOOP_RESETS;
  if (looping) {
    done('omci', 'fail', trText('linkcheck.mibResetsFromTheOlt')`${r.recent} MIB resets from the OLT in ${Math.round(r.windowS / 60)} min`);
    return withAsks(verdict('omci', 'bad', trText('linkcheck.connectedButTheSetUp')`Connected, but the set-up keeps starting over`, trText('linkcheck.mibResetLoopTheOlt')`MIB reset loop: the OLT keeps throwing away what it provisioned and starting again. It usually does not accept something it reads.`, trText('linkcheck.checkTheEquipmentIdThe')`Check the equipment ID, the vendor and product codes and the software versions (Config, ONU identity). What the OLT asked for just before each reset is in the diagnostics bundle, in syslog.txt.${idOff}`, 'config/identity'));
  }
  if (!o) {
    done('omci', 'unknown', trText('linkcheck.omcidStateNotAvailable')`omcid state not available`);
  } else if (o.mibSync === 0 && !f.gem) {
    done('omci', f.stalled ? 'fail' : 'wait', trText('linkcheck.mibDataSync0Nothing')`MIB data sync 0, nothing provisioned${r ? trText('linkcheck.mibResetFromTheOlt')`, ${r.olt} MIB reset${ending(r.olt === 1 ? '' : 's')} from the OLT` : ''}`);
    if (!f.stalled) return verdict('omci', 'warn', ...WAITING);
    /* omcid counts the MIB resets of the OLT, its first step: with none the OLT
       has not begun, and with one it began and stopped. The count is from the
       start of omcid, so a reset made here (new settings that register again)
       leaves it to tell of the time before: then neither is said. */
    if (r && r.olt === 0 && !r.local) {
      return withAsks(verdict('omci', 'bad', trText('linkcheck.connectedButYourProviderSet')`Connected, but your provider set nothing up`, trText('linkcheck.registeredButTheOltHas')`Registered, but the OLT has not begun to provision this stick over OMCI.`,
        trText('linkcheck.askYourIspIfThe')`Ask your ISP if the service is active for this serial number.`));
    }
    return withAsks(verdict('omci', 'bad', trText('linkcheck.connectedButYourProviderSet')`Connected, but your provider set nothing up`, trText('linkcheck.registeredButTheOltHasnot')`Registered, but the OLT has not provisioned anything over OMCI. ${r && !r.local ? trText('linkcheck.itBeganAndThenSet')`It began, and then set nothing up. ` : ''}Some OLTs do that only for an ONU whose identity they expect.`, trText('linkcheck.checkTheEquipmentIdAnd')`Check the equipment ID and the vendor and product codes (Config, ONU identity) against what your ISP supports.${idOff}`, 'config/identity'));
  } else {
    done('omci', r && r.loop ? 'wait' : 'ok', trText('linkcheck.mibDataSync')`MIB data sync ${o.mibSync === null ? '?' : o.mibSync}${r ? trText('linkcheck.oltResetInMin')`, ${r.recent} OLT reset${ending(r.recent === 1 ? '' : 's')} in ${Math.round(r.windowS / 60)} min` : ''}${r && r.loop ? trText('linkcheck.theLoopFlagClearsAfter')`, the loop flag clears after a quiet window` : ''}`);
  }

  /* 4. Services set up. */
  if (f.gem === null || f.gem === undefined) {
    done('services', 'unknown', trText('linkcheck.gemPortsNotRead')`GEM ports not read`);
  } else if (f.gem === 0) {
    done('services', f.stalled ? 'fail' : 'wait', trText('linkcheck.noGemPortInThe')`no GEM port in the MIB${f.alloc === null || f.alloc === undefined ? '' : trText('linkcheck.allocIds')`, ${f.alloc} Alloc-IDs`}`);
    if (!f.stalled) return verdict('services', 'warn', ...WAITING);
    return withAsks(verdict('services', 'bad', trText('linkcheck.connectedButNoServiceIs')`Connected, but no service is set up`, trText('linkcheck.theOltHasNotSet')`The OLT has not set up any service (no GEM port). Without one nothing can pass.`, trText('linkcheck.askYourIspTheOrder')`Ask your ISP: the order may not be active yet on their side.`));
  } else {
    done('services', 'ok', trText('linkcheck.gemPort')`${f.gem} GEM port${ending(f.gem === 1 ? '' : 's')}`);
  }

  /* The line works: only then is the light worth a word of its own. Without
     the state of omcid or the GEM ports it is known to be registered, no more. */
  const up = joined([(at('services').status === 'ok' || (f.traffic && f.way === 'both') ? trText('linkcheck.theLineIsUp')`The line is up` : trText('linkcheck.connectedToYourProvider')`Connected to your provider`),
    (f.trial === 'watching' || f.trial === 'storing' ? trText('linkcheck.withTheNewLogin')` with the new login` : '')]);
  const works = (what) => (off ? verdict('light', 'warn', trText('linkcheck.butTheLightIs')`${up}, but the light is ${strength}`, trText('linkcheck.theLightOnTheFibreisso')`The light on the fibre is ${strength}, so the line may drop out or lose frames. ${range}`, lightTodo) : verdict(at('traffic').status === 'wait' ? 'traffic' : null, 'good', up, what));
  const idle = (tail, ...more) => (off ? works('') : verdict('traffic', 'good', joined([up, tail]), ...more));

  /* 5. Traffic. */
  const t = f.traffic;
  if (t === undefined) {
    done('traffic', 'unknown', trText('linkcheck.notMeasuredHere')`not measured here`);
    return works('');
  }
  if (!t && f.way !== 'unanswered') {
    done('traffic', 'wait', trText('flow.measuring')`measuring`);
    return works(trText('linkcheck.measuringTraffic')`Measuring traffic…`);
  }
  const d = f.dead;
  if (d && d.why === 'port') {
    const ids = (a) => (a.length ? a.map((x) => '0x' + x.toString(16).padStart(4, '0')).join(', ') : 'none');
    done('traffic', 'fail', trText('linkcheck.nothingGoesOutTheOlt')`nothing goes out; the OLT uses port ${ids(d.to)}, the stick has ${ids(d.have)}`);
    return verdict('traffic', 'bad', trText('linkcheck.butNothingCanGoOut')`${up}, but nothing can go out`, trText('linkcheck.theOltSetTheService')`The OLT set the service up on a port this stick does not have, so nothing from the router goes out.`,
      d.veip ? trText('linkcheck.theOltExpectsAVirtual')`The OLT expects a virtual port (VEIP) and it is turned off here: turn "Create a VEIP" on (Config, ONU identity, Expert settings).`
        : trText('linkcheck.askYourIspWhichOnu')`Ask your ISP which ONU model the line is set up for.`, ...(d.veip ? ['config/identity'] : []));
  }
  if (d) {
    done('traffic', 'fail', trText('linkcheck.nothingGoesOutNoGem')`nothing goes out; no GEM port for priority ${d.pri}`);
    return verdict('traffic', 'bad', trText('linkcheck.butNothingCanGoOut')`${up}, but nothing can go out`, trText('linkcheck.theStickIsSetTo')`The stick is set to tag with priority ${d.pri}, and the OLT set up nothing that carries that priority, so nothing from the router goes out.`, trText('linkcheck.setTheVlanPriorityYour')`Set the VLAN priority your ISP uses (Config, VLAN).`, 'config/vlan');
  }
  /* Said only when the router gets no answer: a table can be refused in a
     part that this line does not need, and an idle line is not a fault. */
  if (f.refused > 0 && f.way === 'unanswered') {
    done('traffic', 'fail', trText('linkcheck.vlanRulesOfTheProvider')`VLAN rules of the provider not applied`);
    return verdict('traffic', 'warn', trText('linkcheck.butYourRouterGetsAlmost')`${up}, but your router gets almost no answers`, trText('linkcheck.theStickCouldNotApply')`The stick could not apply the VLAN rules of your provider, so the frames pass unchanged.`, trText('linkcheck.ifTheInternetDoesNot')`If the internet does not work, choose the VLAN by hand (Config, VLAN). The diagnostics bundle says which rule and why, in omcid.log.`, 'config/vlan', 'system/logs');
  }
  if (f.way === 'unanswered') {
    done('traffic', 'fail', trText('linkcheck.framesGoOutOnThe')`frames go out on the fibre, next to none comes back to the router`);
    return verdict('traffic', 'warn', trText('linkcheck.butYourRouterGetsAlmost')`${up}, but your router gets almost no answers`, trText('linkcheck.yourRouterSendsButFor')`Your router sends, but for some minutes next to nothing has come back to it from the fibre.`, trText('linkcheck.ifItsInternetDoesNot')`If its internet does not work, check the VLAN setting (the stick or the router tags) against what your ISP expects.`, 'config/vlan');
  }
  const moved = (t.in || 0) + (t.out || 0);
  if (moved > 0) {
    if (f.way === 'both') {
      done('traffic', 'ok', trText('linkcheck.framesInAndOutOn')`frames in and out on the fibre port`);
      return works(trText('linkcheck.trafficPassesBothWays')`Traffic passes both ways.`);
    }
    if (f.way === 'in') {
      done('traffic', 'wait', trText('linkcheck.framesComeInFromThe')`frames come in from the fibre, none goes out`);
      return idle(...(f.held ? HELD_BACK : ROUTER_OFF));
    }
    done('traffic', 'wait', f.way === 'quiet' ? trText('linkcheck.noTrafficBothWaysLately')`no traffic both ways lately` : trText('flow.measuring')`measuring`);
    return works(f.way === 'quiet' ? trText('linkcheck.littleTrafficLatelyWhichIs')`Little traffic lately, which is normal.` : trText('linkcheck.measuringTraffic')`Measuring traffic…`);
  }
  done('traffic', 'wait', trText('linkcheck.noByteOnTheFibre')`no byte on the fibre port since the last sample`);
  /* Frames went out in the last minutes, or have not stopped for long. */
  if (f.way === 'both' || f.way === 'quiet' || (f.way !== 'in' && (f.idle || 0) < IDLE_FAIL)) return works(trText('linkcheck.noTrafficAtTheMoment')`No traffic at the moment.`);
  return idle(...(f.held ? HELD_BACK : ROUTER_OFF));
}

/*
 * The Status tab's side of it: one poll in, the facts linkCheck() needs out,
 * and the tracker for the next poll. Pure; the caller keeps T between polls.
 *   T     the last tracker, or null on the first poll
 *   p     { facts: lineFacts(), st: the /api/status answer, ports: the
 *           parsed port counters, omci: omciState() or null, gem: the GEM
 *           port count or undefined, at: Date.now() }
 * stalled: 4 polls (a minute at 15 s) not in O5, or 8 polls in O5 for the
 * OMCI and services stages; an OLT takes seconds for each, so either is far
 * past a registration still under way.
 */

/*
 * Which way frames went on the fibre port lately, from the last tracker (w,
 * null at the start), the counter differences of one sample and the time:
 *   both        an answer came in and unicast went out, each within WAY_MS
 *   unanswered  the router sends and next to nothing comes back to it
 *   in          nothing went out for WAY_MS
 *   quiet       none of these after WAY_MS: too little to judge
 *   measuring   not WAY_MS yet
 * `in` is unicast only: broadcast and multicast reach every line of a VLAN,
 * so they say nothing about an answer to this router. `late` is an answer that
 * came in some polls ago and is counted only now.
 *
 * The frames are summed over the samples of the last WAY_MS (n.win), so neither
 * one sample nor the hours before decide. n.begin is the first frame of the
 * router that got no answer: it gets WAY_MS for one. The time starts again after
 * a silence, unless what it sent before (n.asks) got no answer either: a DHCP
 * client can ask in short bursts with minutes between them. The time
 * between two samples is not silence, the computer may have slept while the
 * router went on sending.
 */
function trafficWay(w, d, now) {
  const n = { ...w, last: now };
  n.win = [...w.win.filter((s) => now - s.to < WAY_MS), { from: w.last, to: now, got: d.inUcast, sent: d.sent }];
  const sum = (k) => n.win.reduce((a, s) => a + s[k], 0);
  if (d.outAny > 0) n.out = now;
  if (d.outUcast > 0) n.outUcast = now;
  if (d.sent > 0) {
    const quiet = w.last - n.asked;
    const worked = n.sawIn && n.asked - n.in < WAY_MS;
    if (!n.asks || quiet >= ASKS_OLD_MS || (quiet >= PAUSE_MS && worked) || (quiet >= WAY_MS && n.asks < ASKS_KEPT)) {
      n.begin = now;
      n.asks = 0;
    }
    n.asked = now;
    n.asks += d.sent;
  }
  /* Unicast out in the sample before counts too: the poll can fall between a
     request and its answer. */
  if (d.inUcast > 0 && (d.outUcast > 0 || w.outUcast === w.last || d.late || sum('got') * ASK_PER_ANSWER >= sum('sent'))) {
    n.in = now; n.sawIn = true; n.asks = 0;
  }
  const oldIn = now - n.in >= WAY_MS;
  const oldOut = now - n.out >= WAY_MS;
  /* A rate, not a total: a sample can span hours, when the computer slept. */
  const sends = now - n.begin >= WAY_MS
    && sum('sent') * WAY_MS >= SENT_MIN * Math.max(WAY_MS, now - n.win[0].from);
  /* By the last frame sent, not by the time: a silence soon after an answer
     can be a router that restarts. */
  if (n.asked - n.in >= WAY_MS && sends) n.warned = now;
  /* Kept for WAY_MS more, over the silence between two bursts, until an answer comes. */
  const warned = oldIn && n.warned !== null && now - n.warned < WAY_MS && n.warned > n.in;
  n.way = warned ? 'unanswered'
    : oldOut ? 'in'
    : oldIn ? 'quiet'
    : n.sawIn && n.outUcast !== null && now - n.outUcast < WAY_MS ? 'both'
    : now - n.start >= WAY_MS ? 'quiet' : 'measuring';
  return n;
}

/*
 * Unicast frames of the fibre that left the host port, from the totals: what
 * left it less what the CPU port took in, as the stick answers only on the host
 * side. On almost all working lines seen it is what the fibre port took in, to
 * about a frame in a thousand; one line delivered a quarter less.
 * w is the last result: `top` the highest difference so far, which only a new
 * frame of the fibre exceeds; it comes down when the last polls (`diffs`) are
 * all below it, as after frames lost on a host link that was down. got is -1 when a counter started over; null
 * without the ports.
 */
function delivered(w, ports) {
  const read = (port) => {
    const v = ports[port] && ports[port][port === HOST_PORT ? 'ifOutUcastPkts' : 'ifInUcastPkts'];
    return /^\d+$/.test(String(v ?? '').trim()) ? Number(v) : null;
  };
  const out = read(HOST_PORT);
  const own = read(CPU_PORT);
  if (out === null || own === null) return null;
  const now = out - own;
  if (!w) return { out, own, diffs: [now], top: now, got: 0 };
  if (out < w.out || own < w.own) return { out, own, diffs: [now], top: now, got: -1 };
  const diffs = [...w.diffs, now].slice(-DIFF_POLLS);
  return { out, own, diffs, top: Math.min(Math.max(w.top, now), Math.max(...diffs) + SKEW), got: Math.max(0, now - w.top) };
}

/*
 * Whether the router side sends broadcasts and the stick lets nothing out on
 * the fibre: no byte out for WAY_MS or more, and SENT_MIN broadcasts in the
 * last WAY_MS (a rate, as a sample can span hours). It does not say why (no
 * rule for the VLAN, or a device that is not the router). w is the last
 * result, null at the start, which begins again when a byte goes out. w.win
 * has the samples of the last WAY_MS and the newest one before, so broadcasts
 * that stopped are forgotten after that time, and ones that start late are
 * not weighed against the hours before.
 */
function heldBack(w, ports, now) {
  const bytes = Number(ports[FIBRE_PORT].ifOutOctets || 0);
  const asks = Number((ports[HOST_PORT] || {}).ifInBroadcastPkts || 0);
  const win = !w || bytes !== w.bytes || asks < w.win[w.win.length - 1].asks ? [] : [...w.win];
  win.push({ at: now, asks });
  while (win.length > 1 && now - win[1].at >= WAY_MS) win.shift();
  const ms = now - win[0].at;
  return { bytes, win, held: ms >= WAY_MS && (asks - win[0].asks) * WAY_MS >= SENT_MIN * ms };
}

/*
 * How often the OLT ended an O5 lately, from the last tracker (w, null at the
 * start) and the driver totals since boot: { n, ms } counted from w.base, the
 * totals when the line was last settled (a minute in O5). A line that works
 * for days and then starts to drop is judged by the drops, not by the days.
 * At the start the base is the boot. w.polls counts the polls without a
 * settled line, from the last one at which the stick could not try (cannot).
 * Null without the totals (an older confd or driver).
 *
 * The totals do not say how the time is shared out: one long session and many
 * short ones have the average of a line that is cut after some seconds. So a
 * length is given for two drops or more, and past O5_ATONCE_MS only for drops
 * counted since the page was opened (w.first) or while all of O5 adds up to
 * less than one settled session. ms is null otherwise. kept: the O5 under way
 * has outlasted those.
 */
function o5Drops(w, st, o5, cannot) {
  if (!/^\s*\d+\s*$/.test(String(st.o5_ms ?? ''))) return null;
  const inState = Number(st.in_state_s);
  /* An O5 of unknown length is taken as a settled one. */
  const now = o5 ? (Number.isFinite(inState) && String(st.in_state_s ?? '').trim() !== '' ? inState * 1000 : SETTLED_MS) : 0;
  const n = Number(st.o5_o2 || 0);
  /* Without the O5 under way: its length is not known yet. */
  const ms = Math.max(0, Number(st.o5_ms) - now);
  if (now >= SETTLED_MS) return { base: null, first: null, polls: 0, n: 0, ms: null, settled: true };
  let base = w ? w.base : { n: 0, ms: 0 };
  let first = w ? w.first : { n, ms };
  let settled = !!(w && w.settled);
  /* Just left the settled state, or the totals started over with a reboot. */
  if (!base || n < base.n || ms < base.ms) { base = { n, ms }; first = base; }
  const mean = (b) => (n - b.n ? (ms - b.ms) / (n - b.n) : 0);
  let k = n - base.n;
  /* A page opened after a long session was cut has that one in its average. */
  if (k && mean(base) >= SETTLED_MS) { base = { n, ms }; first = base; k = 0; settled = true; }
  const from = n - first.n >= 2 ? first : base;
  const avg = mean(from);
  const known = n - from.n >= 2 && (from === first || avg < O5_ATONCE_MS || ms - base.ms < SETTLED_MS);
  const kept = now >= Math.max(KEPT_MS, known ? 2 * avg : 0);
  return { base, first, polls: cannot ? 0 : (w ? w.polls : 0) + 1, n: k, ms: known ? avg : null, settled, kept };
}

/* Whether the last poll saw a router that gets no answer: only then is there
   something for the refused rules to explain. */
function unanswered(T) {
  return !!(T && T.way && T.way.way === 'unanswered');
}

/* Whether it saw a router that sends while nothing goes out: only then is
   there something for deadEnd() to explain. */
function heldNow(T) {
  return !!(T && T.held && T.held.held);
}

function trackLink(T, p) {
  const prev = T || { inO5: 0, notO5: 0, ports: null, idle: 0, ranged: false, o3o4: null, way: null, host: null, held: null, drops: null, cuts: null, still: 0, grants: null, noGrants: 0, granted: 0, rooms: [], thrown: 0 };
  const o5 = p.facts && p.facts.state === 'O5';
  const st0 = p.st || {};
  /* The driver counts every O3 to O4 (onu_transitions): a count that moved
     since the last poll is a ranging attempt the poll did not see. */
  /* The odi-oss driver prints only the transitions that happened: no line
     is a count of 0 there. The stock image reports none of this. */
  const odi = st0.onu_id !== undefined;
  const o3o4 = /^\s*\d+\s*$/.test(String(st0.o3_o4 ?? '')) ? Number(st0.o3_o4) : (odi ? 0 : null);
  const got = typeof onuIdOf(st0.onu_id) === 'number'
    || ['O4', 'O5', 'O6'].includes(p.facts && p.facts.state)
    || (o3o4 !== null && prev.o3o4 !== null && o3o4 > prev.o3o4);
  const now = p.ports && p.ports[FIBRE_PORT] ? p.ports[FIBRE_PORT] : null;
  const at = p.at === undefined ? Date.now() : p.at;
  const cuts = Number(st0.o5_o2 || 0);
  const grants = /^\s*\d+\s*$/.test(String(st0.ds_grants ?? '')) ? Number(st0.ds_grants) : null;
  /* Without light, or stopped by the OLT (O7), the stick cannot try: those
     polls count neither as a stall nor as time without a try. */
  const cannot = !!(p.facts && (p.facts.los || p.facts.state === 'O7'));
  const still = o5 || got || cuts !== prev.cuts ? 0 : prev.still + (cannot ? 0 : 1);
  const old = still >= TRIES_OLD;
  const lasted = /^\s*\d+\s*$/.test(String(st0.in_state_s ?? '')) ? Number(st0.in_state_s) : null;
  const n = {
    /* Not more than this O5 has lasted: failed polls can hide a restart. */
    inO5: o5 ? Math.min(prev.inO5 + 1, lasted === null ? Infinity : Math.floor(lasted / POLL_S) + 1) : 0,
    notO5: o5 || cannot ? 0 : prev.notO5 + 1,
    /* A poll without the counters is skipped: the next one covers its time. */
    ports: now || prev.ports,
    host: now ? delivered(prev.host, p.ports) : prev.host,
    held: !o5 ? null : now ? heldBack(prev.held, p.ports, at) : prev.held,
    cuts,
    still,
    at,
    grants,
    noGrants: old || prev.granted >= NO_GRANTS_KEPT ? 0 : prev.noGrants,
    granted: prev.granted + 1,
    idle: prev.idle,
    /* From the last O5 on: a drop out of O5 counts as having got further. */
    ranged: got || (!o5 && !old && prev.ranged),
    o3o4,
    way: o5 && !now ? prev.way : null,
    drops: o5Drops(prev.drops, st0, o5, cannot),
    rooms: o5 ? prev.rooms : [],
    thrown: prev.thrown,
  };
  /* Judged between two polls of one O5 only, and kept outside it: the drop
     that follows comes from it. The driver can leave O5 and be back between
     two polls. */
  const same = o5 && prev.inO5 && cuts === prev.cuts && (lasted === null || (lasted + 1) * 1000 >= at - prev.at);
  if (same && grants !== null && prev.grants !== null) {
    const more = grants - prev.grants;
    if (more < 0 || more * 1000 >= GRANTS_MIN * Math.max(1000, at - prev.at)) n.noGrants = 0;
    else if (at - prev.at >= GRANTS_APART_MS) { n.noGrants++; n.granted = 0; }
  }
  /* Drops since boot or since the line was settled: it did get that far,
     also when they came before the page was opened. */
  const again = !!n.drops && n.drops.n >= 2 && !n.drops.kept;
  const dr = n.drops && n.drops.n && !old
    ? { n: n.drops.n, ms: n.drops.ms, loop: again && n.drops.polls >= STALL_IN_O5, trying: again && o5 } : null;
  let traffic = null;
  if (now && prev.ports) {
    const d = (k) => Number(n.ports[k] || 0) - Number(prev.ports[k] || 0);
    const din = d('ifInOctets');
    const dout = d('ifOutOctets');
    /* A negative delta is a counter reset between polls: no sample. */
    if (din >= 0 && dout >= 0) traffic = { in: din, out: dout };
    if (traffic && o5) {
      /* A unicast frame the switch throws away at the fibre port, for a VLAN it
         does not pass for example, is counted as received too and did not reach
         the router. What did reach it is what left the host port and did not
         come from the stick itself (delivered()). The discards bound it: they
         are one count for all kinds, so what exceeds all of them did reach the
         router (but for some frames between the reads of the two, on a line
         that has discards), and what they exceed all multicast and broadcast
         by did not (room). An answer that the host port count hides in one
         poll shows in a later one, so the room of the last polls in which the
         router sent unicast counts until it is used. */
      const discards = d('dot1dTpPortInDiscards');
      const lost = discards - d('ifInMulticastPkts') - d('ifInBroadcastPkts');
      const got = n.host && prev.host ? Math.max(0, n.host.got) : Infinity;
      const ucast = d('ifInUcastPkts');
      const out = [d('ifOutUcastPkts'), d('ifOutBroadcastPkts'), d('ifOutMulticastPkts')];
      if (ucast < 0 || out.some((x) => x < 0)) {
        /* The frame counts have 32 bits, the bytes 64: one that wrapped is
           a sample less, not a restart. */
        n.way = prev.way;
      } else {
        const room = Math.max(0, ucast - Math.max(0, lost));
        const rooms = [...prev.rooms, room];
        n.thrown = discards > 0 ? DIFF_POLLS + 1 : Math.max(0, prev.thrown - 1);
        const inUcast = Math.max(0, ucast - Math.max(0, discards) - (n.thrown ? SKEW : 0), Math.min(got, rooms.reduce((a, x) => a + x, 0)));
        let used = inUcast;
        const asked = out[0] > 0 || (prev.way && prev.way.outUcast === prev.way.last);
        n.rooms = [...prev.rooms, asked ? room : 0].map((x) => { const take = Math.min(x, used); used -= take; return x - take; }).slice(-DIFF_POLLS);
        n.way = trafficWay(prev.way || { start: at, last: at, in: at, out: at, asked: at, begin: at, asks: 0, outUcast: null, sawIn: false, warned: null, win: [] },
          { inUcast, late: inUcast > room, outUcast: out[0], sent: out[0] + out[1], outAny: out[0] + out[1] + out[2] }, at);
      }
    }
  }
  if (traffic) n.idle = traffic.in + traffic.out > 0 ? 0 : prev.idle + 1;
  if (!o5) n.idle = 0;
  if (!p.facts) return { T: n, f: null };
  const st = p.st || {};
  return {
    T: n,
    f: {
      ...p.facts,
      onuId: onuIdOf(st.onu_id),
      alloc: allocCount(st.alloc_ids),
      o7Held: o7Held(st.o7_hold),
      stalled: o5 ? n.inO5 >= STALL_IN_O5 : n.notO5 >= STALL_NOT_O5,
      ranged: odi ? n.ranged || !!dr : undefined,
      drops: dr,
      noGrants: n.noGrants >= NO_GRANTS,
      settled: !!(n.drops && n.drops.settled),
      omci: p.omci || null,
      gem: p.gem,
      traffic,
      idle: n.idle,
      identity: p.identity,
      safe: p.safe,
      trial: p.trial,
      refused: p.refused || 0,
      dead: heldNow(n) && p.dead ? p.dead : null,
      way: n.way ? n.way.way : 'measuring',
      held: heldNow(n),
    },
  };
}

export { linkCheck, trackLink, unanswered, heldNow, deadEnd, omciState, onuIdOf, allocCount, o7Held, STAGES, IDLE_FAIL, LOOP_RESETS };
