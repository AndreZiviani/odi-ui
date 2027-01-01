/*
 * System, Access: the host names this page answers to.
 *
 * The daemon answers only an IP address, a name without a dot, a private
 * suffix (.lan, .local, .home.arpa ...) or a name listed in
 * /etc/config/confd.hosts, so that a web page cannot be pointed at the stick
 * through a name it owns (DNS rebinding). This lists and edits that file
 * through /api/hosts. The daemon judges every name (host_name_refusal in
 * src/http.c); the check here, hostNameProblem, only says the same thing
 * before the round trip. The file is read on every request: nothing restarts.
 */

import { errorText, trText, setAttr } from './i18n.js';
import { $, el, ask, get, send } from './dom.js';
import { hostNameProblem } from './validate.js';

let NAMES = [];

const post = (params) => send('/api/hosts', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(params).toString(),
});

/* The name this page was opened with: what removing would cut off. */
const here = () => String(location.hostname || '').toLowerCase();

async function renderHosts() {
  const box = $('#hosts');
  box.textContent = '';
  try {
    const j = await get('/api/hosts');
    NAMES = j.hosts.map((h) => h.name);
    if (!j.hosts.length) {
      box.append(el('p', 'hint', trText('hosts.noNamesListedTheStick')`No names listed: the stick answers to its IP address and to the private names above only.`));
      return;
    }
    const ul = el('ul', 'hostlist');
    for (const h of j.hosts) {
      const li = el('li');
      li.append(el('span', 'h-name mono', h.name));
      if (h.name.toLowerCase() === here()) li.append(el('span', 'h-here', trText('hosts.youAreUsingThisName')`you are using this name`));
      const del = el('button', 'danger-quiet', trText('app.remove')`Remove`);
      del.type = 'button';
      setAttr(del, 'aria-label', trText('hosts.remove')`Remove ${h.name}`);
      del.onclick = () => delHost(h.i, h.name);
      li.append(del);
      ul.append(li);
    }
    box.append(ul);
  } catch (e) { box.append(el('div', 'bad', errorText(e))); }
}

function hostsHint() {
  const v = $('#host-new').value.trim();
  const out = $('#host-out');
  const bad = v ? hostNameProblem(v, NAMES) : null;
  out.textContent = '';
  if (bad) out.append(el('div', 'bad', bad));
  $('#host-add').disabled = !v || !!bad || $('#host-locked').hidden === false;
}

async function addHost() {
  const out = $('#host-out');
  const name = $('#host-new').value.trim();
  out.textContent = '';
  const bad = hostNameProblem(name, NAMES);
  if (bad) { out.append(el('div', 'bad', bad)); return; }
  try {
    const j = await (await post({ name })).json();
    if (!j.ok) { out.append(el('div', 'bad', j.error || trText('app.refused')`refused`)); return; }
    $('#host-new').value = '';
    $('#host-add').disabled = true;
    await renderHosts();
    out.append(el('div', 'good', trText('hosts.addedTheStickAnswersTo')`Added. The stick answers to ${j.name} from now on; nothing to restart.`));
  } catch (e) { out.append(el('div', 'bad', errorText(e))); }
}

async function delHost(i, name) {
  const out = $('#host-out');
  out.textContent = '';
  /* Removing the name in the address bar ends that address: the page that is
     open stays, the next request to it is refused. The IP address still works. */
  if (name.toLowerCase() === here()
      && !(await ask(trText('hosts.removeTheNameYouAre')`Remove the name you are using?\n\nThis page is open at ${name}. Once it is removed, that address stops answering and the page cannot load anything more. The stick stays reachable by its IP address: open it there to sign in again.\n\nContinue?`,
      { action: trText('hosts.removeName')`Remove name`, danger: true }))) return;
  try {
    const j = await (await post({ delete: String(i), name })).json();
    /* Refused or not, the list is read again: a refusal is most often a list
       that no longer matches the file. */
    if (!j.ok) out.append(el('div', 'bad', j.error || trText('app.refused')`refused`));
    await renderHosts();
  } catch (e) { out.append(el('div', 'bad', errorText(e))); }
}

/* Adding is refused while the built-in admin:admin is in force (http.c,
   refuse_unless_set), the same as an SSH key. */
function lockHosts(on) {
  $('#host-locked').hidden = !on;
  hostsHint();
}

function wireHosts() {
  $('#host-add').onclick = addHost;
  $('#host-new').oninput = hostsHint;
  $('#host-new').onkeydown = (e) => { if (e.key === 'Enter' && !$('#host-add').disabled) addHost(); };
  hostsHint();
}

export { renderHosts, wireHosts, lockHosts };
