/* global self, URL */

function destination(path) {
  const url = new URL(path || "/chat", self.location.origin);
  return url.origin === self.location.origin ? url.href : self.location.origin + "/chat";
}

self.addEventListener("push", (event) => {
  if (!event.data) return;
  try {
    const { title, body, tag, url } = event.data.json();
    if (!title || !tag) return;
    event.waitUntil(
      self.registration.showNotification(title, {
        body,
        tag,
        data: { url: destination(url) },
      }),
    );
  } catch {
    // Ignore malformed payloads.
  }
});

async function openNotification(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) {
    if (new URL(client.url).origin !== self.location.origin) continue;
    try {
      const target = client.url === url ? client : await client.navigate(url);
      if (target) return await target.focus();
    } catch {
      // A tab may have closed since matchAll.
    }
  }
  return self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openNotification(destination(event.notification.data?.url)));
});
