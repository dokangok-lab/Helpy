// Service Worker für „Erledigt!“: Mitteilungen + offline nutzbar
const CACHE = 'erledigt-v0.13';
const STIMMEN = 'erledigt-stimmen-1';  // bleibt bei Updates erhalten; Zahl nur erhöhen, wenn neue Aufnahmen kommen
const DATEIEN = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(DATEIEN)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== STIMMEN).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Zuerst Netz (damit Updates sofort ankommen), offline aus dem Cache
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // Stimmen ändern sich nicht: einmal laden, danach immer aus dem Speicher (auch offline)
  if (/\/stimme-\w+\.mp3$/.test(new URL(e.request.url).pathname)) {
    e.respondWith(caches.open(STIMMEN).then(async c => {
      const da = await c.match(e.request.url);
      if (da) return da;
      const r = await fetch(e.request.url);
      if (r.status === 200) await c.put(e.request.url, r.clone());
      return r;
    }));
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then(r => { const kopie = r.clone(); caches.open(CACHE).then(c => c.put(e.request, kopie)); return r; })
      .catch(() => caches.match(e.request))
  );
});

// Erinnerung vom eigenen Server (kommt auch, wenn die App geschlossen ist)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { titel: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.titel || 'Erledigt!', {
    body: d.text || '',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.id || 'erledigt',
    data: { id: d.id || null },
  }));
});

// Tipp auf eine Mitteilung öffnet die App
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(fenster => {
      for (const f of fenster) if ('focus' in f) return f.focus();
      return self.clients.openWindow('./');
    })
  );
});
