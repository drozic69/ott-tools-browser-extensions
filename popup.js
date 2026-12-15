'use strict';
const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2, '0');
const toLocal = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const hms = t => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const ACTIVE = ['waiting', 'monitoring', 'postclick', 'freeze'];
const SIZES = { SM: [550, 450], MD: [650, 550], LG: [750, 650] };
const CHANNELS_URL = 'https://raw.githubusercontent.com/tampltor13/ott-autoclicker/main/channels.csv';

let PLATFORMS = [];
let job = null, logs = [], captures = [], update = null;

async function call(type, extra = {}) {
  const r = await chrome.runtime.sendMessage({ type, ...extra });
  if (!r || !r.ok) throw new Error((r && r.error) || 'No response from the background worker');
  return r;
}
const cur = () => PLATFORMS.find(p => p.id === $('platform').value);
function showErr(msg, id = 'err') { const e = $(id); e.textContent = msg || ''; e.hidden = !msg; }
const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

// ── platform defaults ───────────────────────────────────────────
function applyPlatform() {
  const p = cur(); if (!p) return;
  $('url').value = p.url;
  $('load').value = p.loadWait;
  $('delay').value = p.clickDelay;
  $('freeze').checked = !!p.freeze.default;
  $('scanOff').value = p.scanOffset ?? 60;
  $('winSize').value = p.windowSize || 'SM';
  $('kwrow').hidden = !p.keyword;
  if (!p.keyword) $('kw').value = '';
  $('seltype').value = '';
  $('targets').value = '';
  $('targets').placeholder = p.targets.length ? p.targets.join('\n') : (p.videoDetect ? '(not needed – watches the video element)' : 'This platform needs a custom selector');
  $('testOut').textContent = '';
  chrome.storage.local.set({ lastPlatform: p.id });
}

// ── status ──────────────────────────────────────────────────────
function render() {
  const p = $('phase');
  const ph = job ? job.phase : 'idle';
  p.dataset.phase = ph;
  const name = job ? (PLATFORMS.find(x => x.id === job.platformId) || {}).name || '' : '';
  const text = {
    idle: 'Idle',
    waiting: () => { const s = Math.max(0, Math.round((job.startAt - Date.now()) / 1000)); return `Waiting – starts ${hms(job.startAt)} (in ${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m ${s % 60}s)`; },
    monitoring: 'Monitoring – refreshing and clicking',
    postclick: 'Post-click step',
    freeze: () => `Freeze detection${job.freezeEndAt ? ' until ' + hms(job.freezeEndAt) : ' (no end)'}`,
    done: 'Done', stopped: 'Stopped',
  }[ph];
  p.textContent = (typeof text === 'function' ? text() : text) + (name && ph !== 'idle' ? ` · ${name}` : '');
  const active = ACTIVE.includes(ph);
  $('go').disabled = active; $('freezeOnly').disabled = active;
  $('stop').disabled = !active; $('stopCompact').disabled = !active;

  const ol = $('log'), atBottom = ol.scrollTop + ol.clientHeight >= ol.scrollHeight - 8;
  ol.replaceChildren(...logs.slice(-80).map(l => {
    const li = document.createElement('li'); li.className = l.level;
    const t = document.createElement('time'); t.textContent = hms(l.t);
    li.append(t, document.createTextNode(l.msg));
    return li;
  }));
  if (atBottom) ol.scrollTop = ol.scrollHeight;

  $('updateBar').hidden = !update;
  if (update) $('updVer').textContent = update.version;
}
async function refresh() {
  const [{ job: j, captures: c, update: u }, { log: l }] = await Promise.all([
    chrome.storage.local.get(['job', 'captures', 'update']), chrome.storage.session.get('log')]);
  job = j || null; logs = l || []; update = u || null;
  const capsChanged = JSON.stringify(c || []) !== JSON.stringify(captures);
  captures = c || [];
  render();
  if (capsChanged) renderCaptures();
}

