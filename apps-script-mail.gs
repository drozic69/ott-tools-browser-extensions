/**
 * OTT Monitor – e-mail alerts via Google Apps Script (free, no server needed).
 *
 * 1. Open https://script.google.com → New project → paste this file.
 * 2. Change SECRET below to any random text (optional but recommended) and
 *    append  ?key=THE_SAME_TEXT  to the web-app URL you paste into the extension.
 * 3. Deploy → New deployment → type "Web app"
 *      Execute as: Me      Who has access: Anyone
 *    → Deploy → allow access → copy the "Web app URL" (…/exec).
 * 4. In the extension: Settings → E-mail webhook URL = that URL (+ ?key=…),
 *    Send e-mail to = the address that should get alerts → Save → Send test alert.
 *
 * Mail is sent from the Google account that deployed the script.
 */
const SECRET = '';            // e.g. 'k7f2-9xq1'; leave empty to skip the check

function doPost(e) {
  if (SECRET && (!e.parameter || e.parameter.key !== SECRET)) {
    return ContentService.createTextOutput('forbidden');
  }
  const d = JSON.parse(e.postData.contents);
  MailApp.sendEmail({
    to: d.to,
    subject: String(d.subject || 'OTT Monitor alert').slice(0, 200),
    htmlBody: d.html || '',
    body: d.text || '',
    name: 'OTT Monitor',
  });
  return ContentService.createTextOutput('ok');
}
