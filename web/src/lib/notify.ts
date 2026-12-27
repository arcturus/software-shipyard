import type { Activity, QueueItem } from "../../../src/core/types";
import { api } from "../api";

/**
 * Browser notifications for what needs the owner: new specs, changes and budget items in the
 * queue, and failed, budget-stopped or agent-moved work and a policy pass started by itself in the activity log. Runs from the
 * sidebar's refresh while a Shipyard tab is open; clicks are handled by the service worker (sw.ts).
 */

export interface Note {
  /** Seen-list key, also used as the notification tag so two tabs replace rather than repeat. */
  key: string;
  title: string;
  body: string;
  url: string;
}

const MAX_SEEN = 500;
const SEEN_QUEUE = "shipyard.notify.seenQueue";
const SEEN_ACTIVITY = "shipyard.notify.seenActivity";
const QUEUE_TITLES: Partial<Record<QueueItem["kind"], string>> = {
  spec: "A spec is ready for review",
  change: "A change is ready for review",
  budget: "A job reached its budget",
};
const enc = encodeURIComponent;

export function queueNotes(items: QueueItem[]): Note[] {
  return items.flatMap((item) => {
    const title = QUEUE_TITLES[item.kind];
    if (!title || item.status !== "pending") return [];
    return [{ key: `queue:${item.projectId}/${item.id}`, title, body: item.title, url: `/queue/${enc(item.projectId)}/${enc(item.id)}` }];
  });
}

export function activityNotes(entries: Activity[]): Note[] {
  return entries.flatMap((a): Note[] => {
    const key = `activity:${a.at}|${a.action}|${a.subject ?? ""}`;
    const id = a.ref?.id ?? a.subject ?? "";
    const where = a.projectId ? `${a.projectId}: ` : "";
    if (a.action === "job.failed" || a.action === "job.stopped-budget") {
      const title = a.action === "job.failed" ? "A job failed" : "A job stopped at its budget";
      return [{ key, title, body: `${where}${a.detail ?? id}`, url: `/jobs/${enc(id)}` }];
    }
    // The policy pass a map pass started by itself, on the owner's earlier choice.
    if (a.action === "job.started" && a.actor.kind === "system" && a.actor.id === "automation" && a.detail?.startsWith("relearn-policy")) {
      return [{ key, title: "The policy pass started by itself", body: `${where}${a.detail}`, url: `/jobs/${enc(id)}` }];
    }
    // The owner's own moves are not news to them.
    if (a.action === "work.status" && a.actor.kind !== "human" && a.projectId) {
      return [{ key, title: "A work item moved", body: `${where}${id}: ${a.detail ?? ""}`, url: `/projects/${enc(a.projectId)}/work/${enc(id)}` }];
    }
    return [];
  });
}

/**
 * The notes not seen before, and the seen list to store. With no list yet (first run in this
 * browser) nothing is shown: what exists now only becomes the starting point.
 */
export function unseen(notes: Note[], seen: string[] | null): { show: Note[]; seen: string[] } {
  const known = new Set(seen ?? []);
  const fresh = notes.filter((n) => !known.has(n.key));
  return { show: seen === null ? [] : fresh, seen: [...(seen ?? []), ...fresh.map((n) => n.key)].slice(-MAX_SEEN) };
}

function readSeen(storageKey: string): string[] | null {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : null;
  } catch {
    return null;
  }
}

/** Reads, compares and writes in one synchronous step, so overlapping refreshes cannot notify twice. */
function notifyNew(storageKey: string, notes: Note[]): void {
  const { show, seen } = unseen(notes, readSeen(storageKey));
  try {
    localStorage.setItem(storageKey, JSON.stringify(seen));
  } catch {
    return; // Without a stored list every refresh would look new.
  }
  for (const note of show) void display(note);
}

export function notificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

/** "default" means undecided: the sidebar then offers to turn notifications on. */
export function notificationPermission(): NotificationPermission | "unsupported" {
  return notificationsSupported() ? Notification.permission : "unsupported";
}

/** Asks the browser for permission and returns the answer. */
export async function requestNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (!notificationsSupported()) return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/** Registers the service worker that handles notification clicks. Not built by the dev server. */
export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || import.meta.env.DEV) return;
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
}

async function display(note: Note): Promise<void> {
  if (!notificationsSupported() || Notification.permission !== "granted") return;
  const options: NotificationOptions = { body: note.body, tag: note.key, data: { url: note.url } };
  try {
    const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (registration) {
      await registration.showNotification(note.title, options);
      return;
    }
    // No service worker (the dev server does not build one): the page handles the click itself.
    const shown = new Notification(note.title, options);
    shown.onclick = () => {
      window.focus();
      window.location.assign(note.url);
    };
  } catch {
    // A notification that cannot be shown is not worth an error in the page.
  }
}

/** Notifies for new items in the pending queue the sidebar's refresh already fetched. */
export function notifyQueue(pending: QueueItem[]): void {
  notifyNew(SEEN_QUEUE, queueNotes(pending));
}

/** Checks the latest activity for news. Called from the sidebar's refresh. */
export function checkActivity(): void {
  api
    .listActivity({ limit: 50 })
    .then((entries) => notifyNew(SEEN_ACTIVITY, activityNotes(entries)))
    .catch(() => undefined);
}
