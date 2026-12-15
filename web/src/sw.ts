/**
 * The Shipyard service worker, built to /sw.js (see vite.config.ts). It only handles clicks on the
 * notifications web/src/lib/notify.ts shows: it focuses a Shipyard tab, or opens one, at the URL in
 * the notification's data. It makes no API calls: the owner token stays in the page.
 */

// The DOM lib has no service worker types, and adding the WebWorker lib clashes with it.
interface WindowClientLike {
  url: string;
  focus(): Promise<unknown>;
  navigate(url: string): Promise<unknown>;
}
interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface NotificationClickEvent extends ExtendableEventLike {
  notification: Notification;
}
interface ServiceWorkerScope {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener(type: "install" | "activate", listener: (event: ExtendableEventLike) => void): void;
  addEventListener(type: "notificationclick", listener: (event: NotificationClickEvent) => void): void;
}

const sw = self as unknown as ServiceWorkerScope;

// Take over open tabs at once, so a click can navigate them (only a controlled tab can be navigated).
sw.addEventListener("install", (event) => event.waitUntil(sw.skipWaiting()));
sw.addEventListener("activate", (event) => event.waitUntil(sw.clients.claim()));

sw.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = (event.notification.data as { url?: unknown } | null)?.url;
  const url = new URL(typeof path === "string" ? path : "/", sw.location.origin).href;
  event.waitUntil(
    sw.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (tabs) => {
      const tab = tabs[0];
      if (!tab) return sw.clients.openWindow(url);
      await tab.focus();
      if (tab.url !== url) await tab.navigate(url).catch(() => sw.clients.openWindow(url));
    }),
  );
});

export {};