// ── start / stop / freeze only ──────────────────────────────────
async function startJob(freezeOnly) {
  showErr('');
  const p = cur();
  try {
    // permission prompt must be the first await so it still counts as a user gesture
    // ("debugger" cannot be an optional permission in Chrome/Edge, so it is declared in the manifest)
    if (!(await chrome.permissions.request({ origins: p.origins }))) throw new Error('Site access was not granted');

    const tab = await activeTab();
    if (!tab) throw new Error('No active tab');
    const lines = $('targets').value.split('\n').map(s => s.trim()).filter(Boolean);
    await call('start', {
      job: {
        platformId: p.id, tabId: tab.id, freezeOnly,
        startAt: new Date($('start').value).getTime(),
        endAt: $('end').value ? new Date($('end').value).getTime() : null,
        freezeEnd: $('freezeEnd').value ? new Date($('freezeEnd').value).getTime() : null,
        refreshSec: Number($('refresh').value), loadWait: Number($('load').value), clickDelay: Number($('delay').value),
        keyword: $('kw').value, freeze: freezeOnly || $('freeze').checked, trusted: $('trusted').checked,
        selectorType: $('seltype').value, targets: lines,
      },
    });
    await refresh();
  } catch (err) { showErr(err.message); }
}
const stopJob = async () => { try { await call('stop'); await refresh(); } catch (e) { showErr(e.message); } };

// ── window / tab controls (Python: Open Browser, Navigate, size, reposition, kill, mute) ──
async function savedPos() { return (await chrome.storage.local.get('winPos')).winPos || null; }
async function navigate() {
  showErr('');
  try {
    const u = new URL($('url').value);
    if (!/^https?:$/.test(u.protocol)) throw new Error('URL must start with https://');
    const tab = await activeTab();
    await chrome.tabs.update(tab.id, { url: u.href });
  } catch (e) { showErr(e.message); }
}
async function openWindow() {
  showErr('');
  try {
    const u = new URL($('url').value);
    if (!/^https?:$/.test(u.protocol)) throw new Error('URL must start with https://');
    const [width, height] = SIZES[$('winSize').value];
    const pos = await savedPos();
    await chrome.windows.create({ url: u.href, width, height, focused: true, ...(pos ? { left: pos.left, top: pos.top } : {}) });
  } catch (e) { showErr(e.message); }
}
async function winApply() {
  const w = await chrome.windows.getCurrent();
  const [width, height] = SIZES[$('winSize').value];
  await chrome.windows.update(w.id, { state: 'normal', width, height });
}
async function winSave() {
  const w = await chrome.windows.getCurrent();
  await chrome.storage.local.set({ winPos: { left: w.left, top: w.top } });
  flash($('winSave'), 'Saved ✓');
}
async function winRepos() {
  const pos = await savedPos();
  if (!pos) { showErr('No saved position yet — use "Save pos" first.'); return; }
  const w = await chrome.windows.getCurrent();
  const [width, height] = SIZES[$('winSize').value];
  await chrome.windows.update(w.id, { state: 'normal', left: pos.left, top: pos.top, width, height });
}
let closeArmed = 0;
async function winClose() {
  const b = $('winClose');
  if (Date.now() - closeArmed > 3000) { closeArmed = Date.now(); b.textContent = 'Sure? Click again'; setTimeout(() => { b.textContent = 'Close window'; }, 3000); return; }
  const w = await chrome.windows.getCurrent();
  await chrome.windows.remove(w.id);
}
async function muteLabel() {
  const t = await activeTab();
  $('mute').textContent = t && t.mutedInfo && t.mutedInfo.muted ? '🔊 Unmute' : '🔇 Mute';
}
async function toggleMute() {
  const t = await activeTab(); if (!t) return;
  await chrome.tabs.update(t.id, { muted: !(t.mutedInfo && t.mutedInfo.muted) });
  await muteLabel();
}
function flash(btn, txt) { const o = btn.textContent; btn.textContent = txt; setTimeout(() => { btn.textContent = o; }, 1500); }

// ── Scan: read the start time from the page ─────────────────────
async function scan() {
  showErr('');
  const p = cur();
  try {
    const tab = await activeTab();
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [p.scan ? p.scan.selector : '', p.scan ? (p.scan.waitMs || 3000) : 0],
      func: async (sel, waitMs) => {
        let focused = null;
        if (sel) {
          const end = Date.now() + waitMs;
          do {
            const el = document.querySelector(sel);
            const t = el ? (el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim() : '';
            if (t) { focused = t; break; }
            await new Promise(r => setTimeout(r, 250));
          } while (Date.now() < end);
        }
        return { focused, body: document.body ? document.body.innerText || '' : '' };
      },
    });
    const r = OttScan.find(p.scan, res.result || {});
    if (r.error) { showErr(r.error); return; }
    const off = Number($('scanOff').value) || 0;
    const adj = new Date(r.dt.getTime() - off * 60000);
    $('start').value = toLocal(adj);
    $('testOut').textContent = '';
    showErr('');
    flash($('scan'), `✓ ${pad(r.dt.getHours())}:${pad(r.dt.getMinutes())}`);
  } catch (e) { showErr(`Scan failed: ${e.message}`); }
}

