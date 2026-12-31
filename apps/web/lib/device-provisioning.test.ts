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

// Sets up a browser once per entry in `replies`, against a server that answers
// each bootstrap with the next one. `previous` is the Device the browser
// already remembers.
const setUpBrowser = async (
  replies: readonly (() => Response)[],
  previous: string | null = null,
) => {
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
  const entries = new Map(previous === null ? [] : [[key, previous]]);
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
  const requests = new Set<string>();
  const stored: (string | undefined)[] = [];
  const pending = new Map<string, never>();
  const userId = crypto.randomUUID();
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (!String(url).endsWith("/devices/bootstrap")) return Response.json({});
    const body = JSON.parse(String(init?.body)) as {
      deviceId: string;
      operationId: string;
    };
    created = body.deviceId;
    requests.add(`${body.operationId} ${body.deviceId}`);
    const reply = replies[stored.length];
    if (!reply) throw new Error("unexpected request");
    return reply();
  }) as typeof fetch;
  try {
    while (stored.length < replies.length) {
      await provisionBrowserDevice({
        apiOrigin: pin.origin,
        profileId: "hosted",
        boundary: {
          ...initial,
          profile: { ...initial.profile, ...pin },
          session: { ...initial.session, userId },
        },
        selectedProjectId: null,
        selectedTeamId: null,
        selectedTeamName: null,
        selectedEnvironmentId: null,
        environmentId: null,
        pendingEnrollment: {
          get: (name) => pending.get(name),
          set: (name, value) => pending.set(name, value as never),
          delete: (name) => pending.delete(name),
        },
        durableBrowserDevice: { add: () => {} },
        onMessage: (next) => {
          message = next;
        },
        onInProgress: () => {},
        onCommit: () => {},
        onOffline: () => {},
      });
      stored.push(entries.get(key));
    }
    const keysSaved = await createBrowserDeviceStorage(pin)
      .load({ pin, deviceId: uuidToBytes(created) })
      .then(
        () => true,
        () => false,
      );
    return { stored, created, requests: requests.size, keysSaved, message };
  } finally {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(globalThis, "window");
    fake.uninstall();
  }
};

const lostReply = (): Response => {
  throw new TypeError("Failed to fetch");
};

test("a Device whose setup reply was lost can still be used after a reload", async () => {
  const result = await setUpBrowser([lostReply]);
  expect(result.message).toContain("couldn't reach the server");
  expect(result.stored).toEqual([result.created]);
  expect(result.keysSaved).toBe(true);
});

test("a lost setup reply keeps another account's Device, and the retry finishes", async () => {
  const previous = crypto.randomUUID();
  const result = await setUpBrowser(
    [lostReply, () => Response.json({ idempotent: true })],
    previous,
  );
  expect(result.stored).toEqual([previous, previous]);
  expect(result.requests).toBe(1);
  expect(result.keysSaved).toBe(true);
});

test("a refused setup keeps the Device this browser remembered", async () => {
  const previous = crypto.randomUUID();
  const refused = () =>
    Response.json({ code: "state_conflict" }, { status: 409 });
  const result = await setUpBrowser([refused], previous);
  expect(result.message).toContain("already set up on another device");
  expect(result.stored).toEqual([previous]);
  expect((await setUpBrowser([refused])).stored).toEqual([undefined]);
});

// How the server treats a setup request: it answers, creates the Device but
// loses the reply, never gets the request, is unavailable, refuses, or behaves like the real
// one and refuses only an account that already has a Device, with every other
// reply lost.
type SetupReply =
  "answers" | "unavailable" | "lost" | "dropped" | "refuses" | "first-only";

