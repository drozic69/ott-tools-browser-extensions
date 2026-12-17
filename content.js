'use strict';
/* OTT Monitor – page script (top frame only). Runs one cycle per page load:
   wait for the page → try the platform's targets → on a miss wait, then ask the
   service worker to reload. Selectors are only ever passed to document.evaluate /
   querySelector – nothing from the configuration is executed as code. */
(async () => {
  if (window.__ottMon) return;
  window.__ottMon = true;

  const send = m => chrome.runtime.sendMessage(m).catch(() => null);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const log = (msg, level = 'info') => send({ type: 'log', msg, level });

  const res = await send({ type: 'getConfig' });
  if (!res || !res.ok) return;
  const { job, rule } = res;
  if (job.phase !== 'monitoring' && job.phase !== 'postclick') return;

  // stop as soon as the job changes phase (user pressed Stop, success, freeze recovery …)
  let stopped = false;
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && c.job && (!c.job.newValue || c.job.newValue.phase !== job.phase)) stopped = true;
  });
  const nap = async ms => {
    const end = Date.now() + ms;
    while (!stopped && Date.now() < end) await sleep(Math.min(500, end - Date.now()));
    return !stopped;
  };

  // ── element lookup ──────────────────────────────────────────────
  const type = job.selectorType;
  const kw = job.keyword || '';
  const xpLit = s => !s.includes("'") ? `'${s}'` : !s.includes('"') ? `"${s}"` :
    'concat(' + s.split("'").map(p => `'${p}'`).join(`,"'",`) + ')';
  function withKeyword(t) {                  // same meaning as the Python tool, but the keyword is escaped
    if (!kw || type !== 'xpath') return t;
    const cond = `contains(.,${xpLit(kw)})`, i = t.indexOf(']');
    return i === -1 ? `${t}[${cond}]` : `${t.slice(0, i)} and ${cond}${t.slice(i)}`;
  }
  function find(sel) {
    try {
      if (type === 'xpath') return document.evaluate(sel, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (type === 'css') return document.querySelector(sel);
      if (type === 'id') return document.getElementById(sel);
      if (type === 'class') return document.getElementsByClassName(sel)[0] || null;
    } catch { /* invalid selector → treated as "not found" */ }
    return null;
  }
  const shown = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  async function waitFor(sel, ms, needClickable = true) {
    const q = withKeyword(sel), end = Date.now() + ms;
    do {
      const el = find(q);
      if (el && el.nodeType === 1 && (!needClickable || (shown(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true'))) return el;
      await sleep(250);
    } while (!stopped && Date.now() < end);
    return null;
  }

  // ── actions ─────────────────────────────────────────────────────
  // noScroll platforms (Docomo) never move the page – except when the click point lies outside the visible area:
  // then the target is scrolled into view for the click and the page is put back afterwards.
  function scrollState(el) {
    const list = [[window, window.scrollX, window.scrollY]];
    for (let n = el.parentElement; n; n = n.parentElement)
      if (n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth) list.push([n, n.scrollLeft, n.scrollTop]);
    return list;
  }
  function putBack(list) {
    for (const [n, x, y] of list) { try { if (n === window) window.scrollTo(x, y); else { n.scrollLeft = x; n.scrollTop = y; } } catch { /* ignore */ } }
  }
  async function clickEl(el) {
    let saved = null;
    if (!rule.noScroll) el.scrollIntoView({ block: 'center', inline: 'center' });
    else {
      const r0 = el.getBoundingClientRect(), cx = r0.left + r0.width / 2, cy = r0.top + r0.height / 2;
      const inView = cx > 2 && cy > 2 && cx < window.innerWidth - 2 && cy < window.innerHeight - 2;
      let info = `click point (${Math.round(cx)}, ${Math.round(cy)}) · window ${window.innerWidth}×${window.innerHeight}`;
      try {
        const top = inView ? document.elementFromPoint(cx, cy) : null;
        if (top && !el.contains(top) && !top.contains(el)) info += ` · covered by <${top.tagName.toLowerCase()}${top.className && typeof top.className === 'string' ? '.' + top.className.trim().split(/\s+/)[0] : ''}>`;
      } catch { /* ignore */ }
      log(inView ? info : `${info} · OUTSIDE the visible area`, inView ? 'info' : 'warn');
      if (!inView) {
        saved = scrollState(el);
        el.scrollIntoView({ block: 'center', inline: 'center' });
        await sleep(300);
        log('↕ scrolled the target into view for the click — page is put back afterwards', 'info');
      }
    }
    try {
      if (rule.forceJsClick) {
        if (rule.dispatchClick) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        else el.click();
        return 'js';
      }
      if (job.trusted) {                                   // real mouse event through the debugger API
        const r = el.getBoundingClientRect();
        const t = await send({ type: 'trustedClick', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), mods: rule.ctrlClick ? 2 : 0 });
        if (t && t.ok) return rule.ctrlClick ? 'trusted ctrl' : 'trusted';
      }
      el.click();
      return 'dom';
    } finally {
      if (saved) { await sleep(500); putBack(saved); }
    }
  }

  async function pressKey(key) {
    const v = document.querySelector('video');
    if (job.trusted) {                                   // real key press through the debugger API
      const r = await send({ type: 'trustedKey', key });
      if (r && r.ok) {
        if (v && key.toLowerCase() === 'm') v.muted = true;
        return 'trusted';
      }
    }
    const t = v || document.activeElement || document.body;
    const code = key === ' ' ? 'Space' : 'Key' + key.toUpperCase();
    for (const ev of ['keydown', 'keypress', 'keyup'])
      t.dispatchEvent(new KeyboardEvent(ev, { key, code, bubbles: true, cancelable: true }));
    if (v && key === ' ' && v.paused) v.play().catch(() => {});
    if (v && key.toLowerCase() === 'm') v.muted = true;  // intent of the original: silence the monitor
    return 'dom';
  }

  function videoPlaying(mode) {
    const vs = [...document.querySelectorAll('video')];
    if (mode === 'anyAdvanced') return vs.some(v => v.currentTime > 1 && !v.error);
    const v = vs[0];
    if (!v || v.error || v.currentTime <= 0 || v.readyState < 3) return false;
    return mode === 'started' ? true : !v.paused;
  }

  async function doClicks() {
    let ok = 0;
    const targets = job.targets, last = targets.length - 1;
    const keyLast = !!rule.keyPressLast;                 // key only after the LAST target (e.g. Docomo player)
    let prevEl = null, retried = false;
    if (rule.keyPress && !keyLast && rule.scrollAfter) { window.scrollBy(0, rule.scrollAfter); await sleep(500); }
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (stopped) break;
      if (i > 0 && rule.skipIfPlaying) {                 // stream already runs → no player click / Space (they pause or scroll)
        let up = false;
        for (let w = 0; w < 5 && !up; w++) { await sleep(1000); up = playState() === 'playing'; }   // up to ~5 s for the stream to start
        if (up) { log(`▶ video already playing — skipping ${targets.length - i} remaining step(s)`, 'ok'); ok += targets.length - i; break; }
      }
      let el = await waitFor(t, 8000, !rule.forceJsClick);
      if (!el && rule.noScroll && i > 0 && prevEl && !retried && !stopped) {   // the click did nothing → try a plain DOM click once
        retried = true;
        log('target not found after the click — retrying once with a DOM click', 'warn');
        try { prevEl.click(); } catch { /* ignore */ }
        el = await waitFor(t, 8000, !rule.forceJsClick);
      }
      if (!el) {
        log(`not found: ${t}`, 'warn');
        if (rule.stopOnMiss) break;                      // later targets make no sense without this one
      } else {
        const how = await clickEl(el); ok++; prevEl = el;
        const sendKey = rule.keyPress && (!keyLast || i === last);
        if (sendKey) {
          await sleep(300);
          const k = await pressKey(rule.keyPress);
          log(`clicked (${how}) + key '${rule.keyPress}' (${k}): ${t}`, 'ok');
        } else log(`clicked (${how}): ${t}`, 'ok');
        if (rule.scrollAfter && (!rule.keyPress || (keyLast && i === last))) { await sleep(500); window.scrollBy(0, rule.scrollAfter); }
      }
      if (job.clickDelay > 0 && !(await nap(job.clickDelay * 1000))) break;
    }
    if (rule.scrollTopAfter) { window.scrollTo(0, 0); if (document.scrollingElement) document.scrollingElement.scrollTop = 0; log('↑ page scrolled back to the top'); }
    return ok;
  }

  // ── play check after clicking: nudge the player only while it is NOT playing ──
  function bigVideo() {
    const vs = [...document.querySelectorAll('video')].filter(shown);
    vs.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return rb.width * rb.height - ra.width * ra.height; });
    return vs[0] || document.querySelector('video');
  }
  function playState() {
    const vs = [...document.querySelectorAll('video')];
    if (!vs.length) return 'none';
    return vs.some(v => !v.paused && !v.ended && v.readyState > 2) ? 'playing' : 'paused';
  }
  async function ensurePlaying() {                       // returns 'playing' | 'paused' | 'none' | 'stopped'
    const tries = 3;
    for (let n = 1; n <= tries; n++) {
      if (!(await nap(3000))) return 'stopped';
      const st = playState();
      if (st === 'playing') { log('▶ video playing ✓', 'ok'); return 'playing'; }
      if (st === 'none') { log(`waiting for the video element (${n}/${tries})`); continue; }
      log(`video not playing — nudging (${n}/${tries})`, 'warn');
      if (rule.keyPress) await pressKey(rule.keyPress);
      else {
        const v = bigVideo();
        if (v) {
          await clickEl(v);                              // hits the big ▶ overlay in the middle of the player
          await sleep(500);
          if (v.paused) v.play().catch(() => {});
        }
      }
    }
    if (!(await nap(3000))) return 'stopped';
    const fin = playState();
    if (fin === 'playing') log('▶ video playing ✓', 'ok');
    else log('✗ video still not playing after retries', 'error');
    if (rule.scrollTopAfter) { window.scrollTo(0, 0); if (document.scrollingElement) document.scrollingElement.scrollTop = 0; }
    return fin;
  }

  async function preClick() {                            // e.g. login flow; returns true if we navigated away
    const pc = rule.preClick;
    let any = false;
    for (const t of pc.targets) {
      const el = await waitFor(t, 2000);
      if (!el) continue;
      await clickEl(el); any = true; log('pre-click', 'ok');
      if (!(await nap(pc.wait * 1000))) return false;
    }
    if (any && pc.navUrl) { await send({ type: 'navigate', url: pc.navUrl }); return true; }
    return false;
  }

  async function postClick() {
    for (const t of rule.postClick.targets) {
      const el = await waitFor(t, 5000);
      if (el) { await clickEl(el); log('post-click', 'ok'); } else log('post-click target not found', 'info');
    }
  }

  async function joinLive() {                             // DAZN: event page that already started shows "Join live" / "Watch from start"
    try {
      let el = document.getElementById('joinLive');
      if (!el || !shown(el)) {
        el = document.evaluate('//button[normalize-space(.)="Join live"] | //*[@role="button"][normalize-space(.)="Join live"] | //button[contains(normalize-space(.),"Join live")]',
          document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      }
      if (el && shown(el)) { const how = await clickEl(el); log(`clicked "Join live" (${how})`, 'ok'); return true; }
    } catch { /* ignore */ }
    return false;
  }

  async function liveDialog() {                          // e.g. WOWOW "play live" dialog
    const sel = rule.freeze && rule.freeze.liveSelector;
    if (!sel) return;
    try {
      const el = document.evaluate(sel, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (el && shown(el)) {
        if (rule.freeze.liveTrusted) { const how = await clickEl(el); log(`clicked the play button (${how})`, 'ok'); return true; }   // v0.3.20: real click, e.g. Sky Sports+
        else { el.click(); log('clicked live dialog', 'ok'); }
      }
    } catch { /* ignore */ }
  }

  // ── one cycle ───────────────────────────────────────────────────
  try {
    if (job.phase === 'postclick') {
      if (!(await nap((rule.postClick?.switchWait || 0) * 1000))) return;
      if (rule.postClick) await postClick();
      await send({ type: 'success' });
      return;
    }

    await send({ type: 'beat' });
    if (job.endAt && Date.now() > job.endAt) { await send({ type: 'end' }); return; }
    if (!(await nap(job.loadWait * 1000))) return;
    if (rule.postRefreshKey) await pressKey(rule.postRefreshKey);

    let ok = false;
    if (rule.videoDetect) {
      const playClicked = await liveDialog();
      if ((rule.joinLive && await joinLive()) || playClicked) {   // DAZN / Sky need a while to start the stream after the click:
        for (let t = 0; t < 45000 && !videoPlaying(rule.videoDetect.mode); t += 2000) {   // wait up to 45 s for it before judging
          if (!(await nap(2000))) return;
          if (t % 10000 === 0) await send({ type: 'beat' });                               // the watchdog must not think we are stuck
        }
      }
      ok = videoPlaying(rule.videoDetect.mode);
      if (ok && rule.videoDetect.key) await pressKey(rule.videoDetect.key);
      if (!ok) log('video not playing yet');
    } else {
      if (rule.preClick && await preClick()) return;     // page navigates; next load continues
      const n = await doClicks();
      ok = n > 0;
      if (ok && rule.dismissNotice) { await nap(4000); await send({ type: 'dismissNotice' }); }   // Prime: "Live Content Information" → Continue
      log(`${n}/${job.targets.length} clicks OK`, ok ? 'ok' : 'info');
    }
    if (stopped) return;
    if (!ok) await send({ type: 'miss' });                // counted by the background: alert after several failed cycles in a row

    if (ok && rule.playVerify && !rule.videoDetect) {
      const st = await ensurePlaying();
      if (stopped) return;
      if (st === 'none') {                                // no video element at all → the click did not start the player: count a miss, refresh and try again
        ok = false;
        await send({ type: 'miss' });
      }
    }

    if (ok) {
      if (rule.hideControls) {                           // move the mouse onto the page header so the player controls hide
        const h = document.querySelector(rule.hideControls);
        if (h && job.trusted && rule.wakeControls) {      // v0.3.20 (Sky): an autoplaying player never saw the mouse – go over it first, then away
          const v = document.querySelector('video');
          if (v) {
            const vr = v.getBoundingClientRect();
            await send({ type: 'trustedHover', x: Math.min(innerWidth - 2, Math.max(2, Math.round(vr.left + vr.width / 2))), y: Math.min(innerHeight - 2, Math.max(2, Math.round(vr.top + vr.height / 2))) });
            await nap(800);
          }
        }
        if (h && job.trusted) {
          const r = h.getBoundingClientRect();
          await send({ type: 'trustedHover', x: Math.max(0, Math.round(r.left + r.width / 2)), y: Math.max(0, Math.round(r.top + Math.min(r.height, 40) / 2)) });
          log('mouse moved off the player (controls hidden)');
        }
      }
      const pc = rule.postClick;
      if (pc) {
        if (!(await nap(pc.wait * 1000))) return;
        if (pc.followNewTab) {
          const r = await send({ type: 'switchToNewTab' });
          if (r && r.switched) return;                   // the new tab's script finishes the job
          log('no new tab opened — running the post-click step on this page', 'info');
          await postClick();                             // same as the Python version: click the popup on the current tab
        } else await postClick();
      }
      await send({ type: 'success' });
      return;
    }

    log(`waiting ${job.refreshSec}s before refresh`);
    await send({ type: 'beat' });
    if (await nap(job.refreshSec * 1000)) await send({ type: 'reload' });
  } catch (e) {
    log(`page script error: ${e.message}`, 'error');
  }
})();
