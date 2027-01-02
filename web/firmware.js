/*
 * The Firmware tab: which partition is which, and the one-shot trial boot.
 *
 * sw_tryactive boots a partition ONCE with the watchdog armed, so an image that
 * does not come up reverts itself. Committing it is a separate, deliberate act.
 */

import { $, el, fail, clearFail, get, bytes, ask, send } from './dom.js';
import { S, CLASS_LABEL, CLASS_RANK, costBadge } from './state.js';
import { uploadSizeProblem, tarProblem } from './validate.js';
import { probeAddr } from './netaddr.js';
import { sha256 } from './crypto.js';
import { flashSizeProblem, readFlashFile, buildTar } from './slotfile.js';
import { publishedFile } from './updates.js';

/* How often the page asks how a background write is going. */
const WRITE_POLL_MS = 3000;

/*
 * An image sitting in /tmp, if one has been uploaded this session. The device
 * is not asked -- a stale /tmp/img.tar from some previous attempt is exactly
 * what should NOT quietly become writable with one click.
 */
let UPLOADED = null;
let COMMIT_WHY = null;

/*
 * Upload. XHR rather than fetch, for the one thing fetch cannot do: report
 * progress while the body is going out. Three megabytes over a link this
 * device drives at its own pace is long enough that a button which simply
 * greys out looks broken.
 */
function uploadImage(ui = {}) {
  const out = ui.out || $('#fw-upload-out');
  const input = ui.file || $('#fw-file');
  const f = input.files && input.files[0];

  out.textContent = '';
  if (!f) { out.append(el('div', 'bad', 'Pick the tarball first.')); return; }
  const refuse = (text) => { out.append(el('div', 'bad', text)); if (ui.failed) ui.failed(); };

  /* The daemon refuses the same two things, but only after the bytes have
     travelled: an oversize file would be sent in full to be told so, and a
     file that is not a tar would sit in /tmp until Write failed a click later. */
  const big = uploadSizeProblem(f.size);
  if (big) { refuse(big); return; }
  f.slice(0, 512).arrayBuffer().then((head) => {
    const bad = tarProblem(head);
    if (bad) refuse(bad);
    else sendImage(f, out, ui);
  }, () => refuse('That file could not be read.'));
}

function sendImage(f, out, ui = {}) {
  const btn = ui.btn || $('#fw-upload');
  const bar = el('div', 'progress');
  const fill = el('div', 'fill');

  bar.append(fill);
  out.append(el('div', null, `Uploading ${f.name} (${bytes(f.size)})…`));
  out.append(bar);
  btn.disabled = true;

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  /* The whole upload, so it is far above what a slow link needs. */
  xhr.timeout = 600000;
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) fill.style.width = Math.round((e.loaded / e.total) * 100) + '%';
  };
  xhr.onload = () => {
    btn.disabled = false;
    let j = {};
    try { j = JSON.parse(xhr.responseText); } catch (e) { /* reported below */ }
    if (!j.ok) {
      out.append(el('div', 'bad', j.error || `upload failed: HTTP ${xhr.status}`));
      if (ui.failed) ui.failed();
      return;
    }
    UPLOADED = { name: f.name, bytes: j.bytes, sha256: j.sha256 };
    out.append(el('div', 'good', `${bytes(j.bytes)} received.`));
    /* What the stick received, to compare with the SHA-256 the release page
       and SHA256SUMS give for the file. The updater checks the kernel and
       rootfs md5s from inside the tar before it erases anything, so this is
       about the transfer. */
    if (j.sha256) {
      out.append(el('div', 'mono', 'sha256 ' + j.sha256));
      sayPublished(j.sha256, out);
    }
    if (ui.done) ui.done(j, f.name);
    else renderFirmware();
  };
  xhr.onerror = xhr.ontimeout = () => {
    btn.disabled = false;
    out.append(el('div', 'bad', 'The upload did not complete.'));
    if (ui.failed) ui.failed();
  };
  xhr.send(f);
}

/* Whether the file just uploaded is a published one (updates.js). A note:
   nothing on the page waits for it or changes with it. */
async function sayPublished(sha, out) {
  const line = el('div');
  out.append(line);
  const said = await publishedFile(S.FW, sha, Date.now());
  if (!said) return;
  line.className = said.cls;
  line.textContent = said.text;
}

/*
 * What a slot holds, judged by the kernel header the flash wrote into it
 * (/api/firmware `slots`), never by U-Boot sw_version<p>, which is only what
 * the last updater chose to record and has named an odi-oss build for a slot
 * holding the stock firmware. The stock V1.0-220923 base names its kernel
 * "Linux Kernel Image"; odi-oss adds the kernel line, "... 6.18".
 */
const odiKernel = (name) => /\b([6-9]|\d{2})\.\d+\b/.test(name);
function slotKind(fw, p) {
  const k = ((fw.slots || {})[p] || {}).kernel;
  if (!k) return { kind: 'unknown' };
  const built = ((fw.slots || {})[p] || {}).built;
  const when = built ? new Date(built * 1000).toISOString().slice(0, 10) : '';
  if (odiKernel(k)) return { kind: 'odi', kernel: k, when };
  return { kind: k.trim() === 'Linux Kernel Image' ? 'stock' : 'other', kernel: k, when };
}

function describeSlot(fw, p) {
  const k = slotKind(fw, p);
  const rec = (fw.env || {})['sw_version' + p];
  const bits = [];
  if (k.kernel) bits.push(`kernel \u201c${k.kernel}\u201d${k.when ? ', built ' + k.when : ''}`);
  if (rec) bits.push('U-Boot records ' + rec);
  return bits.join('; ');
}

/* What Try asks: which image would boot, and that an upload alone is not it. */
function tryQuestion(fw, p, committed) {
  const kind = { odi: 'odi-oss', stock: 'the stock firmware', other: 'an image that is not odi-oss' }[slotKind(fw, p).kind];
  return `Try partition ${p}? It holds ${kind || 'an image this page cannot identify'} (${describeSlot(fw, p) || 'no details'}).\n\n`
    + (UPLOADED && !UPLOADED.sent ? 'The file you uploaded has not been written to a partition yet, so this does not '
      + 'boot it: write it first.\n\n' : '')
    + `The partition boots once, at the next reboot. If it fails, the stick returns to partition ${committed}, `
    + 'the committed one, on its own.'
    + (slotKind(fw, p).kind === 'stock' ? '\n\n' + STOCK_STAYS : '');
}

