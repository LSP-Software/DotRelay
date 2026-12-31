import { createBrowserDeviceStorage, uuidToBytes } from "@dotrelay/client";
import { browserAccountKeyPrefix } from "./browser-account-key";
import { gettingStartedDismissedKey } from "./getting-started";

const STORAGE_PROBE_KEY = "dotrelay.browser-storage-probe";

/**
 * Where this browser keeps its Device id. With `userId` it is the entry of
 * one account, a comma-separated list with the newest id first, for a browser
 * whose own entry is already taken.
 */
export const browserDeviceIdKey = (
  origin: string,
  serverProfileId: string,
  userId?: string,
): string =>
  `dotrelay.browser-device:${origin}:${serverProfileId}${userId ? `:${userId}` : ""}`;

export const readStoredBrowserDeviceId = (
  origin: string,
  serverProfileId: string,
): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(
      browserDeviceIdKey(origin, serverProfileId),
    );
  } catch {
    return null;
  }
};

const accountDeviceIds = (
  origin: string,
  serverProfileId: string,
  userId: string,
): readonly string[] => {
  if (typeof window === "undefined") return [];
  try {
    const entry = window.localStorage.getItem(
      browserDeviceIdKey(origin, serverProfileId, userId),
    );
    return entry?.split(",").filter((id) => id !== "") ?? [];
  } catch {
    return [];
  }
};

/**
 * The Devices this browser remembers that may be the signed-in account's, in
 * the order to try them: the account's own first, because the browser's entry
 * may be another account's.
 */
export const storedBrowserDeviceIds = (
  origin: string,
  serverProfileId: string,
  userId: string | undefined,
): readonly string[] => {
  const shared = readStoredBrowserDeviceId(origin, serverProfileId);
  return [
    ...new Set([
      ...(userId ? accountDeviceIds(origin, serverProfileId, userId) : []),
      ...(shared === null ? [] : [shared]),
    ]),
  ];
};

const writeEntry = (key: string, value: string): void => {
  if (typeof window === "undefined")
    throw new Error("browser local storage is unavailable");
  window.localStorage.setItem(key, value);
  if (window.localStorage.getItem(key) !== value)
    throw new Error("browser local storage could not keep the Device id");
};

/**
 * Persists the Device id that lets a fresh page load find this browser's
 * Device. Throws when local storage is denied, exhausted, or otherwise unable
 * to hold the id, so callers never report a durable enrollment that a reload
 * would forget.
 */
export const writeStoredBrowserDeviceId = (
  origin: string,
  serverProfileId: string,
  deviceId: string,
): void => writeEntry(browserDeviceIdKey(origin, serverProfileId), deviceId);

/**
 * Remembers a Device of `userId` without dropping any id already stored: each
 * may be the only way back to a working Device, of this account or another.
 * Throws like writeStoredBrowserDeviceId. It must stay synchronous: two tabs
 * could otherwise both find the browser unused and replace each other's id.
 */
export const rememberBrowserDevice = (
  origin: string,
  serverProfileId: string,
  userId: string,
  deviceId: string,
): void => {
  const shared = readStoredBrowserDeviceId(origin, serverProfileId);
  if (shared === deviceId) return;
  const own = accountDeviceIds(origin, serverProfileId, userId);
  if (shared === null && own.length === 0)
    writeStoredBrowserDeviceId(origin, serverProfileId, deviceId);
  else
    writeEntry(
      browserDeviceIdKey(origin, serverProfileId, userId),
      [deviceId, ...own.filter((id) => id !== deviceId)].join(","),
    );
};

/**
 * Forgets one Device of `userId`, and no other, when the server refused to
 * create it or no longer accepts it.
 */
export const removeStoredBrowserDeviceId = (
  origin: string,
  serverProfileId: string,
  userId: string,
  deviceId: string,
): void => {
  try {
    if (readStoredBrowserDeviceId(origin, serverProfileId) === deviceId)
      window.localStorage.removeItem(
        browserDeviceIdKey(origin, serverProfileId),
      );
    const own = accountDeviceIds(origin, serverProfileId, userId);
    if (!own.includes(deviceId)) return;
    const key = browserDeviceIdKey(origin, serverProfileId, userId);
    const rest = own.filter((id) => id !== deviceId);
    if (rest.length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, rest.join(","));
  } catch {
    // An id the server doesn't accept is only tried again.
  }
};

