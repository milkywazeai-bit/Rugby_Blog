const CACHE = "supp-shell-v34";
const SHELL = ["./", "index.html", "styles.css", "app.js", "manifest.webmanifest", "icons/icon-192.png", "icons/logo-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first so a new deploy shows up right away; the cache only covers being offline.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/__/")) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || caches.match("index.html")))
  );
});

// Meal reminders pushed by the server while the app is closed.
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  // Meal reminders carry a "먹었어요" button (Android; iPhone shows none and just opens the app).
  const take = d.meal ? { meal: d.meal, day: d.day } : null;
  e.waitUntil(self.registration.showNotification(d.title || "Cho's Vitaday", {
    body: d.body || "", tag: d.tag || "vitaday", renotify: true,
    icon: "icons/icon-192.png", badge: "icons/badge-96.png",
    actions: take ? [{ action: "take", title: "먹었어요" }] : [],
    data: { url: d.url || "./", tab: d.tab || "", take }
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  const take = e.action === "take" ? data.take : null;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = all.find((c) => c.url.startsWith(self.registration.scope));
    if (open) {
      // Already open: tell the page what was tapped instead of reloading it.
      if (take || data.tab) open.postMessage({ type: "notification", take, tab: data.tab });
      await open.focus();
      return;
    }
    await self.clients.openWindow(take ? `./?take=${encodeURIComponent(take.meal)}&day=${encodeURIComponent(take.day)}` : (data.url || "./"));
  })());
});
