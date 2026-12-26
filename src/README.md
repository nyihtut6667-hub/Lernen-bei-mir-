# Source parts

The app ships as one file, `docs/index.html`, so the Website and the
Android Application auto-sync identical bytes. Edit these parts, then:

```sh
node scripts/build.mjs
node scripts/stamp-build.mjs <build> <buildId> --sw <n>
node scripts/check-trio.mjs
```

- `01-head.html` head + CSS
- `02-body.html` static body markup
- `03-app.html` main application script
- `04-tail.html` Ausbildung search + service worker registration

Push `docs/index.html`, `docs/sw.js`, `docs/version.json` together in
one commit. See `ROLLBACK.md`.
