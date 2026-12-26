/* Offline cache for Deutsch Lernen bei mir.
   Page: network first, cache only as offline fallback.
   Sound bundles: cache first (the ?v= query versions them).
   Subtitles/dictionary: cache first, refresh in background.
   Other sites (YouTube, fonts...) are left alone. */
"use strict";

var CACHE_NAME = "deutsch-lernen-bei-mir-v47";
/* sound bundles: stable cache, app updates never delete it */
var AUDIO_CACHE = "deutsch-lernen-bei-mir-audio-v1";
var APP_SHELL = ["./index.html"];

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
        if (name !== CACHE_NAME && name !== AUDIO_CACHE &&
            name.indexOf("deutsch-lernen-bei-mir-") === 0)
          return caches.delete(name);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function cachePut(request, response, cacheName) {
  if (!response || response.status !== 200 || response.type !== "basic")
    return Promise.resolve();
  var copy = response.clone();
  return caches.open(cacheName || CACHE_NAME).then(function (cache) {
    return cache.put(request, copy);
  }).catch(function () { /* quota full: online use still works */ });
}

function networkFirst(event) {
  /* no-store, otherwise Pages can serve a 10 minute old page */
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
  /* voice model lives in IndexedDB, do not copy it here too
     (that filled the quota and caused repeat downloads) */
  if (/\/assets\/vosk\//.test(path)) return;
  /* version.json checks carry ?t= cache-busters; never store them. */
  if (/\/version\.json$/.test(path)) return;
  if (/\/assets\/audio-bundles\//.test(path)) {
    /* cache first: re-downloading a bundle on first tap was
       too slow on mobile data and words stayed silent */
    event.respondWith(caches.open(AUDIO_CACHE).then(function (cache) {
      return cache.match(event.request).then(function (hit) {
        if (hit) return hit;
        return fetch(event.request).then(function (response) {
          event.waitUntil(cachePut(event.request, response, AUDIO_CACHE));
          return response;
        });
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
  /* everything else: network, cache as fallback */
  event.respondWith(networkFirst(event));
});
