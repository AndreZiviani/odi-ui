/*
 * The four things every other module needs: find an element, make one, show an
 * error, fetch JSON.
 *
 * `get` throws on a non-2xx rather than returning a body, so a caller cannot
 * accidentally render an error page as data.
 */
import { messageError, errorText, phrase, trText, setText, setAttr, bound } from './i18n.js';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) setText(n, text);
  return n;
};

/*
 * Give `host` the children `nodes`, keeping every node already there that is
 * the same thing in the same place: same tag and same data-k (a part sets
 * data-k when two siblings of one tag do different things on a click). A kept
 * node takes over the class, `hidden` and title of the new one, the only
 * attributes the renderers change between polls, and its text is updated in
 * place. A poll that rebuilt the Status view every 15 s took the keyboard
 * focus off the part it was on and cleared a text selection; this keeps both.
 * Listeners stay those of the kept node, which is why data-k tells parts
 * apart.
 */
function reconcile(host, ...nodes) {
  const a = host.childNodes;
  nodes.forEach((n, i) => {
    const o = a[i];
    if (!o) host.append(n);
    else if (o.nodeType === 3 && n.nodeType === 3) {
      if (o.textContent !== n.textContent || bound(o) !== bound(n)) setText(o, bound(n));
    } else if (o.nodeType === 1 && n.nodeType === 1 && o.tagName === n.tagName
               && o.dataset.k === n.dataset.k) {
      if (o.className !== n.className) o.className = n.className;
      if (o.hidden !== n.hidden) o.hidden = n.hidden;
      if (o.title !== n.title || bound(o, 'title') !== bound(n, 'title')) setAttr(o, 'title', bound(n, 'title'));
      reconcile(o, ...n.childNodes);
    } else o.replaceWith(n);
  });
  while (a.length > nodes.length) a[a.length - 1].remove();
}

/* The red box. An error stands until the request that failed (`who`) works
   again, or for good when nothing repeats it (the page load). The box shows
   the newest that stands: taking one off brings the one before it back. */
const failures = new Map();
function paintFail() {
  const box = $('#err');
  setText(box, [...failures.values()].pop() || '');
  box.hidden = failures.size === 0;
}
function fail(e, who = 'page') {
  failures.delete(who);
  failures.set(who, e instanceof Error ? errorText(e) : e);
  paintFail();
}
function clearFail(who) {
  if (failures.delete(who)) paintFail();
}

/* How long any request waits. confd answers one request at a time and lets a
   flash write or the diagnostics bundle run for 180 s, so a request queued
   behind one of those is not given up. */
const ANSWER_MS = 200000;

/* The server says what may be kept: the image files come with a tag and are
   revalidated (a 304 when unchanged), and what the device holds is no-store.
   Forcing no-store here threw the tags away.
   `timeout` (ms) gives up on a request whose answer, headers or body, does
   not arrive in time, so a caller that waits for it is not stuck for good.
   A caller that polls passes a shorter one. */
