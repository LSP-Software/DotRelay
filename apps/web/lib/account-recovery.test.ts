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

// Confirms a rotated code against a server whose first publish reply is
// lost, then closes the dialog.
const confirmRotation = async (
  server: Readonly<{ publishLands: boolean; listsAfterwards: boolean }>,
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
      purpose: "rotation",
      accountMasterKey: new Uint8Array(32),
      codeText: "NEW-CODE",
      note: "",
      wrapper: {
        wrapperId: new Uint8Array(16).fill(2),
        object: [1],
        ciphertext: new Uint8Array(48),
      } as never,
      wrapperOperationId: crypto.randomUUID(),
      replacesWrapperId: "01".repeat(16),
      envelope: null,
      envelopeOperationId: null,
      envelopeProjectId: null,
      envelopeProjectEpoch: null,
      wrapperCommitted: false,
      envelopeCommitted: true,
    },
  };
  let active = "01".repeat(16);
  let published = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      published = true;
      if (server.publishLands) active = "02".repeat(16);
      throw new TypeError("Failed to fetch");
    }
    if (published && !server.listsAfterwards)
      throw new TypeError("Failed to fetch");
    return Response.json({
      wrappers: [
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
    const confirmed = { ...shown };
    discardPresentedRecoveryCode(holder, feedback);
    return { confirmed, afterClosing: { ...shown } };
  } finally {
    globalThis.fetch = originalFetch;
    await storage.remove({ pin, deviceId: uuidToBytes(bootstrap.deviceId) });
  }
};

test("a rotation whose reply was lost is reported as done", async () => {
  const { confirmed } = await confirmRotation({
    publishLands: true,
    listsAfterwards: true,
  });
  expect(confirmed).toEqual({
    code: null,
    error: null,
    message: "Your recovery code was rotated.",
  });
});

test("a rotation nobody can confirm keeps the new code on screen", async () => {
  const { confirmed, afterClosing } = await confirmRotation({
    publishLands: true,
    listsAfterwards: false,
  });
  expect(confirmed.error).toContain("Keep both this code and your previous");
  expect(confirmed.message).toBeNull();
  expect(afterClosing.code).toBe("NEW-CODE");
});

test("a rotation the server never received leaves the previous code working", async () => {
  const { confirmed, afterClosing } = await confirmRotation({
    publishLands: false,
    listsAfterwards: true,
  });
  expect(confirmed.error).toContain("was not activated");
  expect(confirmed.message).toBe("The previous recovery code still works.");
  expect(afterClosing.code).toBeNull();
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
