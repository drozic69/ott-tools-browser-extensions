'use strict';
/* OTT Monitor – service worker.
   All state lives in chrome.storage (the worker may be stopped at any time).
   Page-side clicking is done by content.js; this file schedules, validates,
   detects frozen video. */

const FREEZE_CHECK_MIN = 0.5;        // alarms minimum period = 30 s
const FREEZE_SETTLE_MS = 60_000;     // wait after a refresh before sampling again
const FREEZE_MIN_ADVANCE = 15;       // video must advance this many seconds per 30 s
const MAX_ZERO = 3;
const NOVID_ALERT_AFTER = 4;          // refreshes in a row without any <video> before an alert is sent
const LOG_MAX = 150;
const CRASH_PREFIXES = ['chrome-error://', 'edge://crashedtab', 'chrome://crashedtab', 'about:neterror'];
const SELECTOR_TYPES = ['xpath', 'css', 'id', 'class'];

// ───────────────────────── helpers ─────────────────────────
const clean = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, n);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad2 = n => String(n).padStart(2, '0');
const fmt = t => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
const hhmm = t => { const d = new Date(t); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const DEFAULT_SETTINGS = {
  notify: true, notifySticky: false, webhookUrl: '', mailTo: '',
  updateUrl: 'https://raw.githubusercontent.com/drozic69/ott-tools-browser-extensions/main/manifest.json',
  downloadUrl: 'https://github.com/drozic69/ott-tools-browser-extensions/archive/refs/heads/main.zip',
};
async function settings() {
  const { settings: s } = await chrome.storage.local.get('settings');
  // one-time move from the old GitHub address to the current default
  if (s && /tampltor13|exstenzion/.test((s.updateUrl || '') + (s.downloadUrl || ''))) {
    if (/tampltor13|exstenzion/.test(s.updateUrl || '')) s.updateUrl = DEFAULT_SETTINGS.updateUrl;
    if (/tampltor13|exstenzion/.test(s.downloadUrl || '')) s.downloadUrl = DEFAULT_SETTINGS.downloadUrl;
    await chrome.storage.local.set({ settings: s });
  }
  return { ...DEFAULT_SETTINGS, ...(s || {}) };
}

// ── alerts: desktop notification + optional webhook (e.g. Google Apps Script that sends the e-mail) ──
function alertHtml(title, rows) {
  const tr = rows.map(([k, v], i) => `<tr style="background:${i % 2 ? '#ffffff' : '#ebebeb'};"><td style="padding:10px 14px;border-left:4px solid #c0392b;font-size:13px;color:#555;width:170px;vertical-align:top;">${esc(k)}</td><td style="padding:10px 14px;font-size:14px;color:#111;word-break:break-all;">${esc(v)}</td></tr>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:32px 0;"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;">
<tr><td style="background:#c0392b;padding:24px 32px;"><span style="font-size:22px;font-weight:bold;color:#fff;">${esc(title)}</span></td></tr>
<tr><td style="padding:28px 32px 24px 32px;"><table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${tr}</table></td></tr>
<tr><td style="padding:20px 32px;border-top:1px solid #eee;"><p style="margin:0;font-size:12px;color:#aaa;">OTT Monitor (browser extension)</p></td></tr>
</table></td></tr></table></body></html>`;
}
function untilStr(startAt) {
  const s = Math.max(0, Math.round((startAt - Date.now()) / 1000));
  return `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`;
}
async function sendAlert(title, rows, job) {
  const s = await settings();
  let name = '?';
  if (job) { const p = (await platforms()).find(x => x.id === job.platformId); if (p) name = p.name; }
  const all = [['Platform', name], ['Check time', fmt(Date.now())],
    ...(job ? [['Monitoring start', fmt(job.startAt)], ['Until live', untilStr(job.startAt)]] : []), ...rows];
  if (s.notify) {
    try {
      await chrome.notifications.create('', {
        type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: !!s.notifySticky,
        title: `OTT Monitor — ${title}`, message: `${name}: ${rows.map(r => `${r[0]}: ${r[1]}`).join(' | ')}`.slice(0, 300),
      });
    } catch { /* notifications blocked by the OS – ignore */ }
  }
  if (s.webhookUrl) {
    try {
      const r = await fetch(s.webhookUrl, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ to: s.mailTo, subject: `AC - ${title} - ${name}`, html: alertHtml(title, all), text: all.map(([k, v]) => `${k}: ${v}`).join('\n') }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await log(`✉ alert sent: ${title}`, 'ok');
    } catch (e) { await log(`✉ alert failed: ${e.message}`, 'error'); }
  }
}

let platformsCache = null;
async function platforms() {
  if (!platformsCache) {
    const r = await fetch(chrome.runtime.getURL('platforms.json'));
    const bundled = await r.json();
    platformsCache = bundled.platforms;
    // a newer platforms.json downloaded from GitHub (see syncPlatforms) replaces the bundled one
    try {
      const { remotePlatforms: rp } = await chrome.storage.local.get('remotePlatforms');
      if (rp && validPlatforms(rp.data) && Number(rp.data.version) > Number(bundled.version || 0)) platformsCache = rp.data.platforms;
    } catch { /* keep bundled */ }
  }
  return platformsCache;
}

// Data only (selectors, timings) — never code. Reject anything that does not look like our platforms.json.
function validPlatforms(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.platforms) || !d.platforms.length || d.platforms.length > 120) return false;
  const ids = new Set();
  return d.platforms.every(p => p && typeof p === 'object'
    && typeof p.id === 'string' && /^[a-z0-9-]{1,40}$/.test(p.id) && !ids.has(p.id) && ids.add(p.id)
    && typeof p.name === 'string' && p.name.length < 80
    && typeof p.url === 'string' && /^https:\/\//.test(p.url)
    && Array.isArray(p.origins) && p.origins.every(o => typeof o === 'string' && /^https:\/\//.test(o))
    && Array.isArray(p.targets) && p.targets.every(t => typeof t === 'string' && t.length < 500));
}

async function syncPlatforms() {
  const s = await settings();
  if (!s.updateUrl) return;
  const url = s.updateUrl.replace(/[^/]*$/, 'platforms.json');
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) return;
  const txt = await res.text();
  if (txt.length > 1_000_000) return;
  const d = JSON.parse(txt);
  if (!validPlatforms(d)) { await log('Platform rules on GitHub look invalid — ignored', 'warn'); return; }
  const bundled = await (await fetch(chrome.runtime.getURL('platforms.json'))).json();
  const { remotePlatforms: cur } = await chrome.storage.local.get('remotePlatforms');
  const have = Math.max(Number(bundled.version || 0), Number(cur && cur.data && cur.data.version || 0));
  if (Number(d.version) > have) {
    await chrome.storage.local.set({ remotePlatforms: { data: d, fetchedAt: Date.now() } });
    platformsCache = null;
    await log(`Platform rules updated from GitHub (v${have} → v${d.version})`, 'ok');
  }
}

