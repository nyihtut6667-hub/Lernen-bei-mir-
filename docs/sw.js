/* Offline cache for Deutsch Lernen bei mir.
   Page: cache first, refresh in background (auto-sync in the page
   reloads when a newer build is confirmed on Pages).
   Sound bundles: cache first, capped; Range clip requests go to network.
   Subtitles/dictionary/manifest: cache first, refresh in background.
   Other sites (YouTube, fonts...) are left alone. */
"use strict";

var CACHE_NAME = "deutsch-lernen-bei-mir-v53";
/* sound bundles: stable cache, app updates never delete it */
var AUDIO_CACHE = "deutsch-lernen-bei-mir-audio-v1";
var AUDIO_CACHE_MAX = 40; /* entries; about 50 MB of .b64 bundles */
var APP_SHELL = ["./index.html"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match("./index.html", { ignoreSearch: true }).then(function (hit) {
        if (hit) return null; /* already have the shell; do not download it again */
        return Promise.all(APP_SHELL.map(function (url) {
          return cache.add(new Request(url, { cache: "reload" })).catch(function () {});
        }));
      });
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

function fetchWithTimeout(request, ms, init) {
  if (typeof AbortController === "undefined") return fetch(request, init);
  var ctrl = new AbortController();
  var timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms);
  var opts = {};
  if (init) for (var k in init) opts[k] = init[k];
  opts.signal = ctrl.signal;
  return fetch(request, opts).then(function (r) {
    clearTimeout(timer); return r;
  }, function (err) { clearTimeout(timer); throw err; });
}

function trimAudioCache() {
  return caches.open(AUDIO_CACHE).then(function (cache) {
    return cache.keys().then(function (keys) {
      var extra = keys.length - AUDIO_CACHE_MAX;
      if (extra <= 0) return null;
      return Promise.all(keys.slice(0, extra).map(function (k) {
        return cache.delete(k);
      }));
    });
  }).catch(function () {});
}

/* Shell: serve the cached page at once, refresh it behind the scenes.
   A hanging connection can no longer leave a blank page: the cached
   shell shows, and the refresh gives up after 8 seconds. */
function shellFirst(event) {
  return caches.match("./index.html", { ignoreSearch: true }).then(function (hit) {
    var refresh = fetchWithTimeout("./index.html", 8000, { cache: "no-store" })
      .then(function (response) {
        if (response && response.ok)
          return cachePut("./index.html", response).then(function () { return response; });
        return response;
      });
    if (hit) {
      event.waitUntil(refresh.catch(function () {}));
      return hit;
    }
    return refresh.catch(function () {
      return caches.match(event.request, { ignoreSearch: true }).then(function (fallback) {
        if (fallback) return fallback;
        throw new Error("offline and not cached");
      });
    });
  });
}

function networkFirst(event) {
  return fetchWithTimeout(event.request, 10000, { cache: "no-store" }).then(function (response) {
    event.waitUntil(cachePut(event.request, response));
    return response;
  }).catch(function () {
    return caches.match(event.request, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      throw new Error("offline and not cached");
    });
  });
}

function staleWhileRevalidate(event) {
  return caches.match(event.request).then(function (hit) {
    var refresh = fetchWithTimeout(event.request, 15000).then(function (response) {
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
    /* Range clip requests: straight to network, never cache a partial
       response under the bundle URL. */
    if (request.headers.get("range")) return;
    /* cache first: re-downloading a bundle on first tap was
       too slow on mobile data and words stayed silent */
    event.respondWith(caches.open(AUDIO_CACHE).then(function (cache) {
      return cache.match(request).then(function (hit) {
        if (hit) return hit;
        return fetchWithTimeout(request, 30000).then(function (response) {
          event.waitUntil(cachePut(request, response, AUDIO_CACHE)
            .then(trimAudioCache));
          return response;
        });
      });
    }));
    return;
  }
  if (request.mode === "navigate" || /\/index\.html$/.test(path)) {
    event.respondWith(shellFirst(event));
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