/* A trial of the stock firmware is not undone by a reboot: after a good boot
   it writes sw_commit for its own partition (seen on a stick). */
const STOCK_STAYS = 'Trying the stock firmware is not undone by a reboot: once it has started well it makes '
  + 'its own partition the committed one, so later reboots stay on the stock firmware, and this page is '
  + 'gone until odi-oss is started again from the stock firmware.';

/* What a write of partition p would replace, to see after the question that it
   is still what the question named: another tab can have written there. */
const slotHolds = (fw, p) => JSON.stringify([(fw.env || {}).sw_active, (fw.slots || {})[p] || {}, writeRefusal(fw, p)]);

async function writeImage(part, fw) {
  const out = $('#fwout');

  if (!(await askInstall(fw || {}, part, {
    keep: 'Commit to this image',
    after: 'Writing takes about eighty seconds and the stick must not lose power meanwhile. Nothing starts the '
      + 'new version until you try it. The original firmware is the exception to going back: once it has '
      + 'started well, it keeps itself.',
  }))) return;

  out.textContent = '';
  let now;
  try { now = await get('/api/firmware'); } catch (e) {
    out.append(el('div', 'bad', 'The stick did not answer, so nothing was written.'));
    return;
  }
  if (slotHolds(now, part) !== slotHolds(fw || {}, part)) {
    out.append(el('div', 'bad', `Partition ${part} changed since you were asked, so nothing was written. Ask for the write again.`));
    await renderFirmware();
    return;
  }
  /* The hash the upload answered names the image this page showed:
     the daemon refuses the write if the file has changed since. */
  await startWrite(part, { sha256: (UPLOADED && UPLOADED.sha256) || '' });
}

/* What the partition an install replaces holds. The stick reads the kernel
   name and date of it, not the odi-oss version. */
function otherHolds(fw, p) {
  const k = slotKind(fw, p);
  if (k.kind === 'stock') return 'the original firmware (OEM)';
  if (k.kind !== 'odi') return 'unknown';
  return `odi-oss (kernel ${/\d+\.\d+(\.\d+)?/.exec(k.kernel)[0]}${k.when ? ', built ' + k.when : ''})`;
}

/* The download of the whole flash, put here by restore.js: it imports this
   file by way of save.js, and the build takes no import cycle. */
const copyDeps = { saveFlash: null };

/* A copy of what is about to be replaced: the download of the whole flash,
   which holds it. The install button waits for it. */
function copyFirst(fw) {
  const box = el('div', 'copy-first');
  const btn = el('button', null, 'Download a copy first');
  const said = el('div');
  btn.type = 'button';
  btn.onclick = async () => {
    const mb = (n) => (n / 1048576).toFixed(1);
    btn.disabled = $('#ask-ok').disabled = true;
    said.className = '';
    said.textContent = 'Reading the flash…';
    try {
      await copyDeps.saveFlash((got, want) => { said.textContent = `Reading the flash… ${mb(got)} of ${mb(want)} MB`; });
      said.className = 'good';
      said.textContent = 'Saved. Keep the file private.';
    } catch (e) {
      said.className = 'bad';
      said.textContent = String(e.message || e);
    }
    btn.disabled = $('#ask-ok').disabled = false;
  };
  box.append(btn, said, el('p', 'help', 'The copy is the whole flash, 8 MB, which holds that partition. It also holds '
    + 'your line identity.' + (fw.slot_restore ? ' The Firmware page of Advanced can write the partition back from it.' : '')));
  return box;
}

/* The one question of an install, for both pages, before the stick is sent or
   writes anything. `p` is the partition that gets replaced, `keep` the name of
   the button that keeps the new version, `after` what happens on this page. */
function askInstall(fw, p, { keep, after }) {
  const kind = slotKind(fw, p).kind;
  const lost = {
    stock: 'Without a copy of it, you will not be able to go back to the original firmware from here.',
    odi: null,
  };
  const warn = kind in lost ? lost[kind]
    : 'It may be the original firmware. Without a copy, what it holds now cannot be brought back from here.';
  const paras = [
    'The stick has two partitions. An update is always written to the one that is not running, so the version you '
      + 'use now is not touched.',
    `The other partition now holds: ${otherHolds(fw, p)}. It will be replaced.`,
    warn,
    'Your settings are not touched: they are stored apart from both partitions, including the ones you made in the '
      + 'original firmware.',
    `If the new version does not start, the stick goes back to this one by itself. If it starts but you do not press ${keep}, `
      + 'the next restart goes back.',
    after,
    'Are you sure you want to proceed?',
  ];
  const nodes = [];
  for (const text of paras) {
    if (!text) continue;
    nodes.push(el('p', text === warn ? 'callout warn' : null, text));
    if (text === warn) nodes.push(copyFirst(fw));
  }
  return ask(['Install this firmware?', ...paras.filter(Boolean)].join('\n\n'), {
    action: kind === 'stock' ? 'Replace the original firmware' : 'Install',
    danger: kind !== 'odi', backFocus: true, nodes,
  });
}