// A browser that account A already uses, unless it is new, and a server that
// knows which account each Device belongs to. `setUp` and `open` each act as
// a fresh page.
const sharedBrowser = async (isNew = false) => {
  const {
    createAccountKeyWrapper,
    createBrowserDeviceStorage,
    createDeviceBootstrap,
    encodeRecoveryCode,
    generateAccountMasterKey,
    generateRecoveryCode,
    uuidToBytes,
  } = await import("@dotrelay/client");
  const { encodeProtocolObject } = await import("@dotrelay/contracts");
  const { unlockAccount } = await import("./account-recovery");
  const { emptyWorkspaceBoundary } = await import("./workspace-boundary");
  const { browserDeviceIdKey } = await import("./browser-storage");
  const { provisionBrowserDevice } = await import("./device-provisioning");
  const { createWorkspaceRefreshLoop } = await import("./workspace-session");
  const { forgetDeviceProofs } = await import("./device-proof");
  const { fixtureDeviceProof, fixtureDeviceProofChallenge } =
    await import("./fixture-device-proof");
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
  const accountA = crypto.randomUUID();
  const accountC = crypto.randomUUID();
  const own = await createDeviceBootstrap({ pin, userId: accountA });
  await createBrowserDeviceStorage(pin).save(own.bundle);
  const entries = new Map(
    isNew
      ? []
      : [[browserDeviceIdKey(pin.origin, pin.serverProfileId), own.deviceId]],
  );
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
  const owners = new Map([[own.deviceId, accountA]]);
  let user = accountC;
  let reply: SetupReply = "answers";
  let wrappers: Record<string, string>[] = [];
  let created = "";
  let boundaryRequests = 0;
  const boundaryFor = (deviceId: string | null) => {
    const empty = emptyWorkspaceBoundary("hosted", {
      connection: "online",
      session: { active: true, userId: user },
    });
    return {
      ...empty,
      profile: { ...empty.profile, ...pin },
      ...(deviceId && owners.get(deviceId) === user
        ? { device: { active: true, label: "Active Device", id: deviceId } }
        : {}),
    };
  };
  const originalFetch = globalThis.fetch;
  const fixtureSetting = process.env.DOTRELAY_WORKSPACE_FIXTURE;
  process.env.DOTRELAY_WORKSPACE_FIXTURE = "1";
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/devices/proofs/challenges"))
      return fixtureDeviceProofChallenge();
    if (path.endsWith("/devices/proofs")) {
      const { deviceId } = JSON.parse(String(init?.body)) as {
        deviceId: string;
      };
      return owners.get(deviceId) === user
        ? fixtureDeviceProof(new Request(path, init))
        : Response.json({ code: "device_not_active" }, { status: 403 });
    }
    if (path.endsWith("/devices/bootstrap")) {
      if (reply === "dropped") throw new TypeError("Failed to fetch");
      if (reply === "unavailable")
        return Response.json({ code: "service_unavailable" }, { status: 503 });
      if (
        reply === "refuses" ||
        (reply === "first-only" && [...owners.values()].includes(user))
      )
        return Response.json({ code: "state_conflict" }, { status: 409 });
      created = (JSON.parse(String(init?.body)) as { deviceId: string })
        .deviceId;
      owners.set(created, user);
      if (reply === "lost" || reply === "first-only")
        throw new TypeError("Failed to fetch");
      return Response.json({ idempotent: false });
    }
    if (path.endsWith("/account-keys/wrappers"))
      return Response.json({ wrappers });
    if (path.startsWith("/api/workspace/boundary")) {
      boundaryRequests += 1;
      return Response.json(
        boundaryFor(new Headers(init?.headers).get("X-DotRelay-Device-Id")),
      );
    }
    return Response.json({});
  }) as typeof fetch;
  return {
    pin,
    accountA,
    accountC,
    deviceA: own.deviceId,
    created: () => created,
    boundaryRequests: () => boundaryRequests,
    revoke: (deviceId: string) => owners.delete(deviceId),
    entries: () => [...entries.values()],
    signInAs: (next: string) => {
      user = next;
    },
    setUp: async (...replies: SetupReply[]) => {
      forgetDeviceProofs();
      const pending = new Map<string, never>();
      for (const next of replies) {
        reply = next;
        await provisionBrowserDevice({
          apiOrigin: pin.origin,
          profileId: "hosted",
          boundary: boundaryFor(null),
          selectedProjectId: null,
          selectedTeamId: null,
          selectedTeamName: null,
          selectedEnvironmentId: null,
          environmentId: null,
          pendingEnrollment: {
            get: (name) => pending.get(name),
            set: (name, value) => pending.set(name, value as never),
            delete: (name) => pending.delete(name),
          },
          durableBrowserDevice: { add: () => {} },
          onMessage: () => {},
          onInProgress: () => {},
          onCommit: () => {},
          onOffline: () => {},
        });
      }
    },
    // Unlocks the signed-in account with its recovery code.
    recover: async (next: SetupReply) => {
      forgetDeviceProofs();
      reply = next;
      const recoveryCode = generateRecoveryCode();
      const signer = await createDeviceBootstrap({ pin, userId: user });
      const wrapper = await createAccountKeyWrapper({
        serverProfileId: pin.serverProfileId,
        userId: uuidToBytes(user),
        deviceId: uuidToBytes(signer.deviceId),
        userIdentityGeneration: 1,
        createdAtMs: Date.now(),
        accountMasterKey: generateAccountMasterKey(),
        signingPrivateKey: signer.keyMaterial.signingPrivateKey,
        kind: { type: "recoveryCode", recoveryCode },
      });
      wrappers = [
        {
          wrapperId: Buffer.from(wrapper.wrapperId).toString("hex"),
          type: "recovery-code",
          object: Buffer.from(encodeProtocolObject(wrapper.object)).toString(
            "base64",
          ),
          creatorPublicKey: Buffer.from(signer.ed25519PublicKey).toString(
            "hex",
          ),
          createdAt: new Date(0).toISOString(),
        },
      ];
      let error: string | null = null;
      await unlockAccount(
        {
          actor: null,
          boundary: boundaryFor(null),
          wrappers: [],
          accountMasterKey: {
            read: () => null,
            write: () => {},
            clear: () => {},
          } as never,
          passkeyAvailable: false,
          onRecoveredDevice: async () => {},
        },
        "recovery-code",
        encodeRecoveryCode(recoveryCode),
        {
          setBusy: () => {},
          setMessage: () => {},
          setError: (message: string | null) => {
            error = message;
          },
          setCode: () => {},
          clearInputs: () => {},
          setAccountUnlocked: () => {},
        },
        () => {},
      );
      return error as string | null;
    },
    // The Device the workspace uses after a reload, or null.
    open: async () => {
      forgetDeviceProofs();
      let dispose = () => {};
      const boundary = await new Promise<
        Parameters<
          Parameters<typeof createWorkspaceRefreshLoop>[0]["setBoundary"]
        >[0]
      >((resolve) => {
        ({ dispose } = createWorkspaceRefreshLoop({
          profileId: "hosted",
          teamId: null,
          projectId: null,
          environmentId: null,
          boundary: boundaryFor(null),
          recoveryWrappers: [],
          accountUnlocked: false,
          apiOrigin: pin.origin,
          boundaryJson: { get: () => "", set: () => {} },
          accountMasterKey: { get: () => null },
          refreshMs: 60_000,
          reconnectNowRef: { current: null },
          setConnection: () => {},
          setVerifiedAt: () => {},
          setBoundary: resolve,
          removeSessionByKey: () => {},
        }));
      });
      dispose();
      if (typeof boundary === "function") throw new Error("unexpected update");
      return boundary.device.active ? (boundary.device.id ?? null) : null;
    },
    [Symbol.dispose]: () => {
      globalThis.fetch = originalFetch;
      if (fixtureSetting === undefined)
        delete process.env.DOTRELAY_WORKSPACE_FIXTURE;
      else process.env.DOTRELAY_WORKSPACE_FIXTURE = fixtureSetting;
      Reflect.deleteProperty(globalThis, "window");
      fake.uninstall();
    },
  };
};

