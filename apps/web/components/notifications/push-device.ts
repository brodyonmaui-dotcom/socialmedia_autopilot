// This device's side of Web Push (browser only), shared by the Settings card, the nudge in Review and the keeper.
import { deviceKnownAction, subscribeAction, unsubscribeAction, type PushActionResult } from "../../app/alerts/push-actions.js";
import { deviceLabel, pushSupport, sameServerKey, SW_SCOPE, SW_URL, urlBase64ToUint8Array, type PushSupport } from "./push-client.js";

/** Set by "Turn off on this device" and "Not on this device": nothing switches it on again but a tap. */
const OFF = "ap_push_off";
const KEPT = "ap_push_kept_at";
/** How often an open app makes sure the server still has this phone. */
export const KEEP_EVERY_MS = 12 * 3_600_000;

const flag = {
  get: (k: string) => {
    try {
      return window.localStorage.getItem(k);
    } catch {
      return null; // private window
    }
  },
  set: (k: string, v: string | null) => {
    try {
      if (v === null) window.localStorage.removeItem(k);
      else window.localStorage.setItem(k, v);
    } catch {
      /* private window */
    }
  },
};
export const turnedOffHere = () => flag.get(OFF) === "1";
export const markOffHere = () => flag.set(OFF, "1");

export function readSupport(hasKey: boolean): PushSupport {
  const nav = navigator as Navigator & { standalone?: boolean };
  return pushSupport({
    hasKey,
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    standalone: window.matchMedia("(display-mode: standalone)").matches || nav.standalone === true,
    ios: /iPhone|iPad/.test(navigator.userAgent),
    permission: "Notification" in window ? Notification.permission : null,
  });
}

/** The registration, once it can receive pushes. Not `serviceWorker.ready`: that never answers on /app (outside the scope /app/). */
async function activeWorker(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
  const w = reg.active ? null : (reg.installing ?? reg.waiting);
  if (w)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("service worker didn't start")), 10_000);
      const check = () => {
        if (w.state !== "activated" && w.state !== "redundant") return;
        clearTimeout(t);
        if (w.state === "activated") resolve();
        else reject(new Error("service worker didn't start"));
      };
      w.addEventListener("statechange", check);
      check();
    });
  return reg;
}

/** Subscribes this device, or renews what it has, and files it on the server. The permission must be there already. */
export async function connectDevice(vapidKey: string): Promise<PushActionResult> {
  const reg = await activeWorker();
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameServerKey(sub.options?.applicationServerKey, vapidKey)) {
    await sub.unsubscribe(); // made for older server keys: every push to it is refused
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidKey) });
  const r = await subscribeAction(sub.toJSON(), deviceLabel(navigator.userAgent));
  if (r.ok) {
    flag.set(OFF, null);
    flag.set(KEPT, String(Date.now()));
  }
  return r;
}

/** From a tap only (iOS asks for one): permission, then the subscription. */
export async function turnOn(vapidKey: string): Promise<PushActionResult & { denied?: boolean }> {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return { ok: false, reason: "Notifications weren't allowed.", denied: perm === "denied" };
  return connectDevice(vapidKey);
}

export async function turnOff(): Promise<void> {
  markOffHere();
  const reg = await navigator.serviceWorker.getRegistration(SW_SCOPE);
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  const endpoint = sub.endpoint;
  await sub.unsubscribe();
  await unsubscribeAction(endpoint);
}

/** Is this device really on: allowed here, subscribed here, and still on the server's list? */
export async function isOn(): Promise<boolean> {
  if (!("Notification" in window) || Notification.permission !== "granted") return false;
  const sub = await (await navigator.serviceWorker.getRegistration(SW_SCOPE))?.pushManager.getSubscription();
  return !!sub && deviceKnownAction(sub.endpoint);
}

/**
 * A phone that said yes once stays on: subscriptions end by themselves (logging out everywhere, iOS clearing the app,
 * new server keys), and then nothing buzzes and nothing says so. Quiet: never asks, never shows an error.
 */
export async function keepOn(vapidKey: string, now: number = Date.now()): Promise<void> {
  if (turnedOffHere() || readSupport(true) !== "ok" || Notification.permission !== "granted") return;
  if (now - Number(flag.get(KEPT) ?? 0) < KEEP_EVERY_MS && (await isOn())) return;
  await connectDevice(vapidKey);
}
