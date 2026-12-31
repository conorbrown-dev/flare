// Service worker: shows notifications (Android Chrome and home-screen apps need it),
// receives Web Push so notifications arrive while the phone is locked or Flare is
// closed, and focuses the chat when one is tapped. No caching.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data?.text() }; }
  const title = data.title || "Flare";
  const url = new URL(data.url || "/", self.location.origin).href;
  // Every push must show a notification (iPhone stops sending pushes to sites that don't).
  // One per room, updated in place, alerting again for each new message.
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || "New message",
    tag: data.tag,
    renotify: !!data.tag,
    // PNG, not SVG: Android can't draw SVG notification icons. The badge is the small
    // status-bar icon, so it's white on transparent (Android keeps only its shape).
    icon: "/icon-192.png",
    badge: "/badge-96.png",
    data: { url },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const existing = windows.find((w) => w.url === url) || windows[0];
      if (existing) {
        if (existing.url !== url && "navigate" in existing) return existing.navigate(url).then((w) => (w || existing).focus());
        return existing.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});

// The browser renewed its push subscription: nothing to do here. The page sends the
// new one to the server the next time the room opens.