test("a second account whose setup reply was lost still has its Device after a reload", async () => {
  using browser = await sharedBrowser();
  await browser.setUp("lost");
  expect(await browser.open()).toBe(browser.created());
  browser.signInAs(browser.accountA);
  expect(await browser.open()).toBe(browser.deviceA);
  browser.signInAs(browser.accountC);
  expect(await browser.open()).toBe(browser.created());
});

test("setting up a second account leaves the first one its Device", async () => {
  using browser = await sharedBrowser();
  await browser.setUp("lost", "answers");
  expect(await browser.open()).toBe(browser.created());
  browser.signInAs(browser.accountA);
  expect(await browser.open()).toBe(browser.deviceA);
});

test("a refused setup of a second account leaves nothing behind", async () => {
  for (const replies of [["refuses"], ["lost", "refuses"]] as const) {
    using browser = await sharedBrowser();
    await browser.setUp(...replies);
    expect(browser.entries()).toEqual([browser.deviceA]);
  }
});

for (const isNew of [true, false])
  test(`two tabs setting up an account in ${isNew ? "a new" : "a shared"} browser keep the Device the server created`, async () => {
    using browser = await sharedBrowser(isNew);
    await Promise.all([
      browser.setUp("first-only"),
      browser.setUp("first-only"),
    ]);
    expect(browser.created()).not.toBe("");
    expect(await browser.open()).toBe(browser.created());
  });