// Files replaced on disk by update_extension.ps1: when the manifest on disk is newer than the running version, reload (only when idle).
async function reloadIfDiskNewer() {
  const running = chrome.runtime.getManifest().version;
  const disk = await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json();
  if (cmpVer(String(disk.version || ''), running) <= 0) return false;
  const job = await getJob();
  if (job && ACTIVE.includes(job.phase)) { await log(`Version ${disk.version} is on disk — will reload when the current job ends`, 'info'); return false; }
  await log(`Reloading extension ${running} → ${disk.version}`, 'ok');
  chrome.runtime.reload();
  return true;
}
async function ruleFor(job) {
  const p = (await platforms()).find(x => x.id === job.platformId);
  return p ? { ...p, selectorType: job.selectorType, targets: job.targets } : null;
}

const getJob = async () => (await chrome.storage.local.get('job')).job || null;
const setJob = job => chrome.storage.local.set({ job });
async function patchJob(patch) {
  const j = await getJob();
  if (!j) return null;
  Object.assign(j, patch);
  await setJob(j);
  return j;
}

// Persistent history (survives browser restarts and new jobs; the popup shows only the current job, "Export log" saves this one).
const HIST_MAX = 4000;
let hist = null, histTimer = null;
async function histPush(entry) {
  if (!hist) hist = (await chrome.storage.local.get('history')).history || [];
  hist.push(entry);
  if (hist.length > HIST_MAX) hist.splice(0, hist.length - HIST_MAX);
  // write at most once every 5 s (a slow PC should not rewrite the whole list for every log line)
  if (!histTimer) histTimer = setTimeout(async () => { histTimer = null; try { await chrome.storage.local.set({ history: hist }); } catch { /* ignore */ } }, 5000);
}

let logQ = Promise.resolve();
function log(msg, level = 'info') {
  logQ = logQ.then(async () => {
    const entry = { t: Date.now(), level, msg: clean(msg) };
    const { log: l = [] } = await chrome.storage.session.get('log');
    l.push(entry);
    if (l.length > LOG_MAX) l.splice(0, l.length - LOG_MAX);
    await chrome.storage.session.set({ log: l });
    await histPush(entry).catch(() => {});
  }).catch(() => {});
  return logQ;
}

const originMatches = (pattern, url) => {            // 'https://*.example.com/*'
  const m = /^https:\/\/\*\.([a-z0-9.-]+)\/\*$/.exec(pattern);
  if (!m || url.protocol !== 'https:') return false;
  return url.hostname === m[1] || url.hostname.endsWith('.' + m[1]);
};

// ───────────────────────── validation ─────────────────────────
function int(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

async function validate(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Bad request');
  const p = (await platforms()).find(x => x.id === raw.platformId);
  if (!p) throw new Error('Unknown platform');

  const tabId = int(raw.tabId, 0, 2 ** 31 - 1, 'Tab');
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error('Tab not found');
  let url;
  try { url = new URL(tab.url || ''); } catch { throw new Error('Tab has no readable address'); }
  if (!p.origins.some(o => originMatches(o, url)))
    throw new Error(`The selected tab is not on ${p.name}'s site. Open the platform page first.`);
  if (!(await chrome.permissions.contains({ origins: p.origins })))
    throw new Error('Site access was not granted for this platform');

  const now = Date.now();
  let startAt = Number(raw.startAt);
  if (!Number.isFinite(startAt) || startAt > now + 30 * 864e5) throw new Error('Start time is invalid or more than 30 days away');
  if (startAt < now) startAt = now;
  let endAt = raw.endAt == null ? null : Number(raw.endAt);
  if (endAt !== null && (!Number.isFinite(endAt) || endAt <= startAt || endAt > startAt + 7 * 864e5))
    throw new Error('End must be after start and within 7 days');

  const selectorType = raw.selectorType == null || raw.selectorType === '' ? p.selectorType : raw.selectorType;
  if (!SELECTOR_TYPES.includes(selectorType)) throw new Error('Unknown selector type');
  let targets = p.targets;
  if (Array.isArray(raw.targets) && raw.targets.length) {
    if (raw.targets.length > 10) throw new Error('At most 10 selectors');
    targets = raw.targets.map(t => {
      if (typeof t !== 'string') throw new Error('Selectors must be text');
      const s = t.replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (!s || s.length > 300) throw new Error('Each selector must be 1–300 characters');
      return s;
    });
  }
  if (!targets.length && !p.videoDetect) throw new Error(`${p.name} has no built-in selector — add one under Advanced`);

  // trusted clicks need the "debugger" API; if the browser has not granted it (old manifest still
  // loaded, policy …) fall back to normal clicks instead of refusing to start
  let trusted = !!raw.trusted;
  if (trusted && !chrome.debugger) {
    trusted = false;
    await log('⚠ Trusted clicks unavailable ("debugger" permission missing) — using normal clicks. Reload the extension in edge://extensions.', 'warn');
  }

  let freezeEndAt;
  if (raw.freezeEnd != null && raw.freezeEnd !== '') {
    freezeEndAt = Number(raw.freezeEnd);
    if (!Number.isFinite(freezeEndAt) || freezeEndAt <= now || freezeEndAt > now + 7 * 864e5)
      throw new Error('Freeze end must be in the future and within 7 days');
  }

  return {
    v: 1, tabId, platformId: p.id, startAt, endAt, selectorType, targets,
    refreshSec: int(raw.refreshSec, 5, 3600, 'Refresh interval'),
    loadWait: int(raw.loadWait, 0, 180, 'Page-load wait'),
    clickDelay: int(raw.clickDelay, 0, 60, 'Click delay'),
    keyword: clean(raw.keyword, 80).trim(),
    freeze: !!raw.freeze, trusted,
    phase: 'waiting', lastActivity: now, freezeEndAt,
    fz: { prev: null, zero: 0, zeroRecov: 0, hold: 0, helpers: false },
  };
}

// ───────────────────────── alarms ─────────────────────────
const ACTIVE = ['waiting', 'monitoring', 'postclick', 'freeze'];
async function ensureAlarms(job) {
  if (!job || !ACTIVE.includes(job.phase)) return;
  if (!(await chrome.alarms.get('watch'))) chrome.alarms.create('watch', { periodInMinutes: 0.5 });
  if (job.phase === 'waiting') chrome.alarms.create('start', { when: Math.max(job.startAt, Date.now() + 500) });
  if (job.phase === 'freeze' && !(await chrome.alarms.get('freeze')))
    chrome.alarms.create('freeze', { periodInMinutes: FREEZE_CHECK_MIN });
  if (job.phase === 'waiting' && job.precheckAt && job.precheckAt > Date.now() && !(await chrome.alarms.get('precheck')))
    chrome.alarms.create('precheck', { when: job.precheckAt });
}
const clearAlarms = () => Promise.all(['start', 'watch', 'freeze', 'precheck'].map(n => chrome.alarms.clear(n)));

// pre-check time, same rule as the Python tool:
// start 00:00–04:59 → 23:00 the evening before; otherwise 2 h before start
function precheckTime(startAt) {
  const s = new Date(startAt);
  if (s.getHours() < 5) {
    const d = new Date(s); d.setDate(d.getDate() - 1); d.setHours(23, 0, 0, 0);
    return { at: d.getTime(), label: '23:00 (night check, evening before)' };
  }
  const at = startAt - 2 * 3600_000;
  return { at, label: `${hhmm(at)} (2h before start)` };
}

// ───────────────────────── job lifecycle ─────────────────────────
async function tabInfo(tabId) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  return t ? { url: t.url || '', title: t.title || '' } : { url: '(tab gone)', title: '' };
}

