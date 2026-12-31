import { expect, test } from "bun:test";
import { bootstrapFailureMessage } from "./device-provisioning";

test("a signed-out bootstrap failure points at sign-in", () => {
  expect(bootstrapFailureMessage("authentication_required")).toBe(
    "Sign in before setting up this browser.",
  );
});

test("a conflicting bootstrap keeps the plain retry line", () => {
  expect(bootstrapFailureMessage("state_conflict")).toBe(
    "We couldn't set up this browser. Try again.",
  );
});

test("an unavailable server names the retry", () => {
  expect(bootstrapFailureMessage("service_unavailable")).toBe(
    "The server couldn't finish setting up this browser right now. Try again in a moment.",
  );
});

test("a rate-limited bootstrap tells the browser to wait", () => {
  expect(bootstrapFailureMessage("rate_limited")).toBe(
    "The server is limiting requests from this browser right now. Wait a moment, then try again.",
  );
});

test("a rate-limited bootstrap names the retry window when the server sends one", () => {
  expect(bootstrapFailureMessage("rate_limited", 30)).toBe(
    "The server is limiting requests from this browser right now. Try again in 30 seconds.",
  );
});

test("a revoked device points at the Devices list", () => {
  expect(bootstrapFailureMessage("device_not_active")).toBe(
    "This browser's device is no longer active on the server. It may have been revoked; check the Devices list, then try again.",
  );
});

test("an incompatible server names browser compatibility", () => {
  for (const code of [
    "unsupported_api_version",
    "unsupported_crypto_suite",
    "unsupported_crypto_runtime",
  ] as const)
    expect(bootstrapFailureMessage(code)).toBe(
      "This server uses an API or cryptography this browser can't use. Try a current version of your browser.",
    );
});

test("an invalid bootstrap asks for a retry", () => {
  for (const code of ["invalid_request", "invalid_crypto_object"] as const)
    expect(bootstrapFailureMessage(code)).toBe(
      "The server didn't accept this browser's setup. Try again; if it keeps happening, this browser may not be compatible with the server.",
    );
});

test("an unknown or missing code falls back to a neutral retry", () => {
  for (const code of [null, "some_future_code"] as const)
    expect(bootstrapFailureMessage(code)).toBe(
      "We couldn't set up this browser. Try again; if it keeps failing, the server or your connection may be the problem.",
    );
});

test("repair of an initialized project never publishes a fresh random epoch key", async () => {
  const { createBrowserDeviceStorage, createDeviceBootstrap, uuidToBytes } =
    await import("@dotrelay/client");
  const { e2eWorkspaceBoundary } = await import("./workspace-boundary");
  const { browserDeviceIdKey } = await import("./browser-storage");
  const { repairStaleEpoch } = await import("./device-provisioning");
  const pin = {
    origin: "https://relay.example",
    serverProfileId: crypto.randomUUID(),
  };
  const userId = crypto.randomUUID();
  const bootstrap = await createDeviceBootstrap({ pin, userId });
  const storage = createBrowserDeviceStorage(pin);
  await storage.save(bootstrap.bundle);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const entries = new Map([
    [browserDeviceIdKey(pin.origin, pin.serverProfileId), bootstrap.deviceId],
  ]);
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: { getItem: (key: string) => entries.get(key) ?? null },
    },
  });
  const originalFetch = globalThis.fetch;
  const initial = e2eWorkspaceBoundary("hosted");
  const boundary = {
    ...initial,
    profile: { ...initial.profile, ...pin },
    session: { ...initial.session, userId },
    device: {
      ...initial.device,
      active: true,
      id: bootstrap.deviceId,
      encryptionPublicKey: Buffer.from(bootstrap.x25519PublicKey).toString(
        "hex",
      ),
    },
    grantsReady: false,
    epochCurrent: false,
    peerDevices: [],
  };
  let mutations = 0;
  const messages: unknown[] = [];
  const { fixtureDeviceProof, fixtureDeviceProofChallenge } =
    await import("./fixture-device-proof");
  const fixtureSetting = process.env.DOTRELAY_WORKSPACE_FIXTURE;
  process.env.DOTRELAY_WORKSPACE_FIXTURE = "1";
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    // Getting a Device proof (ADR 0020) changes nothing on the service.
    if (String(url).endsWith("/api/v1/devices/proofs/challenges"))
      return fixtureDeviceProofChallenge();
    if (String(url).endsWith("/api/v1/devices/proofs"))
      return fixtureDeviceProof(new Request(String(url), init));
    if (init?.method === "POST") mutations++;
    return Response.json(boundary);
  }) as typeof fetch;
  try {
    await repairStaleEpoch({
      apiOrigin: pin.origin,
      profileId: "hosted",
      boundary,
      selectedEnvironmentId: null,
      environmentId: null,
      selectedTeamName: null,
      onMessage: (message) => {
        messages.push(message);
      },
      onInProgress: () => {},
      onCommit: () => {},
      onOffline: () => {},
      onReplacementNeeded: () => {},
    });
    expect(mutations).toBe(0);
    expect(
      messages.some(
        (message) =>
          typeof message === "string" &&
          message.includes("Recover the existing project key"),
      ),
    ).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
    if (fixtureSetting === undefined)
      delete process.env.DOTRELAY_WORKSPACE_FIXTURE;
    else process.env.DOTRELAY_WORKSPACE_FIXTURE = fixtureSetting;
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
    await storage.remove({ pin, deviceId: uuidToBytes(bootstrap.deviceId) });
  }
});

