/* Deutsch Lernen bei mir offline cache (Phase 2).
   Created by Nyi Nyi Htut.

   Rules that keep the app correct:
   - Navigation (the app page) is network-first, so a new version is
     never hidden by the cache; the cached page is only the offline
     fallback.
   - Recorded German sound bundles are cache-first with a versioned
     query (?v=), so repeat taps play instantly and offline; a new
     bundle version uses a new query and is fetched fresh.
   - Subtitles and dictionary data are stale-while-revalidate:
     instant from cache, refreshed in the background.
   - Cross-origin requests (YouTube, fonts, translator, online voice
     fallback) are never touched.
   - Only successful same-origin GET responses are cached. */
"use strict";

var CACHE_NAME = "deutsch-lernen-bei-mir-v37-overnight500fix1-dictaiwatch1-bugcheck1206";
var APP_SHELL = ["./", "./index.html"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(APP_SHELL.map(function (url) {
        return cache.add(new Request(url, { cache: "reload" })).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.map(function (name) {
        if (name !== CACHE_NAME && name.indexOf("deutsch-lernen-bei-mir-") === 0)
          return caches.delete(name);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function cachePut(request, response) {
  if (!response || response.status !== 200 || response.type !== "basic")
    return Promise.resolve();
  var copy = response.clone();
  return caches.open(CACHE_NAME).then(function (cache) {
    return cache.put(request, copy);
  }).catch(function () { /* quota full: online use still works */ });
}

function networkFirst(event) {
  /* no-store: GitHub Pages sends max-age=600, which hid new builds
     for up to 10 minutes. The app page must always be fresh. */
  return fetch(event.request, { cache: "no-store" }).then(function (response) {
    event.waitUntil(cachePut(event.request, response));
    return response;
  }).catch(function () {
    return caches.match(event.request, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      if (event.request.mode === "navigate")
        return caches.match("./index.html", { ignoreSearch: true });
      throw new Error("offline and not cached");
    });
  });
}

function staleWhileRevalidate(event) {
  return caches.match(event.request).then(function (hit) {
    var refresh = fetch(event.request).then(function (response) {
      return cachePut(event.request, response).then(function () { return response; });
    });
    if (hit) {
      event.waitUntil(refresh.catch(function () {}));
      return hit;
    }
    return refresh;
  });
}

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  var path = url.pathname;
  /* Voice package chunks are stored once in IndexedDB by the page.
     Never duplicate them into Cache Storage: the duplicate copies
     caused quota eviction and repeated 46 MB downloads. */
  if (/\/assets\/vosk\//.test(path)) return;
  if (/\/assets\/audio-bundles\//.test(path)) {
    /* soundfix1: bundles are cache-first (query bust ?v= versions them).
       Network-first re-downloaded ~1MB on every first tap and timed
       out on slow connections, so words stayed silent. */
    event.respondWith(caches.match(event.request).then(function (hit) {
      if (hit) return hit;
      return fetch(event.request).then(function (response) {
        event.waitUntil(cachePut(event.request, response));
        return response;
      });
    }));
    return;
  }
  if (request.mode === "navigate" || /\/index\.html$/.test(path)) {
    event.respondWith(networkFirst(event));
    return;
  }
  if (/\/assets\/(yt-subs|dict-)/.test(path) ||
      /manifest\.webmanifest$/.test(path)) {
    event.respondWith(staleWhileRevalidate(event));
    return;
  }
  /* Everything else same-origin: network, cache as offline fallback. */
  event.respondWith(networkFirst(event));
});