const MISS_ALERT_AFTER = 5;                              // consecutive failed cycles before an alert
async function noteMiss(job, what) {
  const j = (await getJob()) || job;
  const misses = (j.misses || 0) + 1;
  const now = Date.now();
  const patch = { misses };
  if (misses >= MISS_ALERT_AFTER && (!j.lastMissAlert || now - j.lastMissAlert > 30 * 60_000)) {
    patch.lastMissAlert = now;
    const ti = await tabInfo(j.tabId);
    await log(`⛔ ${misses} failed cycles in a row (${what}). Tab: ${ti.title || '?'} — ${ti.url}`, 'error');
    await sendAlert('Stream not starting', [['Problem', `${misses} failed cycles in a row: ${what}`], ['Tab', `${ti.title || '?'} — ${ti.url}`]], j);
  }
  await patchJob(patch);
}

async function startJob(raw) {
  const job = await validate(raw);                      // validate first: a bad request must not kill a running job
  const old = await getJob();
  if (old && ACTIVE.includes(old.phase)) await finish(old, 'Replaced by a new job', 'warn', 'stopped');
  await chrome.storage.session.set({ log: [] });
  const p = await ruleFor(job);
  if (raw && raw.freezeOnly) {                          // video already playing → straight to freeze detection
    const ti1 = await tabInfo(job.tabId);
    Object.assign(job, { freeze: true, startAt: Date.now(), pageUrl: ti1.url, misses: 0 });
    await setJob(job);
    await log(`Monitoring tab: ${ti1.title || '?'} — ${ti1.url}`, 'info');
    await log(`Freeze detection only — ${p.name}`, 'head');
    if (!(await chrome.alarms.get('watch'))) chrome.alarms.create('watch', { periodInMinutes: 0.5 });
    await onSuccess(job);
    return;
  }
  const ti0 = await tabInfo(job.tabId);
  job.pageUrl = ti0.url; job.misses = 0;
  await log(`Monitoring tab: ${ti0.title || '?'} — ${ti0.url}`, 'info');
  const pc = precheckTime(job.startAt);
  if (pc.at > Date.now() + 5000) job.precheckAt = pc.at;
  await setJob(job);
  await log(`Scheduled ${p.name}: start ${new Date(job.startAt).toLocaleString()}${job.endAt ? ' → ' + new Date(job.endAt).toLocaleString() : ''}`, 'head');
  if (job.precheckAt) await log(`🔍 Pre-check scheduled at ${pc.label}`);
  await ensureAlarms(job);
  if (job.startAt <= Date.now() + 1000) await beginMonitoring();
}

async function beginMonitoring() {
  const job = await getJob();
  if (!job || job.phase !== 'waiting') return;
  const rule = await ruleFor(job);
  job.phase = 'monitoring'; job.lastActivity = Date.now();
  await setJob(job);
  await log('── monitoring started ──', 'head');
  if (rule.refreshFirst) await chrome.tabs.reload(job.tabId).catch(() => {});
  else await inject(job.tabId);
}

async function finish(job, msg, level = 'info', phase = 'done') {
  job.phase = phase;
  await setJob(job);
  await clearAlarms();
  await log(msg, level);
  if (phase === 'stopped' && level === 'error') await sendAlert('Monitoring stopped', [['Reason', msg]], job);
}

// ───────────────────────── pre-check (browser tab, VPN country, page health) ─────────────────────────
async function waitComplete(tabId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return false;
    if (t.status === 'complete') return true;
    await sleep(500);
  }
  return false;
}

