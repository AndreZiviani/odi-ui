/*
 * The sign-in page.
 *
 * The credential goes to /api/login once, which answers with a session cookie
 * the browser keeps until it closes or the session ends (sign out, a confd
 * restart, half an hour unused, a day in all). fetch() and not a plain form
 * post: confd sends `Referrer-Policy: no-referrer`, under which a form post
 * carries `Origin: null` and is refused as cross-site.
 *
 * On success the page goes where the browser was headed. A redirect keeps the
 * location hash, so /#config/vlan comes back to Config > VLAN.
 */
import { setTitle, trText, setText, wireLanguage } from './i18n.js';

const $ = (s) => document.querySelector(s);

function say(cls, text) {
  const m = $('#signin-msg');
  m.className = cls;
  setText(m, text);
}

/* What the page says for an answer from /api/login. Pure, for make check. */
export function loginOutcome(status, body) {
  if (status === 200 && body && body.ok) return { ok: true };
  if (status === 401 && body?.error === 'wrong username or password') return { ok: false, text: trText('login.incorrect')`Wrong username or password.` };
  if (body && body.error) return { ok: false, text: body.error[0].toUpperCase() + body.error.slice(1) + '.' };
  return { ok: false, text: trText('login.theStickAnswered')`The stick answered ${status}.` };
}

/* Each request is given up after 200 s, as on the other pages (ANSWER_MS in
 * dom.js, which is not served before sign-in): confd answers one request at a
 * time, and a sign-in waits behind a diagnostics bundle or a flash write. */
function limit() {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 200000);
  return ctl.signal;
}

export async function signIn(user, password, f = fetch) {
  const r = await f('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ user, password }).toString(),
    cache: 'no-store',
    signal: limit(),
  });
  let body = null;
  try { body = await r.json(); } catch (e) { /* not JSON: the status says it */ }
  return loginOutcome(r.status, body);
}

/* One read, no polling. A previous firmware or a disabled switch leaves
 * the page exactly as it was. Never render arbitrary response content. */
export async function readPonState(f = fetch) {
  try {
    const r = await f('/api/pon-state', { cache: 'no-store', signal: limit() });
    if (r.status !== 200) return null;
    const j = await r.json();
    switch (j && j.state) {
      case 'registered': return trText('login.fibreRegistered')`Fibre: registered`;
      case 'not_registered': return trText('login.fibreNotRegistered')`Fibre: not registered`;
      case 'unknown': return trText('login.fibreStatusUnknown')`Fibre: status unknown`;
    }
  } catch (e) { /* unavailable: omit the indicator */ }
  return null;
}

/* The words for the header and the tab: the saved device name, which confd
 * serves before sign-in (and nothing else of the store), or the fixed ones
 * when none is saved or the request fails. Text only, never markup. */
export const DEVICE_TEXT = 'ODI DFP-34X-2C2';
export async function readDeviceName(f = fetch) {
  try {
    const r = await f('/api/device-name', { cache: 'no-store', signal: limit() });
    if (r.status === 200) {
      const j = await r.json();
      const name = j && typeof j.name === 'string' ? j.name.trim() : '';
      if (name) return name;
    }
  } catch (e) { /* unavailable: the fixed words */ }
  return DEVICE_TEXT;
}

async function onSubmit(ev) {
  ev.preventDefault();
  const user = $('#user').value.trim();
  const pass = $('#pass');
  if (!user || !pass.value) { say('bad', trText('login.enterTheUsernameAndThe')`Enter the username and the password.`); return; }
  const go = $('#signin-go');
  go.disabled = true;
  say('', trText('login.signingIn')`Signing in…`);
  try {
    const out = await signIn(user, pass.value);
    if (out.ok) { location.replace('/' + location.hash); return; }
    say('bad', out.text);
    pass.value = '';
    pass.focus();
  } catch (e) {
    say('bad', trText('login.noAnswerFromTheStick')`No answer from the stick. Check that it is still reachable, then try again.`);
  }
  go.disabled = false;
}

if (typeof document !== 'undefined' && $('#signin')) {
  wireLanguage();
  if (new URLSearchParams(location.search).has('out')) say('good', trText('login.youHaveBeenSignedOut')`You have been signed out.`);
  $('#signin').addEventListener('submit', onSubmit);
  readDeviceName().then((text) => {
    const h = $('.device');
    if (h) setText(h, text);
    setTitle(trText('login.signInMore')`Sign in · ${text}`);
  });
  readPonState().then((label) => {
    if (label) { const p = $('#login-pon-state'); setText(p, label); p.hidden = false; }
  });
}