/* Ask for the write of what is uploaded, and follow it. */
async function startWrite(part, fields, view = {}) {
  const out = view.out || $('#fwout');
  out.append(el('div', 'warn', (view.words || {}).starting || `Writing partition ${part}.`));
  /* Held before the request: with a starter that blocks, or a slow answer,
     the button would be on for the whole of it. */
  if (RB) holdReboot(RB, part);
  /* And the commands under the upload, as a render during the write would
     give them, until the answer: the page was rendered before the write and
     would offer the copy and the write meanwhile. A refusal puts them back;
     a write that starts is followed, and the render after it redraws them. */
  const up = $('#upload');
  const upBefore = up ? up.textContent : '';
  if (up) up.textContent = uploadCommands(location.hostname, part, `Partition ${part} is being written. Wait for that write to end.`, true);
  const giveBack = () => { if (up) up.textContent = upBefore; releaseReboot(); };
  try {
    const r = await send('/api/firmware', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'write', partition: part, ...fields }).toString(),
    });
    const j = await r.json();
    if (j.output && view.log !== false) out.append(el('pre', null, String(j.output).trim()));
    if (!j.ok) {
      out.append(el('div', 'bad', j.error || 'the updater refused'));
      giveBack();
      return;
    }
    /* An image whose starter writes in the background leaves a state in
       /api/firmware to follow; one whose starter blocks has already
       finished, and its answer above is the whole story. */
    return await followWrite(part, view);
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
    giveBack();
  }
}

/* The ssh commands under the upload. The copy is compared by md5, as the
   busybox of the stock-based image has md5sum and no sha256sum. `other` is the
   partition this stick is not running, `noWrite` why no write command is given
   now (or null), and `writing` leaves the copy out: it could overwrite the
   archive a running write reads. `stock` is a stick running a stock-based
   image: its starter waits anyway and refuses a third argument. Pure. */
function uploadCommands(host, other, noWrite, writing, stock) {
  return [
    '# on your machine, in the odi-oss checkout',
    'make image                     # -> out/image/<version>.tar',
    '',
    ...(writing ? [] : [
      'IMG=out/image/<version>.tar',
      `cat "$IMG" | ssh root@${host} 'cat > /tmp/img.tar'`,
      `md5 -q "$IMG"; ssh root@${host} 'md5sum /tmp/img.tar'`,
      '',
    ]),
    ...(noWrite
      ? [`# no write command now${other === undefined ? '' : ` for partition ${other}`}:`, `# ${noWrite}`]
      : [`# writes partition ${other}, the one this stick is not running, and waits`,
        `ssh root@${host} '/etc/scripts/fwu_starter.sh ${stock ? '' : '--foreground '}${other} /tmp/img.tar'`]),
  ].join('\n');
}

/* The whole-flash file chosen, and what its two partitions hold. */
let FLASH_FILE = null;

async function chooseFlashFile() {
  const f = $('#fr-file').files && $('#fr-file').files[0];
  FLASH_FILE = null;
  const out = $('#fr-out');
  out.textContent = '';
  if (!f) return;
  const bad = flashSizeProblem(f.size);
  if (bad) { out.append(el('div', 'bad', bad)); return; }
  out.append(el('p', 'hint', 'Reading the file\u2026'));
  let slots;
  try { slots = await readFlashFile(f); } catch (e) {
    out.textContent = '';
    out.append(el('div', 'bad', 'That file could not be read.'));
    return;
  }
  /* Another file was chosen while this one was read. */
  if ($('#fr-file').files[0] !== f) return;
  FLASH_FILE = { name: f.name, slots };
  renderSlotRestore(S.FW || {});
}

const KIND_TEXT = { odi: 'odi-oss', stock: 'the stock firmware', other: 'an image that is not odi-oss',
                    unknown: 'an image this page cannot identify' };

/* slotKind for a partition of the file, which has the same kernel header. */
const fileKind = (s) => slotKind({ slots: { f: { kernel: s.kernel, built: s.built } } }, 'f');

/* What a partition of the file holds, in one line. */
function fileSlotText(s) {
  if (s.state === 'empty') return 'Empty (erased).';
  if (s.state !== 'ok') return `Damaged: ${s.why}.`;
  const k = fileKind(s);
  return `Holds ${KIND_TEXT[k.kind]}: kernel \u201c${s.kernel}\u201d${k.when ? ', built ' + k.when : ''}, `
    + `${bytes(s.uImage.length)}; root filesystem ${bytes(s.rootfs.length)}.`;
}

/* What the partition about to be replaced holds now. */
function targetText(fw, p) {
  return `Partition ${p} holds ${KIND_TEXT[slotKind(fw, p).kind]}`
    + ` (${describeSlot(fw, p) || 'no details'}) now, and it will be lost.`;
}

/* The section is offered only on an image that has the flasher, and writes only
   the partition this stick is not running, under the rule of any write. */
function renderSlotRestore(fw) {
  const box = $('#slot-restore');
  box.hidden = !fw.slot_restore;
  const out = $('#fr-out');
  out.textContent = '';
  if (!fw.slot_restore || !FLASH_FILE) return;
  const run = (fw.env || {}).sw_active;
  const target = run === '0' ? '1' : run === '1' ? '0' : undefined;
  const writing = fw.write && fw.write.state === 'running';
  const why = writing ? `Partition ${fw.write.slot} is being written. Wait for that write to end.`
    : writeRefusal(fw, target === undefined ? '0' : target);
  if (why) out.append(el('p', 'callout warn', (target === undefined ? '' : `Nothing can be written to partition ${target}. `) + why));
  else {
    out.append(el('p', 'callout warn', `It goes to partition ${target}, the one this stick is not running. `
      + targetText(fw, target)));
  }
  for (const p of ['0', '1']) {
    const s = FLASH_FILE.slots[p];
    const row = el('div', 'file-slot');
    row.append(el('h3', null, `Partition ${p} in the file`), el('p', null, fileSlotText(s)));
    if (s.state === 'ok' && !why) {
      const b = el('button', 'danger', `Write it to partition ${target}`);
      b.type = 'button';
      b.onclick = () => restoreSlot(p, target);
      row.append(b);
    }
    out.append(row);
  }
}

/* The file on the stick, and its answer. XHR for the progress bar, as an
   image upload. */
function putImage(tar, bar) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.timeout = 600000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) bar.style.width = Math.round((e.loaded / e.total) * 100) + '%';
    };
    xhr.onload = () => {
      let j = {};
      try { j = JSON.parse(xhr.responseText); } catch (e) { /* reported below */ }
      if (j.ok) resolve(j);
      else reject(new Error(j.error || `upload failed: HTTP ${xhr.status}`));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error('The upload did not complete. Nothing was written.'));
    xhr.send(tar);
  });
}

