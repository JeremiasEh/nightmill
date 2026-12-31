/** Push messages on this device: what the browser offers, and turning them on and off. */

/** Where the id of this device's subscription is kept, to tell it apart from the person's others. */
const KEY = "nightmill.push";

declare global {
  interface Window {
    /** Set in nightmill's Mac app, which has notifications of its own. */
    nightmillApp?: boolean;
  }
}

/**
 * `ready`: it can get messages. `install`: on an iPhone or iPad, only once
 * nightmill is on the home screen. `app`: the Mac app, with notifications of
 * its own. `unsupported`: this browser cannot.
 */
export type PushSupport = "ready" | "install" | "app" | "unsupported";

export function pushSupport(): PushSupport {
  if (window.nightmillApp) return "app";
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return "ready";
  }
  const apple =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return apple ? "install" : "unsupported";
}

/** What the person sees this device as, such as "iPhone · Safari". */
export function deviceLabel(agent = navigator.userAgent): string {
  const system = /iPhone/.test(agent)
    ? "iPhone"
    : /iPad/.test(agent)
      ? "iPad"
      : /Android/.test(agent)
        ? "Android"
        : /Mac OS X|Macintosh/.test(agent)
          ? "Mac"
          : /Windows/.test(agent)
            ? "Windows"
            : /Linux/.test(agent)
              ? "Linux"
              : "Device";
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\/|FxiOS/.test(agent)
      ? "Firefox"
      : /Chrome\/|CriOS/.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : "Browser";
  return `${system} · ${browser}`;
}

/** The id this device's subscription got, if it has one. */
export function thisDevice(): string | null {
  return localStorage.getItem(KEY);
}

function bytes(base64url: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64url.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(new ArrayBuffer(text.length));
  for (let index = 0; index < text.length; index++) out[index] = text.charCodeAt(index);
  return out;
}

/**
 * Asks the person, then subscribes this browser with the server's key.
 * `save` sends the subscription to nightmill and gives its id.
 */
export async function turnOn(
  publicKey: string,
  save: (subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    label: string;
  }) => Promise<{ id: string }>,
): Promise<void> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(
      "The browser does not allow nightmill to send messages: allow them in its settings for this site.",
    );
  }
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  // Another server key before, such as after a new secrets key: that subscription is no use.
  const before = await registration.pushManager.getSubscription();
  if (before) await before.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: bytes(publicKey),
  });
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) {
    throw new Error("The browser gave no address for its messages.");
  }
  const { id } = await save({
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    label: deviceLabel(),
  });
  localStorage.setItem(KEY, id);
}

/** Unsubscribes this browser; `remove` takes it off nightmill's list. */
export async function turnOff(remove: (id: string) => Promise<void>): Promise<void> {
  const id = thisDevice();
  const registration = await navigator.serviceWorker?.getRegistration("/");
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
  localStorage.removeItem(KEY);
  if (id !== null) await remove(id).catch(() => undefined);
}
