import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createBrowserDeviceStorage,
  createBrowserProfilePinStore,
  createDeviceBootstrap,
  uuidToBytes,
} from "@dotrelay/client";
import { browserAccountKeyPrefix } from "./browser-account-key";
import {
  browserDeviceIdKey,
  forgetDeletedAccount,
  rememberBrowserDevice,
  storedBrowserDeviceIds,
} from "./browser-storage";
import { gettingStartedDismissedKey } from "./getting-started";

await import(
  // @ts-expect-error The fake is a plain script without types.
  "../../../packages/client/src/storage/fake-indexeddb.js"
);
const fake = (
  globalThis as unknown as {
    __dotrelayFakeIndexedDb: { install: () => void; uninstall: () => void };
  }
).__dotrelayFakeIndexedDb;

const origin = "https://relay.example";
let pin: { origin: string; serverProfileId: string };
let entries: Map<string, string>;

beforeEach(() => {
  fake.install();
  // The fake keeps every database in one map; a trust pin isn't a Device.
  (
    globalThis as unknown as { __fakeIndexedDb: { reset: () => void } }
  ).__fakeIndexedDb.reset();
  pin = { origin, serverProfileId: crypto.randomUUID() };
  entries = new Map([["unrelated", "kept"]]);
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        get length() {
          return entries.size;
        },
        key: (index: number) => [...entries.keys()][index] ?? null,
        getItem: (name: string) => entries.get(name) ?? null,
        setItem: (name: string, value: string) => entries.set(name, value),
        removeItem: (name: string) => entries.delete(name),
      },
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "window");
  fake.uninstall();
});

// An account with a Device in this browser, its sealed key, its trust pins,
// an unfinished publication and a dismissed checklist.
const addAccount = async () => {
  const userId = crypto.randomUUID();
  const { bundle, deviceId } = await createDeviceBootstrap({ pin, userId });
  const storage = createBrowserDeviceStorage(pin);
  await storage.save(bundle);
  await storage.saveAccountTrustPins(uuidToBytes(deviceId), "pins");
  rememberBrowserDevice(origin, pin.serverProfileId, userId, deviceId);
  const own = [
    `${browserAccountKeyPrefix(origin, pin.serverProfileId, userId)}${deviceId}`,
    `dotrelay-publication:x:${pin.serverProfileId}:env:${deviceId}:op`,
    gettingStartedDismissedKey(userId),
  ];
  for (const key of own) entries.set(key, "1");
  return {
    userId,
    deviceId,
    remembered: () =>
      storedBrowserDeviceIds(origin, pin.serverProfileId, userId).includes(
        deviceId,
      ),
    entriesLeft: () => own.filter((key) => entries.has(key)).length,
    hasKeys: () =>
      storage.load({ pin, deviceId: uuidToBytes(deviceId) }).then(
        () => true,
        () => false,
      ),
    trustPins: () => storage.loadAccountTrustPins(uuidToBytes(deviceId)),
  };
};
type Account = Awaited<ReturnType<typeof addAccount>>;

const state = async (account: Account) => ({
  remembered: account.remembered(),
  entries: account.entriesLeft(),
  keys: await account.hasKeys(),
  trustPins: await account.trustPins(),
});
const working = { remembered: true, entries: 3, keys: true, trustPins: "pins" };
const gone = { remembered: false, entries: 0, keys: false, trustPins: null };

const forget = (account: Account, deviceId: string | null = account.deviceId) =>
  forgetDeletedAccount({ ...pin, userId: account.userId, deviceId });

test("deleting the second account keeps the first one working", async () => {
  const first = await addAccount();
  const second = await addAccount();
  await createBrowserProfilePinStore().set(pin);
  await forget(second);
  expect(await state(second)).toEqual(gone);
  expect(await state(first)).toEqual(working);
  expect(await createBrowserProfilePinStore().has(pin)).toBe(true);
  expect(entries.get("unrelated")).toBe("kept");
});

test("deleting the account that owns the browser's entry keeps the other one working", async () => {
  const first = await addAccount();
  const second = await addAccount();
  await forget(first);
  expect(await state(first)).toEqual(gone);
  expect(await state(second)).toEqual(working);
});

test("the account's Device is found by its keys when the server no longer offers it", async () => {
  const first = await addAccount();
  const second = await addAccount();
  entries.delete(
    `${browserAccountKeyPrefix(origin, pin.serverProfileId, first.userId)}${first.deviceId}`,
  );
  await forget(first, null);
  expect(await state(first)).toEqual(gone);
  expect(await state(second)).toEqual(working);
});

test("a Device nothing remembers any more goes too", async () => {
  await addAccount();
  const account = await addAccount();
  const refused = await createDeviceBootstrap({ pin, userId: account.userId });
  const storage = createBrowserDeviceStorage(pin);
  await storage.save(refused.bundle);
  await forget(account);
  await expect(
    storage.load({ pin, deviceId: uuidToBytes(refused.deviceId) }),
  ).rejects.toThrow();
});

test("the keys go even when local storage is denied", async () => {
  const first = await addAccount();
  const second = await addAccount();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      get localStorage() {
        throw new DOMException("local storage is denied", "SecurityError");
      },
    },
  });
  await forget(second);
  expect(await second.hasKeys()).toBe(false);
  expect(await first.hasKeys()).toBe(true);
});

test("an entry whose keys can't be read is kept, and the account still goes", async () => {
  const shared = browserDeviceIdKey(origin, pin.serverProfileId);
  entries.set(shared, "not-a-device-id");
  const account = await addAccount();
  await forget(account);
  expect(await state(account)).toEqual(gone);
  expect(entries.get(shared)).toBe("not-a-device-id");
});

test("deleting the only account clears the whole browser", async () => {
  const account = await addAccount();
  entries.set("dotrelay.cli-package-manager", "bun");
  const deleted: string[] = [];
  (
    globalThis as unknown as {
      indexedDB: { deleteDatabase: (name: string) => unknown };
    }
  ).indexedDB.deleteDatabase = (name) => {
    deleted.push(name);
    const request: { onsuccess?: () => void } = {};
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  await forget(account);
  expect([...entries.keys()]).toEqual(["unrelated"]);
  expect(deleted.sort()).toEqual(["dotrelay-device", "dotrelay-profile-pins"]);
});
