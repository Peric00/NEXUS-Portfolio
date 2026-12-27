// Fallback clean-up of the old Blazor app's offline support, in case a browser
// reaches the new app while an old service worker registration or its caches remain.
// The new app does not use a service worker of its own.
export async function removeLegacyServiceWorker(): Promise<void> {
  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((r) => r.unregister()));
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith("offline-cache-")).map((k) => caches.delete(k)));
    }
  } catch {
    // Storage can be unavailable (private mode); nothing to clean up then.
  }
}