async function runPrecheck(manual = false) {
  const job = await getJob();
  if (!job || !ACTIVE.includes(job.phase)) { if (manual) throw new Error('No active job — press Start first'); return; }
  if (!manual && job.phase !== 'waiting') return;
  const rule = await ruleFor(job);
  await log(manual ? '🔍 Running pre-check now…' : '🔍 Running pre-check…', 'head');

  // 1) browser / tab alive
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  let alive = false;
  if (tab) {
    try { const r = await chrome.scripting.executeScript({ target: { tabId: job.tabId }, func: () => 1 }); alive = !!(r && r[0] && r[0].result === 1); }
    catch { alive = false; }
  }
  if (!alive) {
    const err = tab ? 'Monitored tab is not responding' : 'Monitored tab was closed';
    await log(`🔴 Browser FAILED — ${err}`, 'error');
    await sendAlert('Browser Disconnected', [['Error', err]], job);
    return;
  }
  await log('✅ Browser OK — tab is connected.', 'ok');

  // 2) IP / VPN country (the request goes through the browser, so it reflects the VPN extension)
  try {
    const d = await (await fetch('https://ipinfo.io/json', { cache: 'no-store' })).json();
    await log(`✅ VPN OK — browser IP: ${d.ip} | ${d.city}, ${d.country}`, 'ok');
    if (rule.vpnCountry) {
      if (String(d.country || '').toUpperCase() !== rule.vpnCountry.toUpperCase()) {
        await log(`🔴 VPN WRONG COUNTRY — expected ${rule.vpnCountry}, got ${d.country} (IP: ${d.ip} | ${d.city})`, 'error');
        await sendAlert('VPN Wrong Country', [['Required country', rule.vpnCountry], ['Browser IP', `${d.ip} | ${d.city}, ${d.country}`], ['Provider', d.org || '?']], job);
      } else await log(`✅ VPN country OK — ${d.country} matches required ${rule.vpnCountry}`, 'ok');
    }
  } catch (e) { await log(`⚠ VPN check failed: ${e.message}`, 'warn'); }

  if (manual) return;                                   // like the Python "pre-check now": no page refresh

  // 3) page health: refresh the event page and look for error phrases
  await log('🔍 Page health check — refreshing event page…');
  await chrome.tabs.reload(job.tabId).catch(() => {});
  await waitComplete(job.tabId, 20000); await sleep(4000);
  try {
    const r = await chrome.scripting.executeScript({ target: { tabId: job.tabId }, func: () => (document.body ? (document.body.innerText || document.body.textContent || '') : '').toLowerCase() });
    const text = (r && r[0] && r[0].result) || '';
    const hit = ['sorry', "couldn't find", 'page not found', '404'].find(p => text.includes(p));
    if (hit) {
      const t2 = await chrome.tabs.get(job.tabId).catch(() => null);
      await log(`🔴 Page health FAILED — '${hit}' detected on page`, 'error');
      await sendAlert('Event Page Error', [['Detected', hit], ['URL', (t2 && t2.url) || '?']], job);
    } else await log('✅ Page health OK — event page loaded without errors.', 'ok');
  } catch (e) { await log(`⚠ Page health check failed: ${e.message}`, 'warn'); }
}

// ───────────────────────── update check (GitHub) ─────────────────────────
const cmpVer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
};
async function checkUpdate() {
  const s = await settings();
  if (!s.updateUrl) return { checked: false };
  try { if (await reloadIfDiskNewer()) return { checked: true, reloading: true }; } catch { /* ignore */ }
  try { await syncPlatforms(); } catch { /* offline / blocked: keep what we have */ }
  const local = chrome.runtime.getManifest().version;
  const m = await (await fetch(s.updateUrl, { cache: 'no-store' })).json();
  const remote = String(m.version || '');
  if (remote && cmpVer(remote, local) > 0) {
    const { update } = await chrome.storage.local.get('update');
    await chrome.storage.local.set({ update: { version: remote } });
    await chrome.action.setBadgeText({ text: 'NEW' });
    await chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
    if (!update || update.version !== remote) {
      try { await chrome.notifications.create('update', { type: 'basic', iconUrl: 'icons/icon128.png', title: 'OTT Monitor — update available', message: `Version ${remote} is available (you have ${local}). Open the extension to download it.` }); } catch { /* ignore */ }
    }
    return { checked: true, remote, local, newer: true };
  }
  await chrome.storage.local.remove('update');
  await chrome.action.setBadgeText({ text: '' });
  return { checked: true, remote, local, newer: false };
}

// ───────────────────────── inspector captures ─────────────────────────
async function saveCapture(info) {
  if (!info || typeof info !== 'object') throw new Error('Bad capture');
  const str = (v, n) => clean(v, n);
  const c = {
    t: Date.now(), tag: str(info.tag, 30), id: str(info.id, 200), cls: str(info.cls, 300), href: str(info.href, 300),
    text: str(info.text, 160), aria: str(info.aria, 160), url: str(info.url, 300),
    data: Object.fromEntries(Object.entries(info.data || {}).slice(0, 15).map(([k, v]) => [str(k, 60), str(v, 200)])),
    xpaths: (Array.isArray(info.xpaths) ? info.xpaths : []).slice(0, 6).map(x => str(x, 300)),
    outer: str(info.outer, 800),
  };
  const { captures = [] } = await chrome.storage.local.get('captures');
  captures.push(c);
  if (captures.length > 50) captures.splice(0, captures.length - 50);
  await chrome.storage.local.set({ captures });
  return {};
}

async function stopJob() {
  const job = await getJob();
  if (job && ACTIVE.includes(job.phase)) await finish(job, 'Stopped by user', 'warn', 'stopped');
}

async function withDebugger(tabId, fn) {
  if (!chrome.debugger) throw new Error('debugger permission missing');
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try { await fn(target); }
  finally { await chrome.debugger.detach(target).catch(() => {}); }
}

async function inject(tabId) {
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }); }
  catch (e) {
    await log(`Could not inject into tab: ${e.message}`, 'error');
    const j = await getJob();
    if (j && j.tabId === tabId && ACTIVE.includes(j.phase)) {
      await noteMiss(j, 'page could not be used: ' + e.message);
      if (/error page|was removed/i.test(e.message) && j.pageUrl && /^https:/.test(j.pageUrl))
        await chrome.tabs.update(tabId, { url: j.pageUrl }).catch(() => {});      // error page → open the stream page again
    }
  }
}

