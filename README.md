# OTT Monitor (Chrome / Edge extension)

Port of `ott_autoclicker.py`. No Python, no Selenium, no chromedriver: it runs inside your normal browser.

## Install (Windows, Chrome or Edge)
1. Unzip the folder somewhere permanent.
2. Open `chrome://extensions` (Edge: `edge://extensions`) and switch on **Developer mode**.
3. **Load unpacked** → pick the `ott-monitor` folder. Pin the icon.

## Use
1. Open the platform page in a tab (the **Open platform page** link does this) and log in. Keep that tab in its own window.
2. Click the extension icon → pick the platform → set start time → **Start**. It monitors the tab that is active when you press Start.
3. The browser will ask once per platform for site access. That is expected: the extension only gets the sites you start a job on.

## Files
| File | Role |
|---|---|
| `platforms.json` | The platform "database": URLs, selectors, timings, freeze rules, VPN country. Edit this file to change or add platforms. |
| `background.js` | Scheduling, validation, freeze detection |
| `content.js` | Runs in the page: finds elements and clicks |
| `popup.*` | UI |
| `CHANGELOG.txt` | Full list of changes per version (Settings → Updates → Changelog opens it) |

## Feature parity with the Python tool (v0.3.0)
| Python tool | Extension |
|---|---|
| Open Browser / Navigate / Close | **Open window** (saved size + position), **Navigate**, **Close window** |
| Browser size SM/MD/LG, reposition | Size dropdown (platform default), **Size**, **Save pos**, **Reposition** |
| Kill browser | Not possible from an extension → **Close window** |
| Mute | **🔇 Mute** (mutes the tab) |
| Scan + scan offset | **Scan** with the same per-platform parsers (Prime, Stan, ESPN+, Viaplay DK, generic) and offsets |
| Test | **Test targets** (Advanced) – outlines matches in red |
| Inspector tab | **Inspector** tab – hover outline, click to capture, XPath suggestions, *Use* / *Copy* / *Save JSON* |
| Channels tab | **Channels** tab – reads `channels.csv` from GitHub |
| Freeze tab (manual start, end time) | **Freeze only** button, **Freeze detection until** field |
| IP label | IP + country in the header (↻ refresh) |
| Compact | **Compact** button |
| Pre-check (2 h before / 23:00 night before): browser, VPN country, page health | Same schedule and checks; **Run pre-check now** in Settings |
| E-mail alerts (SMTP) | Extensions cannot use SMTP → **desktop notification** + **e-mail through a webhook**. Ready script: `apps-script-mail.gs` (Google Apps Script, free; it refuses requests until a secret key and the allowed recipients are set). Extra: an alert is also sent when monitoring/freeze detection stops with an error. |
| Auto-update from GitHub | Extensions cannot replace their own files → **update check**: badge "NEW" + notification + download link. Expects the extension in the repo folder `extension/` (Settings → Version file). |
| SPOTV JP Ctrl+click | Ctrl+click via trusted input, then follows the new tab |
| SPOTV ID hide controls | Mouse moved onto the page header after the click (trusted input) |

Trusted clicks are on by default. Event keyword is escaped, not pasted into the XPath. Selectors are only used with `document.evaluate` / `querySelector`.

## Needs a custom selector
Tencent, Dailymotion, Teleantillas, Fubo and Hotstar have no built-in click target (same as the Python version). Paste one under **Advanced**.

## Things to check first on the real sites
1. **Background throttling:** keep the monitored tab visible (own window), not minimised. A 30-second watchdog reloads the tab if the page script stops reporting.
2. Peacock's profile picker in `platforms.json` is matched by a profile name (`Ingrid`) copied from the original. Change it to your profile.
3. The first Start asks for site access – allow it. The "debugger" permission (trusted clicks) is part of the install, because Chrome/Edge do not allow it as an optional permission.

## v0.3.3
- New platform **Prime Video AU** (primevideo.com, Chrome, VPN check AU).
- Scan: Amazon dates with the day first ("29 Jun 2026 3:10 PM AEDT") and Australian time zones.

## v0.3.4
- Freeze detection never gives up before its end time: after 3 failed checks it waits 2 minutes, sends an alert (at most every 30 min) and recovers again.

## v0.3.5
- NBA Docomo: no 290 px scroll; if the LIVE click already starts the stream, the player click and Space are skipped; a paused player is started with video.play() instead of a second Space; the page is scrolled back to the top at the end.

## v0.3.6
- NBA Docomo: the page is never scrolled (no scroll after click, no scrollIntoView, no scroll to top). Space stays: it starts the player when the video is NOT playing. If the LIVE click already started the stream (the extension waits up to 5 s), the player click and Space are skipped so a running stream is not paused.

## v0.3.7
- DAZN: when the event page has already started, DAZN shows "Join live" / "Watch from start" and waits for a click. The extension now clicks "Join live" (`#joinLive` or the button text) before checking that the video plays, then waits 10 s. Applies to DAZN DE / ES / IT / US.
- New platform: DAZN US (Chrome, VPN country US).

