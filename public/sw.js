// Self-unregistering worker: removes any stale third-party SW registration safely.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(
    self.registration.unregister().then(function () {
      return self.clients.matchAll({ type: 'window' });
    }).then(function (clients) {
      clients.forEach(function (c) { c.navigate(c.url); });
    }).catch(function () {})
  );
});