async function get(path, { timeout = ANSWER_MS } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(path, { signal: ctl.signal });
    if (!r.ok) {
      /* A refusal says why in {"error": ...}: show that, not only the status. */
      let why = '';
      try { why = (await r.json()).error || ''; } catch (e) { /* not JSON */ }
      throw new Error(path + ' -> HTTP ' + r.status + (why ? ': ' + why : ''));
    }
    return await r.json();
  } catch (e) {
    if (ctl.signal.aborted) throw messageError(trText('dom.noAnswerInS')`${path} -> no answer in ${Math.round(timeout / 1000)} s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* fetch() that gives up too, headers and body, for the requests get() does
   not make. A POST given up may still be carried out by the stick.
   Not AbortSignal.timeout(): Safari 15 and Chrome 102 do not have it. */
function send(path, init = {}) {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(messageError(trText('dom.noAnswerInSThe')`No answer in ${ANSWER_MS / 1000} s. The stick may still have done it: reload the page and check before you try again.`)), ANSWER_MS);
  return fetch(path, { ...init, signal: ctl.signal });
}

/* `fn` once at a time: a call while one is still running does nothing and
   returns undefined. For polls, where the next tick is the retry. */
function oneAtATime(fn) {
  let busy = false;
  return async (...args) => {
    if (busy) return undefined;
    busy = true;
    try { return await fn(...args); } finally { busy = false; }
  };
}

/*
 * Light or dark. The page follows prefers-color-scheme until the user picks
 * one; the pick is data-theme on <html> (which style.css lets override the
 * media query) and is kept in localStorage under THEME_KEY. index.html reads it
 * back in the head, before first paint. Storage can be absent or throw, and
 * then the choice lasts for the page only.
 */
const THEME_KEY = 'odi-theme';
const currentTheme = () => {
  const t = document.documentElement.dataset.theme;
  if (t === 'light' || t === 'dark') return t;
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches
    ? 'light' : 'dark';
};
function paintThemeToggle() {
  const to = currentTheme() === 'dark' ? 'light' : 'dark';
  const b = $('#themetoggle');
  const label = to === 'light' ? trText('page.switchToLightMode')`Switch to light mode` : trText('page.switchToDarkMode')`Switch to dark mode`;
  setAttr(b, 'aria-label', label);
  setAttr(b, 'title', label);
  /* setAttribute, not .hidden: an SVG element has no hidden property. */
  for (const [id, on] of [['#ico-sun', to === 'light'], ['#ico-moon', to === 'dark']]) {
    if (on) $(id).removeAttribute('hidden'); else $(id).setAttribute('hidden', '');
  }
}
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* not persisted */ }
  paintThemeToggle();
}
function wireTheme() {
  $('#themetoggle').addEventListener('click', () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
  /* Until a pick is made the icon has to follow the browser too. */
  if (typeof matchMedia === 'function') {
    const mq = matchMedia('(prefers-color-scheme: light)');
    if (mq.addEventListener) mq.addEventListener('change', paintThemeToggle);
  }
  paintThemeToggle();
}

const bytes = (n) => {
  n = Number(n || 0);
  const u = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i ? n.toFixed(n < 10 ? 2 : 1) : String(Math.round(n * 100) / 100)) + ' ' + u[i];
};

/* Bytes a second as a line speed, in the unit of plans and speed tests. It
   stops at Mbit/s, so a figure compares with a plan as it stands. */
const bitrate = (n) => {
  n = Number(n || 0) * 8;
  const u = ['bit/s', 'kbit/s', 'Mbit/s'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return n.toFixed(!i || n >= 100 ? 0 : n < 10 ? 2 : 1) + ' ' + u[i];
};

/*
 * The ? beside a field name. It shows or hides `helpBox`, which starts
 * closed. Full help (data-help="full" on <html>) shows every box at once
 * without changing what each ? has open on its own.
 */
function createHelpToggle(helpBox, fieldLabel) {
  const button = el('button', 'help-toggle', '?');
  button.type = 'button';
  setAttr(button, 'title', trText('dom.help')`Help`);
  setAttr(button, 'aria-label', trText('dom.helpMore')`Help: ${fieldLabel}`);
  button.setAttribute('aria-expanded', 'false');
  if (helpBox.id) button.setAttribute('aria-controls', helpBox.id);
  button.addEventListener('click', () => {
    const isOpen = !helpBox.classList.contains('open');
    helpBox.classList.toggle('open', isOpen);
    button.setAttribute('aria-expanded', String(isOpen));
  });
  return button;
}

/*
 * Full help: every field's help open at once, from the header button, which
 * only the Config tab shows (app.js route()). It is data-help="full" on
 * <html> (style.css opens every .s-helpbox under it) and is kept in
 * localStorage under HELP_KEY, read back in the head like the theme.
 */
const HELP_KEY = 'odi-fullhelp';
const isFullHelpOn = () => document.documentElement.dataset.help === 'full';
function setFullHelp(enabled) {
  if (enabled) document.documentElement.dataset.help = 'full';
  else delete document.documentElement.dataset.help;
  try { localStorage.setItem(HELP_KEY, enabled ? '1' : '0'); } catch (error) { /* not persisted */ }
  $('#helptoggle').setAttribute('aria-pressed', String(enabled));
}
function wireHelp() {
  $('#helptoggle').addEventListener('click', () => setFullHelp(!isFullHelpOn()));
  $('#helptoggle').setAttribute('aria-pressed', String(isFullHelpOn()));
}

/*
 * The question before a change, in a dialog of the page (#ask-dialog) rather
 * than in confirm() of the browser: the cost badge heads it as it does everywhere
 * else, and the button says what it does. `text` is the question as confirm()
 * took it: a first paragraph that is a question becomes the heading, and a
 * closing "Continue?" goes, since the button asks it. `badge` is a cost badge
 * element and `badgeText` its words, for confirm(), which still asks where the
 * page has no modal dialog (scripts/web-check.mjs). `back` names the other
 * button. Resolves true or false; Escape and that button are false.
 */
function ask(text, { action = trText('page.continue')`Continue`, back = trText('page.cancel')`Cancel`, danger = false, badge = null, badgeText = '' } = {}) {
  const dlg = $('#ask-dialog');
  if (!dlg || typeof dlg.showModal !== 'function') {
    return Promise.resolve(confirm((badgeText ? badgeText + '\n\n' : '') + text));
  }
  const paragraphs = () => {
    const paras = String(text).split('\n\n').map((p) => p.trim()).filter(Boolean);
    const tail = String(trText('common.continueQuestion')`Continue?`);
    const last = paras.length - 1;
    if (last >= 0 && paras[last].endsWith(tail)) {
      paras[last] = paras[last].slice(0, -tail.length).trimEnd();
      if (!paras[last]) paras.pop();
    }
    const title = paras.length > 1 && paras[0].endsWith('?') ? paras.shift() : '';
    return { title, paras };
  };
  const { title, paras } = paragraphs();

  const head = $('#ask-head');
  head.textContent = '';
  if (badge) head.append(badge);
  if (title) head.append(el('h2', null, phrase(() => paragraphs().title)));
  head.hidden = !badge && !title;
  /* A hidden heading names nothing: the dialog is then named by its action. */
  if (head.hidden) { dlg.removeAttribute('aria-labelledby'); setAttr(dlg, 'aria-label', action); }
  else { dlg.removeAttribute('aria-label'); dlg.setAttribute('aria-labelledby', 'ask-head'); }
  const body = $('#ask-body');
  body.textContent = '';
  paras.forEach((p, i) => body.append(el('p', null, phrase(() => paragraphs().paras[i] || p))));
  const ok = $('#ask-ok');
  const cancel = $('#ask-cancel');
  setText(ok, action);
  setText(cancel, back);
  ok.className = danger ? 'danger' : 'primary';

  return new Promise((resolve) => {
    const done = (v) => {
      ok.onclick = cancel.onclick = dlg.oncancel = null;
      if (dlg.open) dlg.close();
      resolve(v);
    };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
    /* Escape closes a modal dialog by itself: that is a no, too. */
    dlg.oncancel = (e) => { e.preventDefault(); done(false); };
    dlg.showModal();
    /* Enter on a focused button presses it: on a change that cannot be taken
       back that should be Cancel. */
    (danger ? cancel : ok).focus();
  });
}

/*
 * Run `fn` for a button that writes something, one at a time: the button is
 * off from the click until `fn` has settled, and a click while it is off does
 * nothing. Returns whether `fn` ran.
 */
async function once(btn, fn) {
  const b = typeof btn === 'string' ? $(btn) : btn;
  if (b.disabled) return false;
  b.disabled = true;
  try { await fn(); } finally { b.disabled = false; }
  return true;
}

export { $, el, reconcile, fail, clearFail, get, send, oneAtATime, bytes, bitrate, ask, once, currentTheme, setTheme, wireTheme, createHelpToggle, setFullHelp, wireHelp, THEME_KEY, HELP_KEY };