async function onSuccess(job) {
  job.misses = 0;
  const rule = await ruleFor(job);
  if (job.freeze) {
    const fe = job.freezeEndAt !== undefined ? job.freezeEndAt : (rule.freeze.noEnd ? null : Date.now() + 6 * 3600_000);   // 6 h counted from when playback started (not from the planned start)
    Object.assign(job, { phase: 'freeze', freezeEndAt: fe, fz: { prev: null, zero: 0, zeroRecov: 0, hold: Date.now() + FREEZE_SETTLE_MS, helpers: false } });
    await setJob(job);
    chrome.alarms.create('freeze', { periodInMinutes: FREEZE_CHECK_MIN });
    await log('▶ Playback started — freeze detection begins in 60 s', 'ok');
  } else {
    await finish(job, '▶ Playback started — done', 'ok');
  }
}

// ───────────────────────── freeze detection ─────────────────────────
// These two run inside the page (all frames) – they must be self-contained.
function pageProbe(shadowHost) {
  const vs = [...document.querySelectorAll('video')];
  if (shadowHost) {
    const h = document.querySelector(shadowHost);
    const v = h && h.shadowRoot && h.shadowRoot.querySelector('video');
    if (v) vs.unshift(v);
  }
  if (!vs.length) return null;
  const v = vs.find(x => !x.paused && x.readyState > 0) || vs[vs.length - 1];
  return v.currentTime;
}
async function pageHelpers(sel) {
  const xp = s => { try { return document.evaluate(s, document, null, 9, null).singleNodeValue; } catch { return null; } };
  const shown = e => e && e.getClientRects().length > 0;
  const tryClick = e => { if (shown(e)) { e.click(); return true; } return false; };
  const out = [];
  const join = document.getElementById('joinLive');
  if (join && tryClick(join)) out.push('joinLive');
  if (sel.profile) { const e = xp(sel.profile); if (e && tryClick(e)) { out.push('profile'); await new Promise(r => setTimeout(r, 3000)); } }
  if (sel.live) { const e = xp(sel.live); if (e && tryClick(e)) out.push('live'); }
  if (sel.unmute) { const e = xp(sel.unmute); if (e && tryClick(e)) out.push('unmute'); }
  return out;
}

// v0.3.17: Prime Video "Live Content Information" dialog (Close player / Continue) covers the stream → click Continue.
// Runs inside the page (all frames) – self-contained.
function pageDismiss() {
  const body = (document.body && document.body.innerText) || '';
  if (!/Live Content Information/i.test(body)) return '';
  const vis = e => e && e.getClientRects().length > 0;
  const out = [];
  try {
    const lab = [...document.querySelectorAll('label,span,div,p')].filter(e => vis(e) && /^\s*don.t show this message again\s*$/i.test(e.textContent || '')).pop();
    if (lab && !window.__ottNoShow) {
      const inp = (lab.matches('label') && lab.querySelector('input[type=checkbox]')) || (lab.parentElement && lab.parentElement.querySelector('input[type=checkbox]'));
      if (!inp || !inp.checked) { lab.click(); out.push("'Don't show again'"); }
      window.__ottNoShow = true;
    }
  } catch { /* ignore */ }
  const btn = [...document.querySelectorAll('button,[role=button]')].find(x => vis(x) && /^\s*continue\s*$/i.test(x.textContent || ''));
  if (btn) { btn.click(); out.push('Continue'); }
  return out.join(' + ');
}
// ── v0.3.20: look for the "Join live" / "Play" button every few seconds after a refresh instead of waiting a fixed time ──
function pageLivePoint(sel) {                              // runs in the page: centre of the live/play button, or null
  try {
    const e = document.evaluate(sel, document, null, 9, null).singleNodeValue;
    if (!e || e.getClientRects().length === 0) return null;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) { e.scrollIntoView({ block: 'center', inline: 'center' }); return null; }   // next poll sees it in view
    return { x, y };
  } catch { return null; }
}
async function trustedClickAt(tabId, x, y) {
  await withDebugger(tabId, async target => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent',
        { type, x, y, modifiers: 0, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
  });
}
const settleMs = rule => (rule && rule.freeze && Number(rule.freeze.settleSec) > 0 ? Number(rule.freeze.settleSec) * 1000 : FREEZE_SETTLE_MS);
const POLL_MS = 3000;
// Only for rules that have a button to press after the refresh (DAZN joinLive, or freeze.liveTrusted). Returns true when it clicked.
async function quickActions(job, rule, maxMs) {
  const f = rule.freeze || {};
  if (!f.extras || !(rule.joinLive || (f.liveTrusted && f.liveSelector))) return false;   // v0.3.20: only platforms that ask for it (freeze.extras) – Sky Sports+
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    await sleep(POLL_MS);
    const cur = await getJob();
    if (!cur || cur.phase !== 'freeze' || cur.tabId !== job.tabId) return false;      // stopped / replaced meanwhile
    try {
      const did = [];
      if (f.liveTrusted && f.liveSelector) {
        const res = await chrome.scripting.executeScript({ target: { tabId: job.tabId }, func: pageLivePoint, args: [f.liveSelector] });
        const pt = res && res[0] && res[0].result;
        if (pt) {
          if (cur.trusted) { await trustedClickAt(job.tabId, pt.x, pt.y); did.push('play button (trusted click)'); }
          else {
            const r2 = await chrome.scripting.executeScript({ target: { tabId: job.tabId }, func: pageHelpers, args: [{ profile: '', live: f.liveSelector, unmute: '' }] });
            if (r2.some(r => (r.result || []).includes('live'))) did.push('play button');
          }
        }
      } else {
        const r2 = await chrome.scripting.executeScript({ target: { tabId: job.tabId, allFrames: true }, func: pageHelpers, args: [{ profile: '', live: '', unmute: '' }] });
        if (r2.some(r => (r.result || []).includes('joinLive'))) did.push('Join live');
      }
      if (did.length) {
        const secs = Math.round((Date.now() - t0) / 1000);
        await log(`  ▶ ${did.join(', ')} appeared ${secs} s after the refresh and was clicked`, 'ok');
        const j2 = (await getJob()) || cur;
        if (j2.fz) { j2.fz.helpers = false; j2.fz.hold = Date.now() + 25_000; await setJob(j2); }   // give the player ~25 s to start before sampling
        return true;
      }
    } catch { /* page still loading – try again */ }
  }
  return false;
}