async function restoreSlot(source, target) {
  const s = FLASH_FILE && FLASH_FILE.slots[source];
  if (!s || s.state !== 'ok') return;
  /* Read again: the page does not refresh itself, and the question must say
     what the partition holds now. */
  let fw;
  try { fw = await get('/api/firmware'); } catch (e) {
    $('#fwout').textContent = 'The stick did not answer, so nothing was sent.';
    return;
  }
  S.FW = fw;
  if (writeRefusal(fw, target) || (fw.write && fw.write.state === 'running')) { renderSlotRestore(fw); return; }
  const stock = fileKind(s).kind === 'stock';
  const held = slotKind(fw, target).kind;
  if (!(await ask(`Write partition ${source} of the file ${FLASH_FILE.name} to partition ${target}?\n\n`
      + targetText(fw, target) + (held === 'odi' ? '' : ' You lose it as a fallback.')
      + (held === 'stock' || held === 'other' ? ' It may be the only copy of the stock firmware on this stick: '
        + 'after this write only a whole-flash file or a release tarball brings that back.' : '')
      + '\n\nUse only a file made on a stick like this one. The kernel is checked against its checksum before '
      + 'anything is erased; the files of the root filesystem have no checksum, so damage there shows only when '
      + 'the partition is tried.'
      + '\n\nThe write takes about eighty seconds and the stick must not lose power meanwhile. The partition '
      + 'you are running now is not touched, and nothing boots the new one until you try it.'
      + (stock ? '\n\n' + STOCK_STAYS : ''), { action: `Overwrite partition ${target}`, danger: true }))) return;

  /* Below the section, where the log of the write follows. */
  const out = $('#fwout');
  const bar = el('div', 'progress');
  const fill = el('div', 'fill');
  bar.append(fill);
  const tar = buildTar([{ name: 'uImage', data: s.uImage }, { name: 'rootfs', data: s.rootfs }]);
  /* This replaces the file an earlier upload left on the stick. */
  UPLOADED = null;
  $('#fw-upload-out').textContent = '';
  out.textContent = '';
  /* One upload at a time: a second would replace the file of the first. The
     render after the write, or a failure, gives the buttons back. */
  slotButtons(true);
  out.append(el('div', null, `Uploading partition ${source} of the file (${bytes(tar.length)})\u2026`), bar);
  try {
    const j = await putImage(tar, fill);
    const mine = [...sha256(tar)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (j.sha256 !== mine) throw new Error('What the stick received is not what this page sent. Nothing was written.');
    out.append(el('div', 'good', `${bytes(j.bytes)} received, unchanged.`));
    await startWrite(target, { sha256: j.sha256, image: 'slot' });
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
  slotButtons(false);
}

function slotButtons(off) {
  const visit = (n) => {
    if ((n.tagName || '').toLowerCase() === 'button') n.disabled = off;
    for (const c of n.children || []) visit(c);
  };
  visit($('#fr-out'));
}

/* The Reboot button of the current render, for followWrite to hold. */
let RB = null;

function holdReboot(btn, slot) {
  btn.disabled = true;
  btn.title = `Partition ${slot} is being written; reboot when it finishes.`;
}

function releaseReboot() {
  if (!RB || followDeps.busy) return;
  RB.disabled = false;
  RB.title = '';
}

/* What the page says of a write whose writer is gone without a recorded result. */
function writeUnknownText(slot) {
  return `The writer of partition ${slot} has ended without recording a result, so whether `
    + 'it finished is unknown (a killed writer cannot record one). Check the state of the '
    + 'partition, in the log above and on the cards, before trying it or rebooting.';
}

/* Poll a background write until it says ok or failed. One poll at a time:
   a re-render while writing would otherwise start another. */
/* Nothing while one follows already. */
function followWrite(part, view) {
  if (followDeps.busy) return Promise.resolve();
  followDeps.busy = true;
  followDeps.current = follow(part, view);
  return followDeps.current;
}

/* The end of the write for a view that draws only itself: the follow that
   runs, or one of its own. */
const whenFollowed = (part, view) => (followDeps.busy ? followDeps.current : followWrite(part, view));

async function follow(part, view) {
  /* A write started from this page: the Reboot button was rendered before
     it and would stay on until the render that follows the end. */
  if (RB) holdReboot(RB, part);
  let end;
  try { end = await followLoop(part, followDeps, view); } finally { followDeps.busy = false; }
  renderFirmware();
  return end;
}

/* The write log as a terminal would show it. flash_eraseall redraws its
   progress with a carriage return before each update, thousands of them per
   partition. No browser treats a lone \r in a <pre> as a line break, so they
   all run into one line wider than the box. Of each line keep only what was
   drawn last. Pure. */
function writeLogText(log) {
  return String(log || '').split('\n')
    .map((line) => line.split('\r').filter((seg) => seg !== '').pop() || '')
    .join('\n').trim();
}

/* Consecutive failed polls before the page stops asking: two minutes when
   they are refused at once, under nine when each runs into its 10 s limit.
   The stick is busy erasing flash, so a poll can fail for a while. */
const WRITE_LOST_POLLS = 40;

const followDeps = {
  /* Set while a write is being followed, so a re-render does not start a
     second poll loop. */
  busy: false,
  get: (path) => get(path, { timeout: 10000 }),
  sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
};

/* What is said at each end, on the Firmware subtab. */
const WRITE_WORDS = {
  written: (p) => `Partition ${p} written and read back. Press Try on it — a trial boots once, and reverts by `
    + 'itself if the image does not come up.',
  failed: (w) => `The write of partition ${w.slot} failed` + (w.rc ? ` (exit ${w.rc})` : '')
    + '. The log above says whether it got as far as erasing; the running partition was not touched.',
  unknown: (w) => writeUnknownText(w.slot),
  lost: (p) => `Lost contact with the stick, so the write of partition ${p} is unknown. Reload the page once `
    + 'it answers, and read the status before trying or rebooting.',
};

/* `view` can give its own place and words, and leave the log out. Returns how
   the write ended: 'ok', 'failed', 'unknown' or 'lost'. */
async function followLoop(part, deps = followDeps, view = {}) {
  const out = view.out || $('#fwout');
  const words = view.words || WRITE_WORDS;
  const text = (x, arg) => (typeof x === 'function' ? x(arg) : x);
  const log = el('pre', null, '');
  let lost = 0;
  if (view.log !== false) out.append(log);
  for (;;) {
    let fw;
    /* A poll that fails says nothing about the write: it is unknown, never
       "written". Keep asking, up to a bound. */
    try { fw = await deps.get('/api/firmware'); } catch (e) { fw = null; }
    if (!fw || typeof fw !== 'object') {
      if (++lost >= WRITE_LOST_POLLS) {
        out.append(el('div', 'bad', text(words.lost, part)));
        return 'lost';
      }
      await deps.sleep(WRITE_POLL_MS);
      continue;
    }
    lost = 0;
    const w = fw.write;
    /* No write state on a poll that was answered: the starter blocked and
       had finished when the write request returned ok. */
    if (!w || w.state === 'ok') {
      if (w) log.textContent = writeLogText(w.log);
      if (UPLOADED) UPLOADED.sent = true;
      out.append(el('div', 'good', text(words.written, w ? w.slot : part)));
      return 'ok';
    }
    log.textContent = writeLogText(w.log);
    if (w.state === 'failed' || w.state === 'unknown') {
      out.append(el('div', 'bad', text(words[w.state], w)));
      return w.state;
    }
    await deps.sleep(WRITE_POLL_MS);
  }
}

/*
 * Why partition p is not to be written now, or null when it may be. One rule
 * for the button on its card and the command under the upload: not the
 * running partition, not one with a trial pending, and not the committed one
 * in either environment copy, which is the image a failed trial goes back to.
 * Unknown is not "the other one": a trial state other than 0, 1 or 2, or a
 * fallback copy nv could not read, refuses as well. confd checks the same
 * before a write from the button. The command goes past confd to
 * fwu_starter.sh, and neither it nor the fwu.sh of the upload looks at
 * sw_tryactive: for the command, that check is this page alone.
 */
function writeRefusal(fw, p) {
  const env = fw.env || {};
  const fb = (fw.fallback || {}).sw_commit;
  const slot = (v) => v === '0' || v === '1';
  if (!slot(env.sw_active)) return 'The stick cannot tell which partition it is running, so neither is offered for writing.';
  if (p === env.sw_active) return 'This is the partition the stick is running.';
  if (p === env.sw_tryactive) return 'A trial of this partition is pending. Cancel it to write here.';
  if (!slot(env.sw_tryactive) && env.sw_tryactive !== '2') {
    return 'The stick cannot tell whether a trial is pending, so writing is refused.';
  }
  if (!slot(env.sw_commit)) return 'The stick cannot tell which partition is committed, so writing is refused.';
  if (p === env.sw_commit) {
    return 'This is the committed partition, the one a failed trial goes back to. '
      + 'Commit the running image before writing here.';
  }
  if (fw.fallback_unsure === true) {
    return 'The fallback copy of the U-Boot environment could not be read, so writing is refused. '
      + 'Reload the page to read it again.';
  }
  if (p === fb) {
    return 'The fallback copy of the U-Boot environment still commits to this partition. '
      + 'Commit the running image before writing here.';
  }
  return null;
}

async function renderFirmware() {
  const host = $('#parts');
  let fw;
  try {
    fw = await get('/api/firmware');
  } catch (e) { fail(e, 'firmware'); return; }
  clearFail('firmware');
  S.FW = fw;
  renderTrial();
  host.textContent = '';

  const env = fw.env || {};
  const committed = env.sw_commit;
  const booted = env.sw_active;
  const pending = env.sw_tryactive;
  const writing = fw.write && fw.write.state === 'running';

  const grid = el('div', 'slots');
  for (const p of ['0', '1']) {
    const k = slotKind(fw, p);
    const card = el('section', 'slot' + (p === booted ? ' running' : ''));
    const head = el('div', 'slot-head');
    head.append(el('h2', null, 'Partition ' + p));
    const tags = el('span', 'slot-tags');
    if (p === booted) tags.append(el('span', 'tag live', 'Running'));
    if (p === committed) tags.append(el('span', 'tag', 'Committed'));
    if (p === pending && pending !== '2') tags.append(el('span', 'tag warn', 'Trial pending'));
    head.append(tags);
    card.append(head);

    /*
       The running partition shows what it runs: the image name from the build
       manifest, or /etc/version. sw_version<p> is only what the updater last
       recorded, and odi-oss fwu.sh records nothing unless asked.
    */
    const dl = el('dl', 'slot-kv');
    const kindText = { odi: 'odi-oss', stock: 'Stock firmware', other: 'Not odi-oss', unknown: 'Unknown' }[k.kind];
    if (p === booted) {
      const running = (fw.build || {}).image || fw.running || env['sw_version' + p] || 'unknown';
      dl.append(el('dt', null, 'Image'), el('dd', 'strong', running));
    } else {
      dl.append(el('dt', null, 'Holds'), el('dd', 'strong', kindText));
    }
    if (k.kernel) dl.append(el('dt', null, 'Kernel'), el('dd', null, k.kernel + (k.when ? ', built ' + k.when : '')));
    const rec = env['sw_version' + p];
    if (rec) dl.append(el('dt', null, 'U-Boot records'), el('dd', 'mono', rec));
    card.append(dl);

    const acts = el('div', 'slot-acts');
    if (p !== booted && (k.kind === 'stock' || k.kind === 'other')) {
      card.append(el('p', 'callout warn', `Partition ${p} holds `
        + (k.kind === 'stock' ? 'the stock firmware' : 'an image that is not odi-oss')
        + '. Writing replaces it, and you lose it as a fallback.'));
    }
    /* Try only the slot you are NOT running: a trial of the running one
       boots what is already up. Committing the running slot is the same act
       as the trial banner Commit to this image, and goes through the same code. */
    if (p === pending) {
      /* Armed and not yet booted: any reset runs it, a power cut or the
         watchdog included, so it can be taken back. */
      const b = el('button', null, 'Cancel the trial');
      b.type = 'button';
      b.onclick = () => fwAction('cancel', p,
        `Partition ${p} will no longer boot at the next reboot; the stick keeps booting `
        + `partition ${committed}.`);
      acts.append(b);
    } else if (p !== committed && p !== booted && k.kind === 'unknown') {
      /* No uImage magic in the kernel partition: erased, or cut short by an
         interrupted write. The bootloader would refuse it, and the daemon
         refuses to arm it, so the button would only fail. */
      acts.append(el('span', 'hint', 'Partition ' + p + ' holds no kernel the bootloader would boot. Write an image to it first.'));
    } else if (p !== committed && p !== booted) {
      const b = el('button', null, 'Try partition ' + p);
      b.type = 'button';
      b.onclick = () => fwAction('try', p, tryQuestion(fw, p, committed));
      acts.append(b);
    }
    if (p !== committed && p === booted) {
      const notes = devNotes(fw);
      if (notes.length) card.append(...notes);
      const b = el('button', 'primary', 'Commit to partition ' + p);
      b.type = 'button';
      b.onclick = () => commitRunning();
      acts.append(b);
    }
    /*
       Offered only for the partition this stick is NOT running. The daemon
       refuses the running one as well -- fwu.sh would too -- but finding that
       out after the erase has started is not where anyone should learn it.
       `booted !== undefined` matters: with sw_active unreadable this once
       offered to write BOTH partitions, including the running one. During
       a trial the other partition is the committed one, which is not
       offered either (writeRefusal).
    */
    if (booted !== undefined && p !== booted && !writing) {
      const why = writeRefusal(fw, p);
      if (why) {
        acts.append(el('span', 'hint', why));
      } else if (UPLOADED) {
        const b = el('button', 'danger', 'Write the uploaded image here');
        b.type = 'button';
        b.onclick = () => writeImage(p, fw);
        acts.append(b);
      } else {
        acts.append(el('span', 'hint', 'Upload an image below to write it here.'));
      }
    }
    if (acts.children.length) card.append(acts);
    grid.append(card);
  }
  host.append(grid);
  /* The explanation sits right under the partitions it is about. It is
     static markup in index.html, held here because the host is rebuilt on
     every render and would otherwise drop it. */
  COMMIT_WHY = COMMIT_WHY || $('#commit-why');
  if (COMMIT_WHY) host.append(COMMIT_WHY);

  /* Spell the commands out with this stick's own address and the partition it
     is not running, so they can be pasted without being adapted. The write
     goes to the starter directly, past confd, so it is given only when the
     card would offer the same partition. While a write runs there is no
     copy either: it could overwrite the archive that write reads. */
  const other = booted === '0' ? '1' : booted === '1' ? '0' : undefined;
  const noWrite = writing
    ? `Partition ${fw.write.slot} is being written. Wait for that write to end.`
    : other === undefined ? writeRefusal(fw, '0') : writeRefusal(fw, other);
  const running = slotKind(fw, booted).kind;
  $('#upload').textContent = uploadCommands(location.hostname, other, noWrite, writing,
    running === 'stock' || running === 'other');

  /* What this image was built from, and which confd is answering: a binary
     at /etc/config/confd/confd overrides the image copy and survives
     reflashing, so the two drift apart silently. */
  const bl = el('section', 'block build');
  const bh = el('div', 'block-head');
  bh.append(el('h2', null, 'This image'));
  const trial = booted !== undefined && committed !== undefined && booted !== committed;
  /* The class badge is the button: its label IS the cost. */
  const rb = el('button', 'danger cost-reboot');
  rb.type = 'button';
  rb.append(el('i', 'bars'), document.createTextNode('Reboot'));
  /* Off while a write runs: the page re-renders when it ends, which turns
     the button back on. confd refuses the reboot too. */
  RB = rb;
  if (writing) holdReboot(rb, fw.write.slot);
  rb.onclick = () => fwAction('reboot', '',
    'The stick reboots and the fibre service drops for about two minutes.'
    + (trial ? ` This is a trial of partition ${booted}: the reboot comes back on `
      + `partition ${committed}, the committed one, not on this image.` : ''));
  bh.append(rb);
  bl.append(bh);
  const b = fw.build || {};
  const kv = el('dl', 'kv');
  for (const key of ['image', 'base', 'confd', 'exporter', 'built']) {
    if (key in b) kv.append(el('dt', null, key === 'confd' ? 'Config UI' : key[0].toUpperCase() + key.slice(1)),
      el('dd', 'mono', b[key]));
  }
  kv.append(el('dt', null, 'Answering'),
    el('dd', 'mono', 'confd ' + (fw.confd || 'unknown') + (fw.exe ? ', ' + fw.exe : '')));
  bl.append(kv);
  /*
     An override is decided by WHERE the running confd came from, not by
     comparing build ids: a local build stamps the manifest `confd=local`,
     which matches no id, and the page used to call the image own /bin/confd
     an override on every such build. scripts/deploy.sh installs an override
     in /etc/config/confd/ (which is /var/config), and only an image that
     ships its own confd -- one with a manifest -- can be overridden.
  */
  const override = /^\/(etc|var)\/config\//.test(fw.exe || '');
  if (!Object.keys(b).length) {
    bl.append(el('p', 'hint', 'No /etc/odi-build in this image, so it predates build manifests.'));
  } else if (override) {
    bl.append(el('p', 'callout warn',
      `The config UI answering runs from ${fw.exe}, not the copy this image ships: `
      + 'an override in /etc/config is in use, and it survives reflashing.'));
  }
  host.append(bl);

  renderSlotRestore(fw);
  if (fw.mem) $('#memtotal').textContent = fw.mem;

  if (fw.write && fw.write.state === 'unknown') {
    host.append(el('p', 'callout warn', writeUnknownText(fw.write.slot)));
  }
  if (writing) {
    host.append(el('p', 'callout warn', `Partition ${fw.write.slot} is being written. `
      + 'Do not reboot or power off until it finishes.'));
    followWrite(fw.write.slot);
  }
}


/* One action of /api/firmware, and its answer. */
async function firmwarePost(action, partition) {
  const r = await send('/api/firmware', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'action=' + action + '&partition=' + encodeURIComponent(partition),
  });
  return r.json();
}

async function fwAction(action, partition, warning) {
  const out = $('#fwout');
  out.textContent = '';
  const reboot = action === 'reboot';
  if (!(await ask(warning + '\n\nContinue?', {
    action: reboot ? 'Reboot' : action === 'try' ? `Try partition ${partition}` : action === 'cancel' ? 'Cancel the trial' : 'Continue',
    back: action === 'cancel' ? 'Keep the trial' : 'Cancel',
    danger: reboot,
    badge: reboot ? costBadge('reboot') : null,
    badgeText: reboot ? '\u25AE'.repeat(CLASS_RANK.reboot) + ' ' + CLASS_LABEL.reboot : '',
  }))) return;
  try {
    const res = await firmwarePost(action, partition);
    if (!res.ok) { out.append(el('div', 'bad', res.error || 'failed')); return; }

    if (action === 'try') {
      out.append(el('div', 'warn',
        `Partition ${partition} is armed for one boot. Reboot to try it; if it ` +
        `does not come up the stick returns here on its own.`));
    } else if (action === 'commit') {
      out.append(el('div', 'good', `Committed: partition ${partition} is now the one it boots.`));
    } else if (action === 'cancel') {
      out.append(el('div', 'good', `The trial of partition ${partition} is cancelled.`));
    } else {
      followReboot();
      return;
    }
    await renderFirmware();
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  }
}

/*
 * Following a reboot. The stick cannot say how far along it is while it is
 * down, so the bar is the time gone against a measured reboot, and the words
 * are what a probe sees: the stick still answering (shutting down), not
 * answering (starting up), answering again. Then the page opens the same view
 * again; the session ended with the old confd, so that lands on the sign-in
 * page. The probe is a no-cors fetch with no credential: any HTTP answer
 * counts, a 401 included, and an opaque answer never trips watchSession.
 */
/* Reboot to confd answering again: 61 s on a DFP-34X-2C2 (v1.14.0-beta.2). */
const REBOOT_EXPECTED_S = 70;
/* Still answering after this long: the reboot did not start. */
const REBOOT_NOT_DOWN_S = 60;
/* Past the expected time the bar waits at 95 %; past this, the page says so. */
const REBOOT_SLOW_S = 300;
/* Then it stops asking, with a Reload button. */
const REBOOT_GIVE_UP_S = 900;
const REBOOT_PROBE_MS = 2000;

const rebootDeps = {
  probe: () => probeAddr(globalThis.location.origin + '/login.js', null, 1500),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  /* A reload, not an assign of the same path: that would only move the hash. */
  go: () => globalThis.location.reload(),
};

/* What the dialog shows for a phase after `secs` seconds. Pure. */
function rebootView(phase, secs) {
  const pct = phase === 'back' ? 100 : Math.min(95, Math.round(secs * 100 / REBOOT_EXPECTED_S));
  const v = { pct, secs, reload: false, text: '' };
  if (phase === 'back') {
    v.text = 'The stick is back. Opening the sign-in page…';
  } else if (phase === 'stopped') {
    v.reload = true;
    v.text = `This page stopped following the reboot after ${Math.round(secs / 60)} minutes. `
      + 'Reload it to see where the stick is. If it ran a trial image, it comes back on the committed '
      + 'one, at the address that image has.';
  } else if (phase === 'stopping') {
    v.text = 'Shutting down…';
    if (secs >= REBOOT_NOT_DOWN_S) {
      v.reload = true;
      v.text = `The stick still answers after ${secs} s: the reboot may not have started. Reload this page to see.`;
    }
  } else if (secs >= REBOOT_SLOW_S) {
    v.reload = true;
    v.text = `No answer after ${Math.round(secs / 60)} minutes. If the stick ran a trial image that did not `
      + 'come up, it reverts to the committed one by itself, which takes another minute or two. '
      + 'This page keeps trying.';
  } else if (secs > REBOOT_EXPECTED_S) {
    v.text = 'Starting up, taking longer than usual. This page opens again as soon as the stick answers.';
  } else {
    v.text = 'Starting up. This page opens again as soon as the stick answers.';
  }
  return v;
}

/* Probe until the stick has gone down and come back, showing each step. Returns
   the phase it ended on: 'back' (and `go` was called) or 'stopped'. */
async function rebootLoop({ probe, sleep, now, go }, show) {
  const t0 = now();
  let phase = 'stopping';
  show(rebootView(phase, 0));
  for (;;) {
    const up = await probe();
    const secs = Math.round((now() - t0) / 1000);
    if (!up && phase === 'stopping') phase = 'starting';
    if (up && phase === 'starting') {
      show(rebootView('back', secs));
      go();
      return 'back';
    }
    if (secs >= REBOOT_GIVE_UP_S) {
      show(rebootView('stopped', secs));
      return 'stopped';
    }
    show(rebootView(phase, secs));
    await sleep(REBOOT_PROBE_MS);
  }
}

/* The dialog over every tab: nothing on the page works until the stick is back,
   so it does not close. S.REBOOTING stops the status poll meanwhile. */
async function followReboot() {
  if (S.REBOOTING) return;
  S.REBOOTING = true;
  const d = $('#reboot-dialog');
  d.addEventListener('cancel', (e) => e.preventDefault());
  $('#reboot-reload').onclick = () => globalThis.location.reload();
  if (typeof d.showModal === 'function' && !d.open) d.showModal(); else d.hidden = false;
  const bar = $('#reboot-bar');
  await rebootLoop(rebootDeps, (v) => {
    $('#reboot-fill').style.width = v.pct + '%';
    bar.setAttribute('aria-valuenow', String(v.pct));
    $('#reboot-secs').textContent = v.secs + ' s';
    $('#reboot-text').textContent = v.text;
    $('#reboot-acts').hidden = !v.reload;
  });
}

function wireFirmware() {
  $('#fw-upload').onclick = () => uploadImage();
  $('#fr-file').onchange = chooseFlashFile;
}

/*
 * What the development files on the stick mean for a commit. confirm-arp
 * (dev_confirm_arp: the address, "" when the file has none, absent when there
 * is no file) makes every boot of a committed slot wait for an ARP reply from
 * that address, so it is a warning; the stick refuses to commit while the
 * file exists, and the page offers no way around that. breadcrumbs.on
 * (dev_breadcrumbs) is only temporary debug logging, a quiet note.
 */
function devNotes(fw) {
  const out = [];
  const arp = fw.dev_confirm_arp;
  if (typeof arp === 'string') {
    out.push(el('p', 'callout warn', arp
      ? `confirm-arp is set (address ${arp}): every boot of a committed slot needs an ARP reply from `
        + `${arp}, or it resets. Remove /etc/config/confirm-arp before committing.`
      : 'confirm-arp is present but has no address, so it has no effect.'));
  }
  if (fw.dev_breadcrumbs === true) {
    out.push(el('p', 'hint', 'breadcrumbs.on is present: temporary debug logging. Remove it when you are done.'));
  }
  return out;
}

/*
 * The trial-boot banner.
 *
 * A trial is any state in which U-Boot would boot a partition other than the
 * running one at the next reboot: sw_commit, in either copy of the redundant
 * environment, naming another slot. Both copies count, because a plain
 * `nv setenv` writes only the winning one and U-Boot falls back to the other
 * if the winner is ever left invalid. It stays up until the condition is
 * gone; there is nothing to dismiss.
 */
function renderTrial() {
  const fw = S.FW || {};
  const env = fw.env || {};
  const fb = fw.fallback || {};
  const run = env.sw_active;
  const bar = $('#trialbanner');
  const main = env.sw_commit;
  const alt = fb.sw_commit;
  const trial = run !== undefined && [main, alt].some((c) => c !== undefined && c !== run);
  bar.hidden = !trial;
  if (!trial) return;

  const back = main !== undefined && main !== run ? main : alt;
  const k = slotKind(fw, back);
  const holds = { odi: 'an odi-oss image', stock: 'the stock firmware', other: 'an image that is not odi-oss',
                  unknown: 'an image this page cannot identify' }[k.kind];
  const rec = env['sw_version' + back];
  /* Generic on purpose: no claim about what the other slot holds. It is not
     always the stock firmware, and System > Firmware says what it is. */
  $('#trial-what').textContent = main !== run
    ? `This image (partition ${run}) is not committed. The next reboot returns to partition ${back}.`
    : `Partition ${run} is committed in the active U-Boot copy, but the fallback copy still names `
      + `partition ${back}. If the active copy is ever lost, the stick boots that.`;

  /* Offered for either copy: with the active one committed and the fallback
     naming another slot, fwu.sh refuses every write until they agree, and
     nv commit writes the copy that differs. */
  const commit = $('#trial-commit');
  commit.hidden = main === run && (alt === undefined || alt === run);
  const dev = $('#trial-dev');
  dev.textContent = '';
  if (!commit.hidden) dev.append(...devNotes(fw));
  commit.onclick = () => commitRunning();
  const plain = document.documentElement.dataset.mode === 'simple';
  commit.textContent = plain ? 'Keep this version' : 'Commit to this image';
  if (plain) {
    $('#trial-what').textContent = main !== run
      ? 'This version is on trial: the next restart goes back to the previous one.'
      : 'This version is kept, but a spare setting of the stick still points at the other one. Press Keep this version.';
  }
}

/*
 * Commit to the running image: sw_commit to the running slot. One path, used by
 * the trial banner and by the running slot on the Firmware subtab, so the
 * two cannot drift into saying or doing different things.
 */
/* `also` is a second place for a refusal, where the button was pressed. */
async function commitRunning(also) {
  const plain = document.documentElement.dataset.mode === 'simple';
  const env = (S.FW || {}).env || {};
  const run = env.sw_active;
  const back = env.sw_commit;
  const out = $('#trial-out');
  out.textContent = '';
  if (run === undefined) return;
  const question = plain
    ? 'Keep this version?\n\nThe stick starts it from now on. If it later fails to start, there is no way back by itself.'
    : `Commit to partition ${run}?\n\nIt becomes the one the stick boots by default`
      + (back !== undefined && back !== run ? `, instead of partition ${back}.` : '.')
      + ' If it later fails to come up, the stick keeps booting it: there is no trial to fall back from.';
  if (!(await ask(question, { action: plain ? 'Keep this version' : `Commit partition ${run}` }))) return;
  const btn = $('#trial-commit');
  btn.disabled = true;
  try {
    const r = await send('/api/firmware', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'action=commit&partition=' + encodeURIComponent(run),
    });
    const res = await r.json();
    if (!res.ok) {
      for (const o of [out, also]) if (o) o.append(el('div', 'bad', res.error || 'not committed'));
      return;
    }
    S.FW = await get('/api/firmware');
    renderTrial();
    if (!$('#trialbanner').hidden) {
      out.append(el('div', 'bad', 'Committed, but the stick still reports a trial: '
        + `over SSH, nv getenv; nv fallback show which copy still says something other than sw_commit=${run}.`));
    } else if (res.refreshed === false) {
      out.append(el('div', null, 'Committed in both environment copies. The exporter and the login notice '
        + 'still show the old state until slot-state.sh runs (over SSH) or the next reboot.'));
    }
    if (!$('#p-system').hidden) await renderFirmware();
  } catch (e) {
    out.append(el('div', 'bad', String(e.message || e)));
  } finally { btn.disabled = false; }
}

export {
  renderFirmware, wireFirmware, slotKind, renderTrial, devNotes,
  writeRefusal, uploadImage, startWrite, followWrite, whenFollowed, firmwarePost, commitRunning,
  followReboot, rebootView, rebootLoop, rebootDeps, REBOOT_EXPECTED_S,
  followLoop, followDeps, WRITE_LOST_POLLS, sendImage, writeImage, askInstall, slotHolds, copyDeps, odiKernel, writeLogText, chooseFlashFile,
};
