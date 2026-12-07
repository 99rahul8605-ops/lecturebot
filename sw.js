// Self-unregistering worker: removes any stale third-party SW registration safely.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(self.registration.unregister().catch(function () {}));
});