// ── v0.3.20: write VPN / IP changes into the log while the stream is monitored (no extra alerts unless the country is wrong) ──
const IP_EVERY_MS = 10 * 60_000;
async function ipWatch(job, rule) {
  if (!(rule.freeze && rule.freeze.extras)) return;     // only platforms that ask for it (Sky Sports+)
  const fz = job.fz, now = Date.now();
  if (fz.ipAt && now - fz.ipAt < IP_EVERY_MS) return;
  fz.ipAt = now;
  let d = null;
  try { d = await (await fetch('https://ipinfo.io/json', { cache: 'no-store', signal: AbortSignal.timeout(10_000) })).json(); } catch { /* handled below */ }
  if (!d || !d.ip) {
    fz.ipFail = (fz.ipFail || 0) + 1;
    if (fz.ipFail === 2) await log('🌐 IP check failed twice in a row — the VPN/proxy or the network may be down', 'warn');
  } else {
    const key = `${d.ip}|${d.country}`;
    if (fz.ipFail >= 2) await log(`🌐 IP check works again — ${d.ip} | ${d.city}, ${d.country}`, 'ok');
    fz.ipFail = 0;
    if (fz.ipKey === undefined) await log(`🌐 Browser IP: ${d.ip} | ${d.city}, ${d.country} (checked every 10 min, only changes are logged)`);
    else if (key !== fz.ipKey) await log(`🌐 IP/VPN CHANGED: ${fz.ipKey.replace('|', ' / ')} → ${d.ip} | ${d.city}, ${d.country}`, 'warn');
    fz.ipKey = key;
    if (rule.vpnCountry && String(d.country || '').toUpperCase() !== rule.vpnCountry.toUpperCase()) {
      await log(`🔴 VPN WRONG COUNTRY — expected ${rule.vpnCountry}, got ${d.country} (IP: ${d.ip})`, 'error');
      if (!fz.ipAlertAt || now - fz.ipAlertAt > 30 * 60_000) {
        fz.ipAlertAt = now;
        await sendAlert('VPN Wrong Country', [['Required country', rule.vpnCountry], ['Browser IP', `${d.ip} | ${d.city}, ${d.country}`], ['When', 'during monitoring']], job);
      }
    }
  }
  await setJob(job);
}

// v0.3.20 (Sky Sports+): after a refresh the player autoplays and keeps its overlay (title card, big pause button, controls) because the mouse never
// touched it. Move the mouse over the player and then away from it so the player hides its controls.
function pageVideoSpot() {                                  // runs in the page
  const v = document.querySelector('video');
  if (!v) return null;
  const r = v.getBoundingClientRect();
  if (r.width < 20 || r.height < 20) return null;
  const cl = (n, a, b) => Math.min(b, Math.max(a, n));
  return { cx: Math.round(cl(r.left + r.width / 2, 2, innerWidth - 2)), cy: Math.round(cl(r.top + r.height / 2, 2, innerHeight - 2)),
           ax: Math.round(cl(r.left + 20, 2, innerWidth - 2)), ay: Math.round(r.top > 40 ? r.top - 25 : 3) };
}
function pageErrorShown(sel) {                              // runs in the page: is a (visible) player error message on the page?
  try {
    const r = document.evaluate(sel, document, null, 7, null);
    for (let i = 0; i < r.snapshotLength; i++) { const e = r.snapshotItem(i); if (e && e.getClientRects().length > 0) return true; }
  } catch { /* bad selector */ }
  return false;
}
async function playerError(job, rule) {
  const f = rule.freeze || {};
  if (!f.extras || !f.errorSelector) return false;
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: job.tabId, allFrames: true }, func: pageErrorShown, args: [f.errorSelector] });
    return res.some(r => r.result === true);
  } catch { return false; }
}
async function parkMouse(job, rule) {
  if (!rule.wakeControls || !job.trusted) return;
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: job.tabId }, func: pageVideoSpot });
    const sp = res && res[0] && res[0].result;
    if (!sp) return;
    await withDebugger(job.tabId, async target => {
      const mv = (x, y) => chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      await mv(sp.cx, sp.cy); await sleep(800); await mv(sp.ax, sp.ay);
    });
    await log('  ▶ mouse moved over the player and away (the player hides its controls)', 'ok');
  } catch { /* not important – the video itself is fine */ }
}

async function dismissNotice(job, rule) {
  if (!rule || !rule.dismissNotice) return;
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: job.tabId, allFrames: true }, func: pageDismiss });
    const did = res.map(r => r.result).filter(Boolean)[0];
    if (did) await log(`  ▶ closed the "Live Content Information" dialog (${did})`, 'ok');
  } catch { /* page not ready */ }
}

async function probe(tabId, shadowHost) {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageProbe, args: [shadowHost || ''] });
    const hit = res.map(r => r.result).find(v => typeof v === 'number' && Number.isFinite(v));
    return hit === undefined ? null : hit;
  } catch { return null; }
}

async function recover(job, rule) {
  job.fz.prev = null;
  if (rule.freeze.recovery === 'remonitor') {
    Object.assign(job, { phase: 'monitoring', startAt: Date.now(), endAt: null, lastActivity: Date.now() });
    await setJob(job);
    await log('Restarting click monitoring to recover playback…', 'warn');
  } else {
    const settle = settleMs(rule);
    job.fz.hold = Date.now() + settle; job.fz.helpers = true;
    await setJob(job);
    await log(`↺ Refreshed — waiting ${Math.round(settle / 1000)} s for the video to reload`, 'warn');
    await chrome.tabs.reload(job.tabId).catch(() => {});
    await quickActions(job, rule, settle);              // clicks Join live / Play as soon as it shows up (needs a rule with that button)
    return;
  }
  await chrome.tabs.reload(job.tabId).catch(() => {});
}

