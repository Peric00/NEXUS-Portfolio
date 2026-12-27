// Retires the old Blazor app's service worker.
// Browsers that visited the old app have a worker registered at /service-worker.js
// that serves a cached index.html. When they next visit, the browser fetches this
// file (the old app registered it with updateViaCache: 'none'), installs it, and it:
//   1. takes over immediately,
//   2. deletes every cache the old app created,
//   3. unregisters itself,
//   4. reloads open tabs once so they load the new app from the network.
// It has no fetch handler, so it never serves or caches anything.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
    await self.registration.unregister();
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    await Promise.all(windows.map((client) => client.navigate(client.url).catch(() => undefined)));
  })());
});