// ── Test targets: outline matches in red for 3 s ────────────────
async function testTargets() {
  const p = cur();
  const lines = $('targets').value.split('\n').map(s => s.trim()).filter(Boolean);
  const targets = lines.length ? lines : p.targets;
  const type = $('seltype').value || p.selectorType;
  if (!targets.length) { $('testOut').textContent = 'No targets to test.'; return; }
  try {
    const tab = await activeTab();
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [targets, type, $('kw').value || ''],
      func: (targets, type, kw) => {
        const xpLit = s => !s.includes("'") ? `'${s}'` : !s.includes('"') ? `"${s}"` : 'concat(' + s.split("'").map(p => `'${p}'`).join(`,"'",`) + ')';
        const withKw = t => { if (!kw || type !== 'xpath') return t; const c = `contains(.,${xpLit(kw)})`, i = t.indexOf(']'); return i === -1 ? `${t}[${c}]` : `${t.slice(0, i)} and ${c}${t.slice(i)}`; };
        return targets.map(t0 => {
          const t = withKw(t0); let els = [];
          try {
            if (type === 'xpath') { const s = document.evaluate(t, document, null, 7, null); for (let i = 0; i < s.snapshotLength; i++) els.push(s.snapshotItem(i)); }
            else if (type === 'css') els = [...document.querySelectorAll(t)];
            else if (type === 'id') { const e = document.getElementById(t); if (e) els = [e]; }
            else if (type === 'class') els = [...document.getElementsByClassName(t)];
          } catch { return { t: t0, n: -1 }; }
          els.filter(e => e.nodeType === 1).forEach(e => { const o = e.style.outline; e.style.outline = '3px solid red'; setTimeout(() => { e.style.outline = o; }, 3000); });
          return { t: t0, n: els.length };
        });
      },
    });
    $('testOut').textContent = (res.result || []).map(r => r.n < 0 ? `✗ invalid: ${r.t}` : r.n ? `✓ ${r.n} element(s)` : `✗ not found`).join(' · ');
  } catch (e) { $('testOut').textContent = `Test failed: ${e.message}`; }
}