// v0.3.4: never give up before the freeze end time – pause 2 min, alert (max every 30 min), recover again
const GIVE_UP_PAUSE_MS = 120_000;
async function neverGiveUp(job, rule, reason) {
  await log(`⛔ ${reason}. NOT giving up — retrying in ${GIVE_UP_PAUSE_MS / 1000} s (until the freeze end time).`, 'error');
  const now = Date.now();
  if (!job.lastFreezeAlert || now - job.lastFreezeAlert > 30 * 60_000) {
    job.lastFreezeAlert = now;
    await sendAlert('Stream keeps failing', [['Problem', reason], ['Action', 'Retrying every few minutes until the freeze end time']], job);
  }
  job.fz.prev = null;
  job.fz.hold = now + GIVE_UP_PAUSE_MS;
  job.fz.pendingRecover = true;
  await setJob(job);
}

async function freezeTick() {
  const job = await getJob();
  if (!job || job.phase !== 'freeze') return;
  const rule = await ruleFor(job), fz = job.fz;
  if (job.freezeEndAt && Date.now() >= job.freezeEndAt) return finish(job, 'Freeze detection: end time reached');
  await ipWatch(job, rule).catch(() => {});
  if (Date.now() < fz.hold) return;
  if (fz.pendingRecover) { fz.pendingRecover = false; await setJob(job); return recover(job, rule); }

  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (!tab) return finish(job, 'Tab closed — freeze detection stopped', 'error', 'stopped');

  if (fz.helpers) {
    fz.helpers = false;
    const f = rule.freeze;
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: job.tabId, allFrames: true }, func: pageHelpers,
        args: [{ profile: f.profileSelector || '', live: f.liveSelector || '', unmute: f.unmuteSelector || '' }],
      });
      const did = [...new Set(res.flatMap(r => r.result || []))];
      if (did.length) await log(`  ▶ post-refresh actions: ${did.join(', ')}`, 'ok');
    } catch { /* page not ready – the next tick will retry */ }
  }

  await dismissNotice(job, rule);

  if (CRASH_PREFIXES.some(p => (tab.url || '').startsWith(p))) {
    await log('⚠ Tab crashed — navigating back to the platform URL', 'warn');
    await chrome.tabs.update(job.tabId, { url: rule.url }).catch(() => {});
    fz.prev = null; fz.hold = Date.now() + FREEZE_SETTLE_MS; await setJob(job); return;
  }

  let t = await probe(job.tabId, rule.freeze.shadowHost);
  const errShown = await playerError(job, rule);        // Sky: "An error has occured. Please refresh the player" can sit on top of a video element that still reports time
  if (errShown) t = null;
  if (t === null) {
    const xt = !!(rule.freeze && rule.freeze.extras);   // counter + alert only for platforms that ask for it (Sky Sports+)
    fz.noVid = xt ? (fz.noVid || 0) + 1 : 0;
    await log(`⚠ ${errShown ? 'The player shows an error message' : 'No video element found'} — refreshing${fz.noVid >= 2 ? ` (${fz.noVid} in a row)` : ''}`, 'warn');
    if (xt && fz.noVid >= NOVID_ALERT_AFTER && (!fz.noVidAlertAt || Date.now() - fz.noVidAlertAt > 30 * 60_000)) {
      fz.noVidAlertAt = Date.now();
      const ti = await tabInfo(job.tabId);
      await log(`⛔ ${fz.noVid} refreshes in a row without a video — the page may be broken on the platform's side`, 'error');
      await sendAlert('Stream not recovering', [['Problem', `${fz.noVid} refreshes in a row and still no video on the page`], ['Tab', `${ti.title || '?'} — ${ti.url}`], ['Action', 'Still refreshing until the freeze end time']], job);
    }
    return recover(job, rule);
  }
  fz.noVid = 0;

  if (fz.prev === null) {
    if (t === 0) {
      if (++fz.zero >= MAX_ZERO) { fz.zero = 0; return neverGiveUp(job, rule, `currentTime stayed 0 for ${MAX_ZERO} checks — video is not playing`); }
      await setJob(job); await log(`⏳ video not started yet (${fz.zero}/${MAX_ZERO})`, 'warn'); return;
    }
    fz.zero = 0; fz.zeroRecov = 0; fz.prev = t; await setJob(job);
    await log(`▶ first sample: ${t.toFixed(1)} s`);
    await parkMouse(job, rule);
    return;
  }

  const delta = t - fz.prev;
  if (delta >= FREEZE_MIN_ADVANCE) {
    fz.prev = t; fz.zeroRecov = 0; await setJob(job);
    await log(`✓ video OK — ${t.toFixed(1)} s (+${delta.toFixed(1)})`, 'ok'); return;
  }
  if (t === 0) {
    if (++fz.zeroRecov >= MAX_ZERO) { fz.zeroRecov = 0; return neverGiveUp(job, rule, `currentTime still 0 after ${MAX_ZERO} recoveries — video unresponsive`); }
  } else fz.zeroRecov = 0;
  await log(`❄ FREEZE detected — ${t.toFixed(1)} s (+${delta.toFixed(1)}, expected ≥ ${FREEZE_MIN_ADVANCE})`, 'error');
  await recover(job, rule);
}

// ───────────────────────── watchdog & pre-check ─────────────────────────
async function watchdog() {
  const job = await getJob();
  if (!job || !ACTIVE.includes(job.phase)) return;
  const now = Date.now();
  if (job.phase === 'waiting') { if (now >= job.startAt) await beginMonitoring(); return; }
  if (job.phase === 'monitoring' && job.endAt && now > job.endAt) return finish(job, 'Schedule ended', 'ok');
  if (job.phase === 'monitoring' || job.phase === 'postclick') {
    const limit = (job.refreshSec + job.loadWait + 180) * 1000;   // a DAZN cycle also waits up to 45 s for the video
    if (now - job.lastActivity > limit) {
      const tiw = await tabInfo(job.tabId);
      if (tiw.url === '(tab gone)') return finish(job, 'The monitored tab no longer exists — stopped. Open the stream page and press Start again.', 'error', 'stopped');   // also sends an alert
      await log(`Watchdog: page stopped responding — reloading (${tiw.url})`, 'warn');
      await noteMiss(job, 'page stopped responding');
      await patchJob({ lastActivity: now });
      await chrome.tabs.reload(job.tabId).catch(() => {});
    }
  }
}

