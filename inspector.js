'use strict';
/* OTT Monitor – Inspector (same idea as the Python "Inspector" tab).
   Injected on demand from the popup. Hover outlines an element; a click records
   tag / id / class / text / data-* and suggests XPath selectors. The click itself
   still goes through to the page, exactly like the Python version. */
(() => {
  if (window.__ottInspectStop) return;

  const toast = document.createElement('div');
  toast.setAttribute('style', 'position:fixed;z-index:2147483647;left:12px;bottom:12px;max-width:70vw;' +
    'background:#0b6e5f;color:#fff;font:12px/1.4 Consolas,monospace;padding:6px 10px;border-radius:6px;' +
    'box-shadow:0 2px 8px rgba(0,0,0,.3);pointer-events:none;white-space:pre-wrap;word-break:break-all;');
  const say = msg => { toast.textContent = msg; if (!toast.isConnected) document.documentElement.appendChild(toast); };

  let hover = null;
  const unmark = () => { if (hover) { hover.style.outline = hover.__ottOl || ''; hover = null; } };
  function over(e) {
    unmark();
    hover = e.target;
    if (!hover || hover === toast) return;
    hover.__ottOl = hover.style.outline;
    hover.style.outline = '2px dashed #3fb8a3';
  }

  // walk up to a meaningful element (same rule as the Python inspector)
  function pick(el) {
    let w = el;
    for (let i = 0; i < 6; i++) {
      if (!w || w === document.body) break;
      const c = typeof w.className === 'string' ? w.className : '';
      if (['ARTICLE', 'A', 'BUTTON'].includes(w.tagName) || /live|play|watch|event/i.test(c)) return w;
      w = w.parentElement;
    }
    return el;
  }

  const q = v => (v.includes('"') ? null : `"${v}"`);
  function xpaths(el) {
    const tag = el.tagName.toLowerCase(), out = [];
    const add = x => { if (x && !out.includes(x)) out.push(x); };
    if (el.id && q(el.id)) add(`//*[@id=${q(el.id)}]`);
    for (const a of ['data-testid', 'data-test-id', 'data-qa', 'aria-label', 'title']) {
      const v = el.getAttribute(a);
      if (v && v.length <= 80 && q(v)) add(`//${tag}[@${a}=${q(v)}]`);
    }
    const txt = (el.innerText || '').trim().replace(/\s+/g, ' ');
    if (txt && txt.length <= 40 && q(txt)) add(`//${tag}[contains(normalize-space(.),${q(txt)})]`);
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
    if (cls && q(cls)) add(`//${tag}[contains(@class,${q(cls)})]`);
    return out;
  }

  function click(e) {
    const el = pick(e.target);
    if (!el || el === toast) return;
    const data = {};
    for (const a of el.attributes) if (a.name.startsWith('data-')) data[a.name] = a.value;
    const info = {
      tag: el.tagName, id: el.id || '',
      cls: typeof el.className === 'string' ? el.className.trim() : '',
      href: el.href || el.getAttribute('href') || '',
      text: (el.innerText || '').trim().slice(0, 120),
      aria: el.getAttribute('aria-label') || '',
      outer: (el.outerHTML || '').slice(0, 800),
      url: location.href, data, xpaths: xpaths(el),
    };
    chrome.runtime.sendMessage({ type: 'capture', info }).catch(() => {});
    el.style.outline = '3px solid #b3261e';
    setTimeout(() => { el.style.outline = el.__ottOl || ''; }, 1500);
    say(`Captured <${info.tag.toLowerCase()}>\n${info.xpaths[0] || '(no XPath suggestion)'}\nOpen the extension → Inspector to see all.`);
  }

  document.addEventListener('mouseover', over, true);
  document.addEventListener('click', click, true);
  say('OTT Monitor Inspector ON — click an element');

  window.__ottInspectStop = () => {
    document.removeEventListener('mouseover', over, true);
    document.removeEventListener('click', click, true);
    unmark(); toast.remove();
    delete window.__ottInspectStop;
  };
})();
