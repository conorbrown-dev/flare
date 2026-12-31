import { notificationsWanted } from "./storage";

// System notifications need a "secure context" (https, or localhost).
// Android Chrome only allows them through a service worker, and iPhone Safari
// only when the site has been added to the home screen (iOS 16.4+).

export const notificationsSupported = () =>
  typeof window !== "undefined" && "Notification" in window && window.isSecureContext;

export const notificationPermission = (): NotificationPermission | "unsupported" =>
  notificationsSupported() ? Notification.permission : "unsupported";

let swReg: ServiceWorkerRegistration | null = null;

export async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try { swReg = await navigator.serviceWorker.register("/sw.js"); } catch { /* notifications fall back to the page */ }
}

// ---- Web Push: notifications while the phone is locked or Flare is closed ----
// Works in Chrome, Firefox and Edge, and on iPhone/iPad only in a home-screen app (iOS 16.4+).

export const pushSupported = () =>
  typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window;

const keyBytes = (key: string) => {
  const b64 = key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (key.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
};

const sameKey = (sub: PushSubscription, key: string) => {
  const current = sub.options?.applicationServerKey;
  if (!current) return true; // the browser doesn't say; assume it's ours
  const a = new Uint8Array(current), b = keyBytes(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
};

/** This browser's existing push subscription for the server's key, or null. Needs no tap. */
export async function existingPushSubscription(key: string): Promise<PushSubscriptionJSON | null> {
  if (!pushSupported()) return null;
  try {
    const reg = swReg ?? (await navigator.serviceWorker.getRegistration());
    const sub = await reg?.pushManager.getSubscription();
    if (!sub || !sameKey(sub, key)) return null;
    return sub.toJSON();
  } catch {
    return null;
  }
}

/**
 * Asks the browser for a push subscription (and for notification permission if needed).
 * Call this straight from a tap: iPhone only allows it in response to one.
 */
export async function subscribePush(key: string): Promise<PushSubscriptionJSON> {
  // Use the registration we already have, so the tap still counts when subscribe() runs.
  const reg = swReg ?? (await navigator.serviceWorker.ready);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  return sub.toJSON();
}

/** Drops this browser's push subscription (every room's lock-screen notifications on this device). */
export async function unsubscribePush(): Promise<void> {
  if (!pushSupported()) return;
  try {
    const reg = swReg ?? (await navigator.serviceWorker.getRegistration());
    await (await reg?.pushManager.getSubscription())?.unsubscribe();
  } catch { /* nothing to drop */ }
}

export async function requestNotifications(): Promise<boolean> {
  if (!notificationsSupported()) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}

/**
 * Shows a system notification, but only when this tab isn't the one being looked at.
 * silent: Flare already played its own message sound, so the system's sound would double it.
 */
export async function notify(title: string, body: string, tag?: string, silent = false, url?: string) {
  if (!notificationsWanted() || notificationPermission() !== "granted") return;
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  await show(title, body, tag, silent, url);
}

/** Shows a notification right away (used by "Send a test notification"). Returns false if the browser refused. */
export async function notifyNow(title: string, body: string) {
  if (notificationPermission() !== "granted") return false;
  return show(title, body, `test-${Date.now()}`);
}

/** url: the page a tap opens (an orbit's own address for a message there); this page if missing. */
async function show(title: string, body: string, tag?: string, silent = false, url?: string): Promise<boolean> {
  // One notification per room (the tag) that updates in place, but re-alerts for each
  // new message. Without renotify, Chrome silently swaps the text and nobody notices.
  const options: NotificationOptions & { renotify?: boolean } = {
    body, tag, renotify: !!tag, icon: "/icon-192.png", badge: "/badge-96.png", data: { url: url ? new URL(url, location.origin).href : location.href },
  };
  if (silent) options.silent = true;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) { await reg.showNotification(title, options); return true; }
  } catch { /* fall through */ }
  try {
    const n = new Notification(title, options);
    n.onclick = () => { window.focus(); n.close(); };
    return true;
  } catch {
    return false; // this browser refuses page notifications
  }
}
