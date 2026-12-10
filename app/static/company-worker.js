"use strict";
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("push", event => {
  let data;
  try {
    data = event.data?.json();
  } catch {
    data = {};
  }
  event.waitUntil(self.registration.showNotification(data?.title || "Техсмысл", {
    body: data?.body || "В рабочей панели есть новое уведомление.",
    tag: data?.tag || "techsmysl-progress",
    icon: "/workspace-assets/company-icon-192.png",
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL("/#notifications", self.location.origin).href;
    for (const window of await self.clients.matchAll({type: "window", includeUncontrolled: true})) {
      if (new URL(window.url).origin === self.location.origin) {
        await window.navigate(target);
        return window.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
