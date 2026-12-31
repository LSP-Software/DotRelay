import { expect, test } from "bun:test";
import {
  createBrowserDeviceStorage,
  createDeviceBootstrap,
  uuidToBytes,
} from "@dotrelay/client";
import { AccountKeyRequestError } from "./account-keys";
import {
  addEncryptionPassword,
  commitPresentedRecoveryCode,
  discardPresentedRecoveryCode,
  type RecoveryCeremonyHolder,
  recoveryErrorMessage,
} from "./account-recovery";
import { e2eWorkspaceBoundary } from "./workspace-boundary";

test("a server rejection shows the operation's fallback, not the transport text", () => {
  expect(
    recoveryErrorMessage(
      new AccountKeyRequestError(
        "authentication_required",
        "The server rejected the request.",
      ),
      "The password wasn't added. Try again.",
    ),
  ).toBe("The password wasn't added. Try again.");
});

test("a failed fetch shows the operation's fallback, not the browser's text", () => {
  expect(
    recoveryErrorMessage(
      new TypeError("Failed to fetch"),
      "The transfer wasn't sent. Try again.",
    ),
  ).toBe("The transfer wasn't sent. Try again.");
});

test("a human-authored error message passes through unchanged", () => {
  expect(
    recoveryErrorMessage(
      new Error(
        "We couldn't unlock your account with that. Check the input and try again.",
      ),
      "fallback",
    ),
  ).toBe(
    "We couldn't unlock your account with that. Check the input and try again.",
  );
});

test("a non-Error throw shows the fallback", () => {
  expect(
    recoveryErrorMessage("boom", "The passkey wasn't added. Try again."),
  ).toBe("The passkey wasn't added. Try again.");
});

// How the server treats one publish: it answers, commits but loses the reply,
// loses the connection and commits only after the page has listed the codes,
// or refuses.
type Publish = "answers" | "reply-lost" | "commits-late" | "refuses";

// Confirms a shown code once per entry in `publishes`, then closes the dialog.
const confirmCode = async (
  server: Readonly<{
    purpose: "setup" | "rotation";
    publishes: readonly Publish[];
    listingFails?: boolean;
    replacedMeanwhile?: boolean;
  }>,
) => {
  const pin = {
    origin: "https://relay.example",
    serverProfileId: crypto.randomUUID(),
  };
  const userId = crypto.randomUUID();
  const bootstrap = await createDeviceBootstrap({ pin, userId });
  const storage = createBrowserDeviceStorage(pin);
  await storage.save(bootstrap.bundle);
  const initial = e2eWorkspaceBoundary("hosted");
  const boundary = {
    ...initial,
    profile: { ...initial.profile, ...pin },
    session: { ...initial.session, userId },
    device: { ...initial.device, active: true, id: bootstrap.deviceId },
  };
  const holder: RecoveryCeremonyHolder = {
    current: {
      purpose: server.purpose,
      accountMasterKey: new Uint8Array(32),
      codeText: "NEW-CODE",
      note: "",
      wrapper: {
        wrapperId: new Uint8Array(16).fill(2),
        object: [1],
        ciphertext: new Uint8Array(48),
      } as never,
      wrapperOperationId: crypto.randomUUID(),
      replacesWrapperId: server.purpose === "rotation" ? "01".repeat(16) : null,
      envelope: null,
      envelopeOperationId: null,
      envelopeProjectId: null,
      envelopeProjectEpoch: null,
      wrapperCommitted: false,
      envelopeCommitted: true,
    },
  };
  const own = "02".repeat(16);
  let active = server.purpose === "rotation" ? "01".repeat(16) : null;
  let attempt = 0;
  const operationIds = new Set<string>();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      const publish = server.publishes[attempt++];
      operationIds.add(
        (JSON.parse(String(init.body)) as { operationId: string }).operationId,
      );
      if (publish === "refuses")
        return Response.json({ code: "rate_limited" }, { status: 429 });
      if (publish !== "commits-late") active = own;
      if (publish === "answers") return Response.json({ idempotent: false });
      throw new TypeError("Failed to fetch");
    }
    if (attempt > 0 && server.listingFails)
      throw new TypeError("Failed to fetch");
    return Response.json({
      wrappers:
        active === null
          ? []
          : [
              {
                wrapperId: active,
                type: "recovery-code",
                object: "",
                createdAt: new Date(0).toISOString(),
              },
            ],
    });
  }) as typeof fetch;
  const shown = {
    code: "NEW-CODE" as string | null,
    error: null as string | null,
    message: null as string | null,
  };
  const feedback = {
    setBusy: () => {},
    setMessage: (message: string | null) => {
      shown.message = message;
    },
    setError: (error: string | null) => {
      shown.error = error;
    },
    setCode: (code: string | null) => {
      shown.code = code;
    },
    clearInputs: () => {},
    setAccountUnlocked: () => {},
  };
  try {
    const confirmed: (typeof shown)[] = [];
    for (const publish of server.publishes) {
      await new Promise<void>((resolve) =>
        commitPresentedRecoveryCode(
          {
            actor: { origin: pin.origin } as never,
            boundary,
            wrappers: [],
            accountMasterKey: {
              read: () => null,
              write: () => {},
              clear: () => {},
            } as never,
            passkeyAvailable: false,
          },
          feedback,
          resolve,
          holder,
        ),
      );
      confirmed.push({ ...shown });
      if (publish === "commits-late") active = own;
      if (server.replacedMeanwhile) active = "03".repeat(16);
    }
    discardPresentedRecoveryCode(holder, feedback);
    return {
      confirmed,
      afterClosing: { ...shown },
      operations: operationIds.size,
    };
  } finally {
    globalThis.fetch = originalFetch;
    await storage.remove({ pin, deviceId: uuidToBytes(bootstrap.deviceId) });
  }
};