export const probeBrowserLocalStorage = (): boolean => {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(STORAGE_PROBE_KEY, "probe");
    const ok = window.localStorage.getItem(STORAGE_PROBE_KEY) === "probe";
    window.localStorage.removeItem(STORAGE_PROBE_KEY);
    return ok;
  } catch {
    return false;
  }
};

// The IndexedDB databases that hold this browser's Device keys and its
// Server Profile trust pins (see @dotrelay/client's browser storage).
const DOTRELAY_DATABASES = ["dotrelay-device", "dotrelay-profile-pins"];

const deleteDatabase = (factory: IDBFactory, name: string): Promise<void> =>
  new Promise((resolve) => {
    try {
      const request = factory.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      // Another tab holding the database open delays deletion until it
      // closes; the sign-out navigation closes this tab's connections.
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });

/**
 * Removes everything this browser keeps for DotRelay: the sealed copy of the
 * Account Master Key, the Device keys and id, trust pins, and pending
 * publication journals. Signing out alone leaves them so the next sign-in
 * restores the same browser; on a shared computer, the next person who
 * signs in to the same GitHub account would get the unlocked account, so
 * "forget this browser" clears it all. The next sign-in enrolls a new
 * Device and needs a Recovery Code, a transfer, or a passkey to unlock.
 */
export const forgetThisBrowser = async (): Promise<void> => {
  if (typeof window !== "undefined") {
    try {
      const storage = window.localStorage;
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key?.startsWith("dotrelay.") || key?.startsWith("dotrelay-"))
          keys.push(key);
      }
      for (const key of keys) storage.removeItem(key);
    } catch {
      // Storage is unavailable; there is nothing to clear.
    }
  }
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (factory)
    await Promise.all(
      DOTRELAY_DATABASES.map((name) => deleteDatabase(factory, name)),
    );
};

const storageKeys = (prefix: string): readonly string[] => {
  const storage = window.localStorage;
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
};

/**
 * Forgets a deleted account and leaves the other accounts in this browser
 * working. The browser's shared Device entry may be another account's, so it
 * goes only when its keys say it is the deleted account's. When no account is
 * left, everything goes, as in forgetThisBrowser.
 */
export const forgetDeletedAccount = async ({
  origin,
  serverProfileId,
  userId,
  deviceId,
}: Readonly<{
  readonly origin: string;
  readonly serverProfileId: string;
  readonly userId: string;
  readonly deviceId: string | null | undefined;
}>): Promise<void> => {
  if (typeof window === "undefined") return;
  const pin = { origin, serverProfileId };
  const storage = createBrowserDeviceStorage(pin);
  const isOwn = async (id: string): Promise<boolean> => {
    try {
      const bundle = await storage.load({ pin, deviceId: uuidToBytes(id) });
      const owner = uuidToBytes(userId);
      return (
        bundle.userId.length === owner.length &&
        bundle.userId.every((byte, index) => byte === owner[index])
      );
    } catch {
      return false;
    }
  };
  try {
    const accountKeys = browserAccountKeyPrefix(
      origin,
      serverProfileId,
      userId,
    );
    const shared = readStoredBrowserDeviceId(origin, serverProfileId);
    const own = new Set([
      ...(deviceId ? [deviceId] : []),
      ...accountDeviceIds(origin, serverProfileId, userId),
      ...storageKeys(accountKeys).map((key) => key.slice(accountKeys.length)),
    ]);
    if (shared !== null && !own.has(shared) && (await isOwn(shared)))
      own.add(shared);

    const local = window.localStorage;
    for (const key of [
      ...storageKeys(accountKeys),
      ...storageKeys("dotrelay-publication:").filter((key) =>
        [...own].some((id) => key.includes(`:${id}:`)),
      ),
      browserDeviceIdKey(origin, serverProfileId, userId),
      gettingStartedDismissedKey(userId),
    ])
      local.removeItem(key);
    if (shared !== null && own.has(shared))
      local.removeItem(browserDeviceIdKey(origin, serverProfileId));

    if (storageKeys("dotrelay.browser-device:").length === 0) {
      await forgetThisBrowser();
      return;
    }
    for (const id of own)
      try {
        await storage.remove({ pin, deviceId: uuidToBytes(id) });
      } catch {
        // Not a Device id, or already gone. The others still have to go.
      }
  } catch {
    // Storage is unavailable; there is nothing to clear.
  }
};
