/* global self, URL, indexedDB, Response, fetch, Request */

const SHARE_DB_NAME = "shiguang_share_target";
const SHARE_STORE_NAME = "incoming";
const SHARE_RECORD_KEY = "latest";

function storeSharePayload(payload) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
      tx.objectStore(SHARE_STORE_NAME).put(payload, SHARE_RECORD_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
    req.onerror = () => reject(req.error);
  });
}

// Wait for explicit user confirmation before taking control so active tabs never hit mismatched chunks.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// Never wipe IndexedDB offline queues during service worker activation.
self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.resolve());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/api/") ||
      url.pathname === "/ws" ||
      url.pathname.startsWith("/share/"))
  ) {
    event.respondWith(fetch(new Request(event.request, { cache: "no-store" })));
    return;
  }
  if (
    event.request.method === "POST" &&
    url.origin === self.location.origin &&
    url.pathname === "/stream/share-target"
  ) {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const title = String(formData.get("title") || "").trim() || null;
          const text = String(formData.get("text") || "").trim();
          const sharedUrl = String(formData.get("url") || "").trim() || null;
          const files = formData
            .getAll("files")
            .filter((item) => typeof item !== "string" && item.size > 0);
          await storeSharePayload({ title, text, url: sharedUrl, files });
        } catch {
          // Ignore malformed share payloads and still land on /stream.
        }
        return Response.redirect("/stream?shared=1", 303);
      })(),
    );
    return;
  }
  if (event.request.mode === "navigate" && url.origin === self.location.origin) {
    event.respondWith(
      fetch(new Request(event.request, { cache: "no-store" })).catch(() =>
        fetch(new Request("/", { cache: "no-store" })),
      ),
    );
  }
});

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
