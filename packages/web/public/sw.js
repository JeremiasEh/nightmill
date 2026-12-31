// nightmill's service worker: it shows push messages and opens what they are about.
// It caches nothing: the web interface always comes from the server.

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    // Not from nightmill: shown as it is, without a link.
  }
  event.waitUntil(
    self.registration.showNotification(String(message.title ?? "nightmill"), {
      body: typeof message.body === "string" ? message.body : "",
      tag: typeof message.tag === "string" ? message.tag : undefined,
      icon: "/icon-192.png",
      data: { url: typeof message.url === "string" ? message.url : "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? "/", self.location.origin);
  // Only nightmill's own pages.
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        try {
          await client.focus();
          await client.navigate(url.href);
          return;
        } catch {
          // Not this one: a new window below.
        }
      }
      await self.clients.openWindow(url.href);
    })(),
  );
});