const DONE = {
  rotation: "Your recovery code was rotated.",
  setup: "Recovery is on.",
};

for (const purpose of ["rotation", "setup"] as const) {
  test(`a ${purpose} whose reply was lost is reported as done`, async () => {
    const { confirmed } = await confirmCode({
      purpose,
      publishes: ["reply-lost"],
    });
    expect(confirmed[0]?.code).toBeNull();
    expect(confirmed[0]?.error).toBeNull();
    expect(confirmed[0]?.message).toContain(DONE[purpose]);
  });

  test(`a ${purpose} nobody can confirm keeps the new code on screen`, async () => {
    const { confirmed, afterClosing } = await confirmCode({
      purpose,
      publishes: ["reply-lost"],
      listingFails: true,
    });
    expect(confirmed[0]?.error).toContain("couldn't confirm whether");
    expect(confirmed[0]?.message).toBeNull();
    expect(afterClosing.code).toBe("NEW-CODE");
  });

  test(`a ${purpose} the server commits after listing the old state keeps the new code on screen`, async () => {
    const { confirmed, afterClosing } = await confirmCode({
      purpose,
      publishes: ["commits-late"],
    });
    expect(confirmed[0]?.error).toContain("couldn't confirm whether");
    expect(confirmed[0]?.message).toBeNull();
    expect(afterClosing.code).toBe("NEW-CODE");
  });

  test(`confirming a ${purpose} again finishes the same request`, async () => {
    const { confirmed, operations } = await confirmCode({
      purpose,
      publishes: ["commits-late", "answers"],
    });
    expect(confirmed[1]?.code).toBeNull();
    expect(confirmed[1]?.message).toContain(DONE[purpose]);
    expect(operations).toBe(1);
  });

  test(`a ${purpose} the server refused changed nothing`, async () => {
    const { confirmed, afterClosing } = await confirmCode({
      purpose,
      publishes: ["refuses"],
    });
    expect(confirmed[0]?.error).toContain("was not activated");
    expect(afterClosing.code).toBeNull();
  });
}

test("refusing a retry says nothing about the first attempt", async () => {
  const { confirmed, afterClosing } = await confirmCode({
    purpose: "setup",
    publishes: ["reply-lost", "refuses"],
    listingFails: true,
  });
  expect(confirmed[1]?.error).toContain("couldn't confirm whether");
  expect(afterClosing.code).toBe("NEW-CODE");
});

test("an unconfirmed rotation stays on screen when another tab replaced the code", async () => {
  const { confirmed, afterClosing } = await confirmCode({
    purpose: "rotation",
    publishes: ["commits-late", "answers"],
    replacedMeanwhile: true,
  });
  expect(confirmed[1]?.error).toContain("Keep both codes");
  expect(afterClosing.code).toBe("NEW-CODE");
});

test("a password change that can't retire the old password says so", async () => {
  const pin = {
    origin: "https://relay.example",
    serverProfileId: crypto.randomUUID(),
  };
  const userId = crypto.randomUUID();
  const bootstrap = await createDeviceBootstrap({ pin, userId });
  const storage = createBrowserDeviceStorage(pin);
  await storage.save(bootstrap.bundle);
  const initial = e2eWorkspaceBoundary("hosted");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) =>
    String(url).endsWith("/revoke")
      ? Response.json({ code: "service_unavailable" }, { status: 503 })
      : Response.json({ idempotent: false })) as unknown as typeof fetch;
  let error: string | null = null;
  try {
    await new Promise<void>((resolve) =>
      addEncryptionPassword(
        {
          actor: { origin: pin.origin } as never,
          boundary: {
            ...initial,
            profile: { ...initial.profile, ...pin },
            session: { ...initial.session, userId },
            device: {
              ...initial.device,
              active: true,
              id: bootstrap.deviceId,
              signingPublicKey: Buffer.from(
                bootstrap.ed25519PublicKey,
              ).toString("hex"),
            },
          },
          wrappers: [{ wrapperId: "01".repeat(16), type: "password" } as never],
          accountMasterKey: {
            read: () => new Uint8Array(32).fill(7),
            write: () => {},
            clear: () => {},
          } as never,
          passkeyAvailable: false,
        },
        "correct-horse-battery-9",
        {
          setBusy: () => {},
          setMessage: () => {},
          setError: (next) => {
            error = next;
            if (next !== null) resolve();
          },
          setCode: () => {},
          clearInputs: () => {},
          setAccountUnlocked: () => {},
        },
        resolve,
        () => {},
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
    await storage.remove({ pin, deviceId: uuidToBytes(bootstrap.deviceId) });
  }
  expect(error as string | null).toContain("the old one may still work");
}, 30_000);