test("a refused retry in a second tab keeps the Device the first tab created", async () => {
  using browser = await sharedBrowser();
  await browser.setUp("lost");
  await browser.setUp("dropped", "refuses");
  expect(await browser.open()).toBe(browser.created());
});

for (const reply of ["answers", "dropped"] as const)
  test(`recovering a second account leaves the first one its Device when the server ${reply === "answers" ? "answers" : "can't be reached"}`, async () => {
    using browser = await sharedBrowser();
    const error = await browser.recover(reply);
    if (reply === "answers") {
      expect(error).toBeNull();
      expect(await browser.open()).toBe(browser.created());
    } else expect(error).toContain("Could not recover");
    browser.signInAs(browser.accountA);
    expect(await browser.open()).toBe(browser.deviceA);
  });

// The workspace can miss a working Device when the server is busy, or in a
// tab that was open before another one finished, and offer setup again.
for (const reply of ["dropped", "unavailable"] as const)
  for (const isNew of [true, false])
    test(`a repeated setup that is ${reply} keeps the working Device in ${isNew ? "a new" : "a shared"} browser`, async () => {
      using browser = await sharedBrowser(isNew);
      await browser.setUp("answers");
      const working = browser.created();
      await browser.setUp(reply);
      expect(await browser.open()).toBe(working);
      // A later refusal doesn't lose it either.
      await browser.setUp("refuses");
      expect(await browser.open()).toBe(working);
    });

test("a second tab's setup that never arrives keeps the Device the first tab created", async () => {
  using browser = await sharedBrowser();
  await browser.setUp("lost");
  await browser.setUp("dropped");
  expect(await browser.open()).toBe(browser.created());
});

for (const reply of ["dropped", "unavailable", "refuses"] as const)
  for (const isNew of [true, false])
    test(`a recovery the server ${reply === "refuses" ? "refuses" : "doesn't confirm"} (${reply}) keeps the working Device in ${isNew ? "a new" : "a shared"} browser`, async () => {
      using browser = await sharedBrowser(isNew);
      await browser.setUp("answers");
      const working = browser.created();
      expect(await browser.recover(reply)).toContain("Could not recover");
      expect(await browser.open()).toBe(working);
    });

for (const how of ["setup", "recovery"] as const)
  test(`a confirmed ${how} forgets only Devices the server refuses`, async () => {
    using browser = await sharedBrowser();
    await browser.setUp("answers");
    const first = browser.created();
    await browser.setUp("dropped");
    const finish = () =>
      how === "setup" ? browser.setUp("answers") : browser.recover("answers");
    await finish();
    const second = browser.created();
    // The id that was never created is gone; the working one stays.
    expect(browser.entries()).toEqual([browser.deviceA, `${second},${first}`]);
    browser.revoke(first);
    await finish();
    expect(browser.entries()).toEqual([
      browser.deviceA,
      `${browser.created()},${second}`,
    ]);
    expect(await browser.open()).toBe(browser.created());
    browser.signInAs(browser.accountA);
    expect(await browser.open()).toBe(browser.deviceA);
  });

test("switching accounts in another tab doesn't forget a working Device", async () => {
  using browser = await sharedBrowser();
  await browser.setUp("answers");
  const first = browser.created();
  await browser.setUp("answers");
  const second = browser.created();
  const { forgetDeviceProofs, forgetReplacedDevices } =
    await import("./device-proof");
  forgetDeviceProofs();
  browser.signInAs(browser.accountA);
  await forgetReplacedDevices(
    "hosted",
    { apiOrigin: browser.pin.origin, pin: browser.pin },
    browser.accountC,
    second,
  );
  expect(browser.entries()).toEqual([browser.deviceA, `${second},${first}`]);
});

test("a second account's refresh asks for no more than the first one's", async () => {
  using browser = await sharedBrowser();
  await browser.setUp("answers");
  const requests = async () => {
    const before = browser.boundaryRequests();
    await browser.open();
    return browser.boundaryRequests() - before;
  };
  const second = await requests();
  browser.signInAs(browser.accountA);
  expect(second).toBe(await requests());
});
