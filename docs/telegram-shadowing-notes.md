# Issue #4 Telegram inline Shadowing notes

Test URL: https://t.me/UzDeutsche_Team/2021

## Findings (2026-12-25)
- Official embed https://t.me/UzDeutsche_Team/2021?embed=1 returns only
  "Please open Telegram to view this post" + VIEW IN TELEGRAM. No video
  element, no poster, no direct CDN file in the public HTML.
- https://t.me/s/UzDeutsche_Team/2021 exposes no post media either.
  This channel/post is app-only on the web (restricted/protected or
  too large for web preview). There is no legitimate client-side way
  for a static app to resolve a direct mp4 for this post without a
  Telegram user session, bot access, or a paid/external resolver.
  None of those are used (guardrails: no secrets, no private
  scraping, no access bypass, no paid service).

## Implemented behaviour (already in main, this PR documents/verifies)
- Paste auto-detects Telegram public post links (t.me, telegram.me,
  /s/ variants), private t.me/c/ links, channel-only links, YouTube
  and direct mp4/webm/mov links.
- Public post: app first tries to extract a direct CDN video file
  from the official embed HTML (mode=tme). If found, it plays in an
  inline HTML5 player inside the app and unhides the existing
  Shadowing controls (Prev/Play/Next/Repeat/Your turn/Speed).
- If no direct file exists (exact test URL class), the official
  embed is shown, dead controls/Press play/subtitle offset/A-B are
  hidden, a clean Burmese explanation is shown, and the primary
  action is "Phone video" file picker (download in Telegram, pick
  the file, shadow it in-app with A-B/speed/Record). The app never
  auto-redirects to Telegram.
- Private/invalid/channel-only links show a clear Burmese error and
  the file-picker fallback. YouTube/mp4 paste unchanged.

## Limitation to confirm before merge
Supported-method limitation: only Telegram posts whose official web
embed exposes a direct video file can play inline from a link alone.
App-only posts like UzDeutsche_Team/2021 cannot; file fallback is
the honest route until Nyi approves an external resolver/bot.

## Tests
- Headless 390x844: library 76, Slow 40, Burmese subtitle 76,
  invalid/private/channel-only messages, Telegram lesson clean
  (no controls/offset/Press play, file button present), mp4 A-B,
  Record feedback 6/6 on "Als erstes gehe ich ins Badezimmer",
  overflow 0, page errors [].
- Exact URL probe: embed frame mode=tme, no video element,
  file button true, controls hidden, overflow 0.
- Huawei/Android real-device playback and mic: pending Nyi test.
  Desktop: same static page, inline player where direct file exists.