## v0.3.8
- Peacock: the profile chooser ("Ingrid") is now clicked at the start as well (before it was only used after a freeze refresh), like the Python version. If no chooser is shown the target is simply skipped.
- Persistent log: every log line is also saved (last 4000 lines) and survives browser restarts and new jobs. Settings → Log history → "Export log (.txt)" saves it as a text file (same layout as the Python logs.txt, local time), "Clear history" empties it.
- SPOTV Now JP: if the Ctrl+click did not open a new tab, the post-click step (confirm popup) is now tried on the current page, like the Python version (before the job ended without it).

## v0.3.9 — automatic updates
Two layers (the extension is loaded from a folder, so Chrome cannot replace its own files):

1. **Platform rules** (selectors, timings, new platforms) — `platforms.json` is downloaded from the same GitHub folder as `manifest.json` (see Settings → "Version file on GitHub") once an hour. If its `"version"` number is higher than the one inside the extension, it is used right away, no reinstall. When you change a rule on GitHub, raise `"version"` in `platforms.json`. The file is checked (must be https, valid shape, < 1 MB) and only data is used, never code.
2. **Whole extension** (code changes) — `update_extension.bat` downloads the GitHub zip and copies the new files over the extension folder. The extension compares the `manifest.json` on disk with the version it is running and reloads itself when it is newer and no job is running.
   - Run it by hand, or schedule it (once per PC, in cmd as administrator is not needed):
     `schtasks /Create /SC HOURLY /TN "OTT Monitor update" /TR "\"C:\path\to\ott-monitor\update_extension.bat\"" /F`
   - GitHub layout: keep the extension files in the root of the repo (`manifest.json` directly at the top level). Raising `"version"` in `manifest.json` is what triggers the reload.

## v0.3.10
- New platform **Canal+** (https://www.canalplus.com/live/tab/direct/sport?channel=19, Chrome, VPN country FR). No click is needed (the live page is expected to start by itself, you must be signed in): the extension checks that the video plays and starts freeze detection. When the video stalls it **refreshes the page** (refresh-only recovery) and keeps going. platforms.json version is now 2.

## v0.3.11
- Lighter on slow PCs: the persistent log is written at most once every 5 s (max 4000 lines) and the popup no longer refreshes when only the log history changes.

## v0.3.12
- Update address now points to github.com/drozic69/ott-tools-browser-extensions (files in the repo root). Saved settings that still had the old address are moved to the new one automatically. The channels list (channels.csv) still comes from the old repository.

## v0.3.13
- Corrected repository name: github.com/drozic69/ott-tools-browser-extensions.

## v0.3.14
- DAZN: after clicking "Join live" the extension now waits up to 45 s for the video to really play (it checked once after 10 s before; if DAZN needed longer the cycle counted as failed and the next refresh sent the page back to the menu).

## v0.3.15
- The log now shows which tab is monitored (title and address) at start, in watchdog messages and in alerts, so a job bound to the wrong tab is obvious.
- Alert ("Stream not starting", at most every 30 min) after 5 failed cycles in a row (video not playing, page stopped responding, page could not be used). Before, a stream that never started could fail for hours without any alert.
- When the tab shows a browser error page the extension opens the stream page again instead of only retrying.
- Watchdog: the "page stopped responding" limit was too tight for a DAZN cycle (load wait + up to 45 s waiting for the video + refresh wait) and could reload the page in the middle of a cycle, sending it back to the menu. The limit is larger and the page script now sends heartbeats while it waits.

## v0.3.16
- If the monitored tab no longer exists (closed or replaced) the job now stops with an alert instead of showing "Monitoring" forever and reloading nothing.

## v0.3.17
- Prime Video: the "Live Content Information" dialog (Close player / Continue) is closed automatically (Continue + 'Don't show this message again'), after the click cycle and on every freeze check. Text-based, not tested on the real page.

## v0.3.23
Freeze detection default end = 6 h after the video starts (was: 6 h after the planned start). "Freeze detection until" and `noEnd` behave as before.

## v0.3.22
- Canal+ (24/7): freeze detection has no automatic end any more (like DSTV and Sky Sports+).

## v0.3.21
- **Sky Sports+** added (24/7). After each refresh it waits 30 s, clicks the play button
  (`#play-pause-btn`, only when it says "play") and refreshes again if there is still no video.
  For Sky only: the button is found within 3 s, IP/VPN changes are logged every 10 min,
  and an alert is sent after 4 refreshes in a row without a video.
- Sky: after a refresh the mouse is moved over the player and away, so the overlay/controls hide.
- Sky: a visible "Please refresh the player" error message triggers a page refresh even if a video still reports time.
- All other platforms are unchanged.

## v0.3.19
- Docomo (and any platform with `noScroll`): if the click point is outside the visible part of the window the page is scrolled into view for the click and put back afterwards; one plain DOM click is tried if the target is still missing; the log shows the click point, window size and any covering element.
- No "Playback started" when there is no video element after the clicks: the cycle counts as failed and repeats.
- `apps-script-mail.gs` now requires a SECRET (`?key=`) and an `ALLOWED_TO` recipient list.
- Settings → Alerts: "Keep the notification on screen until it is closed" (off by default).

## v0.3.18
- Full English changelog (`CHANGELOG.txt`) added; it ships with every update and opens from Settings → Updates → Changelog.