// ── Inspector ───────────────────────────────────────────────────
async function inspStart() {
  showErr('', 'inspErr');
  try {
    const tab = await activeTab();
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['inspector.js'] });
    window.close();                                       // let the user click in the page
  } catch (e) { showErr(`Cannot inspect this page: ${e.message}`, 'inspErr'); }
}
async function inspStop() {
  try {
    const tab = await activeTab();
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { if (window.__ottInspectStop) window.__ottInspectStop(); } });
  } catch { /* page not scriptable */ }
}
function renderCaptures() {
  const ol = $('caps');
  ol.replaceChildren(...captures.slice().reverse().map(c => {
    const li = document.createElement('li');
    const head = document.createElement('div'); head.className = 'head'; head.textContent = `[${hms(c.t)}] <${c.tag.toLowerCase()}>`;
    li.append(head);
    const kv = (k, v) => { if (!v) return; const d = document.createElement('div'); const s = document.createElement('span'); s.className = 'k'; s.textContent = `${k}: `; d.append(s, document.createTextNode(v)); li.append(d); };
    kv('id', c.id); kv('class', c.cls); kv('text', c.text); kv('aria-label', c.aria); kv('href', c.href);
    for (const [k, v] of Object.entries(c.data || {})) kv(k, v);
    for (const x of c.xpaths || []) {
      const row = document.createElement('div'); row.className = 'xp';
      const code = document.createElement('code'); code.textContent = x;
      const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = 'Copy';
      copy.addEventListener('click', async () => { await navigator.clipboard.writeText(x); flash(copy, '✓'); });
      const use = document.createElement('button'); use.type = 'button'; use.textContent = 'Use';
      use.addEventListener('click', () => {
        $('seltype').value = 'xpath';
        const t = $('targets'); t.value = (t.value.trim() ? t.value.trim() + '\n' : '') + x;
        document.querySelector('details').open = true; selectTab('setup');
      });
      row.append(code, copy, use); li.append(row);
    }
    return li;
  }));
}
function inspSave() {
  const blob = new Blob([JSON.stringify(captures, null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'captures.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ── Channels (channels.csv on GitHub) ───────────────────────────
function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}
async function loadChannels() {
  $('chStatus').textContent = 'Loading…';
  try {
    const r = await fetch(CHANNELS_URL, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const rows = parseCsv((await r.text()).replace(/^\uFEFF/, ''));
    const head = rows.shift().map(h => h.trim());
    const col = n => head.indexOf(n);
    const tb = $('chTable').tBodies[0];
    tb.replaceChildren(...rows.map(r => {
      const tr = document.createElement('tr');
      for (const n of ['Country', 'Channel', 'ID', 'PC', 'Status']) {
        const td = document.createElement('td'); td.textContent = (r[col(n)] || '').trim();
        if (n === 'Status') td.className = ['Chrome', 'Edge', 'Both'].includes(td.textContent) ? `st-${td.textContent}` : 'st-unk';
        tr.append(td);
      }
      return tr;
    }));
    $('chStatus').textContent = `${rows.length} channels — ${hms(Date.now())}`;
  } catch (e) { $('chStatus').textContent = `Error: ${e.message}`; }
}

// ── Settings (alerts, updates) ──────────────────────────────────
const DEFAULTS = {
  notify: true, notifySticky: false, webhookUrl: '', mailTo: '',
  updateUrl: 'https://raw.githubusercontent.com/drozic69/ott-tools-browser-extensions/main/manifest.json',
  downloadUrl: 'https://github.com/drozic69/ott-tools-browser-extensions/archive/refs/heads/main.zip',
};
async function loadSettings() {
  const s = { ...DEFAULTS, ...((await chrome.storage.local.get('settings')).settings || {}) };
  $('sNotify').checked = s.notify; $('sSticky').checked = !!s.notifySticky; $('sHook').value = s.webhookUrl; $('sMailTo').value = s.mailTo;
  $('sUpd').value = s.updateUrl; $('sDl').value = s.downloadUrl;
  return s;
}
function originsFor(urlStr) {
  const u = new URL(urlStr);
  if (u.protocol !== 'https:') throw new Error(`${urlStr} must start with https://`);
  const o = [`${u.origin}/*`];
  if (u.hostname === 'script.google.com') o.push('https://script.googleusercontent.com/*');   // Apps Script redirects there
  return o;
}
async function saveSettings(e) {
  e.preventDefault(); showErr('', 'sErr'); $('sOk').hidden = true;
  try {
    const hook = $('sHook').value.trim(), upd = $('sUpd').value.trim(), dl = $('sDl').value.trim();
    const origins = [];
    if (hook) origins.push(...originsFor(hook));
    if (upd) originsFor(upd);                             // raw.githubusercontent.com is already allowed in the manifest
    if (dl) originsFor(dl);
    if (origins.length && !(await chrome.permissions.request({ origins }))) throw new Error('Permission for the webhook address was not granted');
    const mailTo = $('sMailTo').value.trim();
    if (hook && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mailTo)) throw new Error('Enter the e-mail address alerts should go to');
    await chrome.storage.local.set({ settings: { notify: $('sNotify').checked, notifySticky: $('sSticky').checked, webhookUrl: hook, mailTo, updateUrl: upd, downloadUrl: dl } });
    $('sOk').textContent = 'Saved ✓'; $('sOk').hidden = false;
  } catch (err) { showErr(err.message, 'sErr'); }
}

// ── IP (like the Python header label) ───────────────────────────
async function fetchIp() {
  $('ip').textContent = 'IP: …';
  try {
    const d = await (await fetch('https://ipinfo.io/json', { cache: 'no-store' })).json();
    $('ip').textContent = `IP: ${d.ip} (${d.country})`;
  } catch { $('ip').textContent = 'IP: unavailable'; }
}

// ── tabs & compact ──────────────────────────────────────────────
function selectTab(name) {
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('.panel').forEach(p => { p.hidden = p.id !== `tab-${name}`; });
  chrome.storage.local.set({ lastTab: name });
  if (name === 'channels' && !$('chTable').tBodies[0].rows.length) loadChannels();
}
async function setCompact(on) {
  document.body.classList.toggle('compact', on);
  $('compact').textContent = on ? 'Expand' : 'Compact';
  await chrome.storage.local.set({ compact: on });
}

// ── init ────────────────────────────────────────────────────────
(async function init() {
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  PLATFORMS = (await (await fetch(chrome.runtime.getURL('platforms.json'))).json()).platforms;
  const sel = $('platform');
  sel.replaceChildren(...PLATFORMS.map(p => { const o = document.createElement('option'); o.value = p.id; o.textContent = p.name; return o; }));
  const st = await chrome.storage.local.get(['lastPlatform', 'trustedPref', 'lastTab', 'compact']);
  if (PLATFORMS.some(p => p.id === st.lastPlatform)) sel.value = st.lastPlatform;
  $('start').value = toLocal(new Date());
  applyPlatform();
  $('trusted').checked = st.trustedPref !== false;        // trusted clicks ON unless the user switched them off
  if (st.compact) await setCompact(true);
  selectTab(st.lastTab || 'setup');

  sel.addEventListener('change', applyPlatform);
  $('trusted').addEventListener('change', () => chrome.storage.local.set({ trustedPref: $('trusted').checked }));
  $('now').addEventListener('click', () => { $('start').value = toLocal(new Date()); });
  $('f').addEventListener('submit', e => { e.preventDefault(); startJob(false); });
  $('freezeOnly').addEventListener('click', () => startJob(true));
  $('stop').addEventListener('click', stopJob);
  $('stopCompact').addEventListener('click', stopJob);
  $('navigate').addEventListener('click', navigate);
  $('openWin').addEventListener('click', openWindow);
  $('winApply').addEventListener('click', () => winApply().catch(e => showErr(e.message)));
  $('winSave').addEventListener('click', () => winSave().catch(e => showErr(e.message)));
  $('winRepos').addEventListener('click', () => winRepos().catch(e => showErr(e.message)));
  $('winClose').addEventListener('click', () => winClose().catch(e => showErr(e.message)));
  $('mute').addEventListener('click', () => toggleMute().catch(e => showErr(e.message)));
  $('scan').addEventListener('click', scan);
  $('test').addEventListener('click', testTargets);
  $('inspStart').addEventListener('click', inspStart);
  $('inspStop').addEventListener('click', inspStop);
  $('inspClear').addEventListener('click', () => chrome.storage.local.set({ captures: [] }));
  $('inspSave').addEventListener('click', inspSave);
  $('chLoad').addEventListener('click', loadChannels);
  $('sf').addEventListener('submit', saveSettings);
  $('sTest').addEventListener('click', async () => { showErr('', 'sErr'); try { await call('testAlert'); $('sOk').textContent = 'Test alert sent — see the log above'; $('sOk').hidden = false; } catch (e) { showErr(e.message, 'sErr'); } });
  $('sPre').addEventListener('click', async () => { showErr('', 'sErr'); try { await call('precheckNow'); } catch (e) { showErr(e.message, 'sErr'); } });
  $('sCheck').addEventListener('click', async () => {
    $('sUpdOut').textContent = 'Checking…';
    try { const r = await call('checkUpdate'); $('sUpdOut').textContent = !r.checked ? 'No version file set' : r.newer ? `New version ${r.remote} available` : `Up to date (${r.local})`; await refresh(); }
    catch (e) { $('sUpdOut').textContent = `Check failed: ${e.message}`; }
  });
  $('sExport').addEventListener('click', async () => {
    const { history = [] } = await chrome.storage.local.get('history');
    if (!history.length) { $('sHistOut').textContent = 'Log is empty'; return; }
    const ts = t => { const d = new Date(t); return `${pad(d.getDate())}-${pad(d.getMonth() + 1)} ${hms(t)}`; };
    const txt = history.map(l => `[${ts(l.t)}] ${l.msg}`).join('\r\n') + '\r\n';
    const d = new Date();
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
    a.download = `ott-monitor-log-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`; a.click();
    $('sHistOut').textContent = `${history.length} lines exported`;
  });
  $('sChangelog').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('CHANGELOG.txt') }); });
  $('sClearHist').addEventListener('click', async () => { try { await call('clearHistory'); $('sHistOut').textContent = 'History cleared'; } catch (e) { $('sHistOut').textContent = e.message; } });
  $('updDownload').addEventListener('click', async () => chrome.tabs.create({ url: (await loadSettings()).downloadUrl }));
  $('ipRefresh').addEventListener('click', fetchIp);
  $('compact').addEventListener('click', () => setCompact(!document.body.classList.contains('compact')));
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => selectTab(b.dataset.tab)));

  chrome.storage.onChanged.addListener((ch) => { if (Object.keys(ch).every(k => k === 'history')) return; refresh(); });   // the log history is only for export
  setInterval(render, 1000);
  await loadSettings();
  await refresh();
  renderCaptures();
  muteLabel();
  fetchIp();
})();
