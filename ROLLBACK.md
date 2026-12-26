# Rollback (republish, never revert)

Auto UpToDate Sync only moves **forward**: the app reloads when
`docs/version.json` has a **higher** `buildId` than the installed page.
Reverting a commit lowers the buildId, so installed apps would stay on
the bad build forever. Never roll back by reverting.

## Procedure

1. Take the last good `docs/index.html` + `docs/sw.js` content
   (from git history or a release tag).
2. Stamp it as a **new** build with a higher id than the bad one:

   ```sh
   node scripts/stamp-build.mjs 2.0.18 2026122618 --sw 51
   ```

   (Use the next free build name/id and the next sw cache number.)
3. If `src/` parts exist, rebuild and check:

   ```sh
   node scripts/build.mjs
   node scripts/check-trio.mjs
   ```
4. Push `docs/index.html`, `docs/sw.js`, `docs/version.json`
   **together in one commit**. Never push them separately:
   a version.json that does not match the page causes reload loops.
5. Read back remote `docs/version.json` and confirm the new buildId.
   Apps and website pick it up on next open/resume (Pages CDN may lag
   a few minutes; the app waits for Pages to confirm before reloading).

## AI kill switch

If Online AI must stop (key expired, quota, abuse), set
`"aiEnabled": false` in `docs/version.json` and push it with a higher
buildId. The app then uses the offline coach only. Set it back to
`true` the same way.