test("repair proposes replacement when a refreshed boundary revokes the Device", async () => {
  const { e2eWorkspaceBoundary } = await import("./workspace-boundary");
  const { repairStaleEpoch } = await import("./device-provisioning");
  const boundary = e2eWorkspaceBoundary("hosted", {
    deviceId: crypto.randomUUID(),
  });
  const originalFetch = globalThis.fetch;
  let replacements = 0;
  let mutations = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") mutations++;
    return Response.json({
      ...boundary,
      device: { ...boundary.device, active: false },
    });
  }) as typeof fetch;
  try {
    await repairStaleEpoch({
      apiOrigin: boundary.profile.origin,
      profileId: "hosted",
      boundary,
      selectedEnvironmentId: null,
      environmentId: null,
      selectedTeamName: null,
      onMessage: () => {},
      onInProgress: () => {},
      onCommit: () => {},
      onOffline: () => {},
      onReplacementNeeded: () => {
        replacements++;
      },
    });
    expect(replacements).toBe(1);
    expect(mutations).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Sets up a browser that already remembers an older Device, against a server
// that answers the bootstrap with `reply`.
const setUpBrowser = async (reply: () => Response) => {
  const { createBrowserDeviceStorage, uuidToBytes } =
    await import("@dotrelay/client");
  const { e2eWorkspaceBoundary } = await import("./workspace-boundary");
  const { browserDeviceIdKey } = await import("./browser-storage");
  const { provisionBrowserDevice } = await import("./device-provisioning");
  await import(
    // @ts-expect-error The fake is a plain script without types.
    "../../../packages/client/src/storage/fake-indexeddb.js"
  );
  const fake = (
    globalThis as unknown as {
      __dotrelayFakeIndexedDb: { install: () => void; uninstall: () => void };
    }
  ).__dotrelayFakeIndexedDb;
  fake.install();
  const pin = {
    origin: "https://relay.example",
    serverProfileId: crypto.randomUUID(),
  };
  const key = browserDeviceIdKey(pin.origin, pin.serverProfileId);
  const previous = crypto.randomUUID();
  const entries = new Map([[key, previous]]);
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (name: string) => entries.get(name) ?? null,
        setItem: (name: string, value: string) => entries.set(name, value),
        removeItem: (name: string) => entries.delete(name),
      },
    },
  });
  const initial = e2eWorkspaceBoundary("hosted");
  const originalFetch = globalThis.fetch;
  let created = "";
  let message: unknown = null;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    created = (JSON.parse(String(init?.body)) as { deviceId: string }).deviceId;
    return reply();
  }) as typeof fetch;
  try {
    await provisionBrowserDevice({
      apiOrigin: pin.origin,
      profileId: "hosted",
      boundary: {
        ...initial,
        profile: { ...initial.profile, ...pin },
        session: { ...initial.session, userId: crypto.randomUUID() },
      },
      selectedProjectId: null,
      selectedTeamId: null,
      selectedTeamName: null,
      selectedEnvironmentId: null,
      environmentId: null,
      pendingEnrollment: {
        get: () => undefined,
        set: () => {},
        delete: () => {},
      },
      durableBrowserDevice: { add: () => {} },
      onMessage: (next) => {
        message = next;
      },
      onInProgress: () => {},
      onCommit: () => {},
      onOffline: () => {},
    });
    const keysSaved = await createBrowserDeviceStorage(pin)
      .load({ pin, deviceId: uuidToBytes(created) })
      .then(
        () => true,
        () => false,
      );
    return { stored: entries.get(key), created, previous, keysSaved, message };
  } finally {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(globalThis, "window");
    fake.uninstall();
  }
};

test("a Device whose setup reply was lost can still be used after a reload", async () => {
  const result = await setUpBrowser(() => {
    throw new TypeError("Failed to fetch");
  });
  expect(result.message).toContain("couldn't reach the server");
  expect(result.stored).toBe(result.created);
  expect(result.keysSaved).toBe(true);
});

test("a refused setup keeps the Device this browser remembered", async () => {
  const result = await setUpBrowser(() =>
    Response.json({ code: "state_conflict" }, { status: 409 }),
  );
  expect(result.message).toContain("already set up on another device");
  expect(result.stored).toBe(result.previous);
});
