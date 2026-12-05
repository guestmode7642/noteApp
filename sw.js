const CACHE_NAME = "notevault-v20";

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

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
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

  // Cache Firebase Web SDK modules from gstatic.com so imports work 100% offline
  if (
    url.origin === "https://www.gstatic.com" &&
    url.pathname.startsWith("/firebasejs/")
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      })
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