// ───────────────────────── events ─────────────────────────
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'start') beginMonitoring();
  else if (a.name === 'watch') watchdog();
  else if (a.name === 'freeze') freezeTick();
  else if (a.name === 'precheck') runPrecheck(false);
  else if (a.name === 'update') checkUpdate().catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'complete') return;
  const job = await getJob();
  if (!job || job.tabId !== tabId) return;
  if (job.phase === 'monitoring' || job.phase === 'postclick') {
    await patchJob({ lastActivity: Date.now() });
    await inject(tabId);
  }
});

chrome.tabs.onCreated.addListener(async tab => {
  const job = await getJob();
  if (job && job.phase === 'monitoring' && tab.openerTabId === job.tabId) await patchJob({ newTabId: tab.id });
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const job = await getJob();
  if (job && job.tabId === tabId && ACTIVE.includes(job.phase))
    await finish(job, 'The monitored tab was closed', 'error', 'stopped');
});

function ensureUpdateAlarm() {
  chrome.alarms.get('update').then(a => { if (!a || a.periodInMinutes !== 60) chrome.alarms.create('update', { delayInMinutes: 1, periodInMinutes: 60 }); });
}
chrome.runtime.onStartup.addListener(async () => { ensureUpdateAlarm(); ensureAlarms(await getJob()); });
chrome.runtime.onInstalled.addListener(async () => { await settings(); ensureUpdateAlarm(); ensureAlarms(await getJob()); });
getJob().then(ensureAlarms);

// ───────────────────────── messages ─────────────────────────
const fromPopup = s => s.id === chrome.runtime.id && !s.tab && (s.url || '').startsWith(chrome.runtime.getURL(''));

async function handlePopup(m) {
  switch (m.type) {
    case 'start': await startJob(m.job); return {};
    case 'stop': await stopJob(); return {};
    case 'precheckNow': await runPrecheck(true); return {};
    case 'clearHistory': { hist = []; if (histTimer) { clearTimeout(histTimer); histTimer = null; } await chrome.storage.local.set({ history: [] }); return {}; }
    case 'testAlert':
      await sendAlert('Test alert', [['Message', 'OTT Monitor alert configuration works.']], null);
      await log('✉ test alert triggered', 'ok');
      return {};
    case 'checkUpdate': return await checkUpdate();
    default: throw new Error('Unknown command');
  }
}

async function handleContent(m, sender) {
  const job = await getJob();
  if (!job || sender.tab.id !== job.tabId) throw new Error('Not the monitored tab');
  const rule = await ruleFor(job);
  switch (m.type) {
    case 'getConfig': return { job: { ...job, fz: undefined }, rule };
    case 'beat': await patchJob({ lastActivity: Date.now() }); return {};
    case 'miss': await noteMiss(job, 'video not playing'); return {};
    case 'dismissNotice': await dismissNotice(job, rule); return {};
    case 'log': await log(m.msg, ['ok', 'warn', 'error'].includes(m.level) ? m.level : 'info'); return {};
    case 'reload': if (job.phase === 'monitoring') { await patchJob({ lastActivity: Date.now() }); await chrome.tabs.reload(job.tabId); } return {};
    case 'end': if (job.phase === 'monitoring') await finish(job, 'Schedule ended', 'ok'); return {};
    case 'success': if (job.phase === 'monitoring' || job.phase === 'postclick') await onSuccess(job); return {};
    case 'navigate': {
      const u = new URL(String(m.url));                       // must stay on the platform's own site
      if (!rule.origins.some(o => originMatches(o, u))) throw new Error('Navigation blocked');
      await chrome.tabs.update(job.tabId, { url: u.href }); return {};
    }
    case 'switchToNewTab': {
      if (!job.newTabId) return { switched: false };
      const nt = await chrome.tabs.get(job.newTabId).catch(() => null);
      if (!nt || !rule.origins.some(o => { try { return originMatches(o, new URL(nt.url || nt.pendingUrl)); } catch { return false; } })) return { switched: false };
      Object.assign(job, { tabId: nt.id, phase: 'postclick', newTabId: undefined, lastActivity: Date.now() });
      await setJob(job);
      await chrome.tabs.update(nt.id, { active: true }).catch(() => {});
      await log('→ switched to the new tab', 'ok');
      if (nt.status === 'complete') await inject(nt.id);
      return { switched: true };
    }
    case 'trustedClick': {
      if (!job.trusted || sender.frameId !== 0) throw new Error('Trusted clicks are off');
      const x = int(m.x, 0, 10000, 'x'), y = int(m.y, 0, 10000, 'y');
      const modifiers = m.mods == null ? 0 : int(m.mods, 0, 15, 'modifiers');   // 2 = Ctrl (SPOTV JP)
      await withDebugger(job.tabId, async target => {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
          await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent',
            { type, x, y, modifiers, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
      });
      return { ok: true };
    }
    case 'trustedHover': {                                  // move the mouse away from the player so its controls hide
      if (!job.trusted || sender.frameId !== 0) throw new Error('Trusted clicks are off');
      const x = int(m.x, 0, 10000, 'x'), y = int(m.y, 0, 10000, 'y');
      await withDebugger(job.tabId, t => chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }));
      return { ok: true };
    }
    case 'trustedKey': {                                    // real key press (Space / a letter) via the debugger API
      if (!job.trusted || sender.frameId !== 0) throw new Error('Trusted clicks are off');
      const key = String(m.key);
      if (!/^( |[a-zA-Z])$/.test(key)) throw new Error('Unsupported key');
      const code = key === ' ' ? 'Space' : 'Key' + key.toUpperCase();
      const vk = key === ' ' ? 32 : key.toUpperCase().charCodeAt(0);
      await withDebugger(job.tabId, async target => {
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent',
          { type: 'keyDown', key, code, text: key, unmodifiedText: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent',
          { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      });
      return { ok: true };
    }
    default: throw new Error('Unknown command');
  }
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !m || typeof m.type !== 'string') return false;
  const run = fromPopup(sender) ? handlePopup(m)
    : sender.tab ? (m.type === 'capture' ? saveCapture(m.info) : handleContent(m, sender))
    : Promise.reject(new Error('Untrusted sender'));
  run.then(r => respond({ ok: true, ...r }), e => respond({ ok: false, error: clean(e.message) }));
  return true;
});
