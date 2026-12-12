const CACHE_NAME = "notevault-v25";
const FIREBASE_SDK_CACHE = "notevault-firebase-13.4.0";

const APP_SHELL_FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./css/base.css",
  "./css/auth.css",
  "./css/layout.css",
  "./css/notes.css",
  "./css/editor.css",
  "./js/app.js",
  "./js/config/firebase.js",
  "./js/editor/domModel.js",
  "./js/editor/inlineEngine.js",
  "./js/editor/clipboardEngine.js",
  "./js/editor/blockEngine.js",
  "./js/editor/historyEngine.js",
  "./js/services/authService.js",
  "./js/services/folderService.js",
  "./js/services/noteService.js",
  "./js/services/pwaService.js",
  "./js/services/themeService.js",
  "./js/state/store.js",
  "./js/ui/authView.js",
  "./js/ui/homeView.js",
  "./js/ui/editorView.js",
  "./js/ui/lockModal.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

const FIREBASE_SDK_URLS = [
  "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js",
  "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js",
  "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_FILES)),
      caches.open(FIREBASE_SDK_CACHE).then((cache) =>
        Promise.allSettled(
          FIREBASE_SDK_URLS.map((url) =>
            cache.match(url).then((hit) => (hit ? hit : cache.add(url)))
          )
        )
      )
    ])
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  const keep = new Set([CACHE_NAME, FIREBASE_SDK_CACHE]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => !keep.has(key))
          .map((oldKey) => caches.delete(oldKey))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Never intercept Firestore or Firebase Auth API traffic
  if (url.hostname.endsWith("googleapis.com")) {
    return;
  }

  // Keep Firebase Web SDK modules in their own persistent cache so app bumps never break offline boot
  if (
    url.origin === "https://www.gstatic.com" &&
    url.pathname.startsWith("/firebasejs/")
  ) {
    event.respondWith(
      caches.open(FIREBASE_SDK_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res.ok) {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Same-origin app files: Cache-First with network fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
            }
            return res;
          })
          .catch(() => {
            if (req.mode === "navigate") {
              return caches.match("./index.html");
            }
          });
      })
    );
  }
});
