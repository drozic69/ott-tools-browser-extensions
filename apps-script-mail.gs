/**
 * OTT Monitor – e-mail alerts via Google Apps Script (free, no server needed).
 *
 * The script refuses every request until BOTH settings below are filled in:
 *   SECRET      – a long random text; the extension sends it as  ?key=SECRET
 *   ALLOWED_TO  – the only recipients it will ever send to
 * Without that, anybody who learned the web-app URL could send mail through it.
 *
 * 1. Open https://script.google.com → New project → paste this file.
 * 2. Set SECRET (20+ random characters) and ALLOWED_TO (see below), save.
 * 3. Deploy → New deployment → type "Web app"
 *      Execute as: Me      Who has access: Anyone
 *    → Deploy → allow access → copy the "Web app URL" (…/exec).
 * 4. In the extension: Settings → E-mail webhook URL = that URL followed by
 *    ?key=THE_SAME_SECRET , Send e-mail to = one of the ALLOWED_TO addresses
 *    → Save → Send test alert.
 *    The URL contains the secret: keep it only in the extension settings,
 *    never in GitHub, chats or screenshots.
 *
 * Mail is sent from the Google account that deployed the script.
 */
const SECRET = '';       // REQUIRED, e.g. 'k7f2-9xq1-...' (at least 12 characters)
const ALLOWED_TO = [];   // REQUIRED, e.g. ['alerts@example.com'] or ['@example.com'] for a whole domain

function reply(text) { return ContentService.createTextOutput(text); }

function doPost(e) {
  if (!SECRET || SECRET.length < 12 || !ALLOWED_TO.length) return reply('not configured');
  if (!e || !e.parameter || e.parameter.key !== SECRET) return reply('forbidden');
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return reply('bad request'); }
  const to = String(d.to || '').trim().toLowerCase();
  const allowed = ALLOWED_TO.some(a => { a = String(a).toLowerCase(); return a.charAt(0) === '@' ? to.endsWith(a) : to === a; });
  if (!/^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(to) || !allowed) return reply('recipient not allowed');
  MailApp.sendEmail({
    to: to,
    subject: String(d.subject || 'OTT Monitor alert').slice(0, 200),
    htmlBody: String(d.html || '').slice(0, 50000),
    body: String(d.text || '').slice(0, 20000),
    name: 'OTT Monitor',
  });
  return reply('ok');
}
