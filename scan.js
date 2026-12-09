'use strict';
/* Scan: read the event start time from the page – port of the Python _scan_time().
   Pure functions; `now` is passed in so they are testable. */
const OttScan = (() => {
  const MON = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const mon = s => MONTHS[s.slice(0, 3).toLowerCase()];
  const h24 = (h, ap) => { ap = ap.toLowerCase(); if (ap === 'pm' && h !== 12) return h + 12; if (ap === 'am' && h === 12) return 0; return h; };
  function mk(y, mo, d, h, mi) {
    const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d && h < 24 && mi < 60 ? dt : null;
  }
  const today = (now, h, mi) => (h < 24 && mi < 60 ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, mi, 0, 0) : null);

  // Prime Video: "June 28, 2026 3:00 AM CEST"; fallback: time only "Watch Live: 15:10 CEST" (today)
  function amazon(text, now) {
    let m = new RegExp(`(${MON})\\s+(\\d{1,2}),?\\s+(\\d{4})\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)`, 'i').exec(text);
    if (m) { const r = mk(+m[3], mon(m[1]), +m[2], h24(+m[4], m[6]), +m[5]); if (r) return r; }
    // day first (UK/AU): "29 Jun 2026 3:10 PM AEDT", "15 November 2026 19:30"
    m = new RegExp(`\\b(\\d{1,2})\\s+(${MON}),?\\s+(\\d{4}),?\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)?`, 'i').exec(text);
    if (m) { const r = mk(+m[3], mon(m[2]), +m[1], m[6] ? h24(+m[4], m[6]) : +m[4], +m[5]); if (r) return r; }
    m = /\b(\d{1,2}):(\d{2})\s*(?:CEST|CET|UTC|GMT|EST|PST|BST|AEDT|AEST|ACDT|ACST|AWST)?\b/.exec(text);
    return m ? today(now, +m[1], +m[2]) : null;
  }
  // Stan: "3:00pm 29 June 2026"
  function stan(text) {
    const m = new RegExp(`\\b(\\d{1,2}):(\\d{2})(am|pm)\\s+(\\d{1,2})\\s+(${MON})\\s+(\\d{4})`, 'i').exec(text);
    return m ? mk(+m[6], mon(m[5]), +m[4], h24(+m[1], m[3]), +m[2]) : null;
  }
  // ESPN+: "Monday, July 6 | 7:30 PM" (local PC time, current year)
  function espn(text, now) {
    const m = new RegExp(`(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\\s+(${MON})\\s+(\\d{1,2})\\s*\\|\\s*(\\d{1,2}):(\\d{2})\\s*(AM|PM)`, 'i').exec(text);
    return m ? mk(now.getFullYear(), mon(m[1]), +m[2], h24(+m[3], m[5]), +m[4]) : null;
  }
  // Viaplay DK: "I dag kl. 07.30", "I morgen kl. 07.30", "Mandag kl. 07.30"
  function viaplay(text, now) {
    if (!text) return null;
    const m = /\bkl\.\s*(\d{1,2})\.(\d{2})\b/i.exec(text);
    if (!m) return null;
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (/\bI morgen\b/i.test(text)) base.setDate(base.getDate() + 1);
    else {
      const days = { mandag: 0, tirsdag: 1, onsdag: 2, torsdag: 3, fredag: 4, 'lørdag': 5, lordag: 5, 'søndag': 6, sondag: 6 };
      const pyWeekday = (now.getDay() + 6) % 7;            // Monday = 0, like Python
      for (const [name, wd] of Object.entries(days)) {
        if (new RegExp(`(^|[^\\p{L}])${name}([^\\p{L}]|$)`, 'iu').test(text)) { base.setDate(base.getDate() + ((wd - pyWeekday + 7) % 7)); break; }
      }
    }
    const h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return null;
    base.setHours(h, mi, 0, 0);
    return base;
  }
  // generic: "2026/06/24 08:45" or "2026-06-24 08:45", else plain "HH:MM" today
  function generic(text, now) {
    let m = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(text);
    if (m) { const r = mk(+m[1], +m[2], +m[3], +m[4], +m[5]); if (r) return r; }
    m = /\b(\d{1,2}):(\d{2})\b/.exec(text);
    return m ? today(now, +m[1], +m[2]) : null;
  }

  const PARSERS = { amazon, stan, espn, viaplay };
  const LABEL = { amazon: 'Amazon', stan: 'Stan', espn: 'ESPN+', viaplay: 'Viaplay DK' };

  /* page = { focused: text of the platform's date element or null, body: whole page text } */
  function find(cfg, page, now = new Date()) {
    if (cfg && PARSERS[cfg.parser]) {
      const f = PARSERS[cfg.parser];
      const dt = (page.focused && f(page.focused, now)) || f(page.body || '', now);
      if (!dt) return { error: `No ${LABEL[cfg.parser]} date/time found on page. Make sure you're on the event page showing the start time.` };
      return { dt, source: page.focused && f(page.focused, now) ? 'element' : 'page' };
    }
    const dt = generic(page.body || '', now);
    return dt ? { dt, source: 'page' } : { error: 'No time found on the current page.' };
  }
  return { find, amazon, stan, espn, viaplay, generic };
})();
if (typeof module !== 'undefined') module.exports = OttScan;
