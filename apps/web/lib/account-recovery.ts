import {
  accountFingerprint,
  prepareDeviceRecovery,
  decodeRecoveryCode,
  deviceKeyFingerprint,
  formatAccountKeyTransferCode,
  openAccountKeyTransferWithRoster,
  parseAccountKeyTransfer,
  parseAccountKeyTransferCode,
  probeBrowserDeviceStorage,
  authenticatedCreatorKeys,
  createBrowserDeviceStorage,
  createPasskeyWithPrf,
  loadDeviceKeyMaterial,
  openProjectEpochGrant,
  PasskeyPrfError,
  parseAccountKeyWrapper,
  runPasskeyAssertion,
  sameFingerprint,
  uuidToBytes,
  encryptionPasswordAdvice,
  encryptionPasswordProblem,
} from "@dotrelay/client";
import {
  type AccountKeyActor,
  AccountKeyRequestError,
  type AccountKeyTrustedKeys,
  type AccountKeyVerificationContext,
  type AccountKeyWrapperEntry,
  acceptAccountKeyTransfer,
  accountKeyTransferAcknowledgementMessage,
  accountKeyTrustedKeys,
  accountKeyVerificationContext,
  acknowledgeAccountKeyTransfer,
  fromBase64 as akFromBase64,
  bytesToHex,
  createAccountKeyEnvelope,
  createAccountKeyTransfer,
  createAccountKeyWrapper,
  encodeRecoveryCode,
  fetchAccountKeyWrappers,
  generateAccountMasterKey,
  generateRecoveryCode,
  hexToBytes,
  openProjectEpochEnvelope,
  projectGrantVerification,
  publishAccountKeyEnvelope,
  publishAccountKeyWrapper,
  reportedAccountSigningKeys,
  revokeAccountKeyWrapper,
  stageAccountKeyTransfer,
  UNLOCK_FAILURE,
  unlockWithPasskeyPrf,
  unlockWithPassword,
  unlockWithRecoveryCode,
} from "@/lib/account-keys";
import {
  establishBrowserAccountTrust,
  loadBrowserAccountTrustPins,
} from "./account-trust";
import {
  probeBrowserLocalStorage,
  rememberBrowserDevice,
  removeStoredBrowserDeviceId,
} from "./browser-storage";
import { forgetReplacedDevices } from "./device-proof";
import type { WorkspaceBoundary } from "@/lib/workspace-boundary";

// In-browser Account Key recovery: the orchestration behind unlocking the
// Account Master Key, setting up, rotating, and managing its recovery
// methods, and offering key transfers to peer Devices.
//
// The React layer owns the inputs (the boundary, the acting account, the
// listed wrappers, passkey availability) and the feedback (busy/message/
// error/code feedback, the unlock flag, and the generation bump that
// re-runs the wrapper refresh and session load). It also owns the key
// itself: a ref kept out of state, reached here only through the vault
// adapter, so the key bytes can never trigger a render.
//
// Every mutation takes a caller-stable operationId that doubles as the
// Idempotency-Key, so retrying the same logical attempt replays the
// commit instead of double-publishing. A failed commit keeps the prior
// UI state and re-offers the action, so the user never sees a
// half-applied state.

export type AccountRecoveryUnlockMethod =
  "recovery-code" | "password" | "passkey-prf" | "transfer";

// The in-memory Account Master Key, held by the page in a ref and
// accessed through this adapter so the key bytes never enter React state.
export type AccountKeyVault = Readonly<{
  readonly read: () => Uint8Array | null;
  readonly write: (key: Uint8Array) => void;
  readonly clear: () => void;
}>;

export type AccountRecoveryInputs = Readonly<{
  readonly actor: AccountKeyActor | null;
  readonly onRecoveredDevice?: (
    deviceId: string,
    key: Uint8Array,
  ) => Promise<void>;
  readonly boundary: WorkspaceBoundary;
  readonly wrappers: readonly AccountKeyWrapperEntry[];
  readonly accountMasterKey: AccountKeyVault;
  readonly passkeyAvailable: boolean;
}>;

export type AccountRecoveryFeedback = Readonly<{
  readonly setBusy: (busy: boolean) => void;
  readonly setMessage: (message: string | null) => void;
  readonly setError: (error: string | null) => void;
  readonly setCode: (code: string | null, note: string | null) => void;
  readonly clearInputs: () => void;
  readonly setAccountUnlocked: (unlocked: boolean) => void;
  /**
   * Called after an unlock with the encryption password: true when that
   * password no longer meets the policy and should be changed, false once
   * a compliant password replaced it.
   */
  readonly setPasswordNeedsChange?: (needsChange: boolean) => void;
}>;

// A completed recovery mutation: the key's bytes changed in memory or a
// wrapper/envelope/transfer commit landed, so the page re-derives the
// session's project keys through the envelope path.
export type AccountRecoveryOnMutated = () => void;

// Transport-only failures - a server problem response (whose message is
// always the internal "The server rejected the request.") and a failed
// fetch (the browser's "Failed to fetch") - never carry copy a user
// should read: the operation's own fallback is shown instead. Human-
// authored errors (UNLOCK_FAILURE, local validation text) pass through.
export const recoveryErrorMessage = (
  error: unknown,
  fallback: string,
): string => {
  if (error instanceof AccountKeyRequestError) return fallback;
  if (error instanceof TypeError) return fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
};

const asArrayBuffer = (input: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy.buffer;
};

// The stored Device's bundle (user identity, identity generation), needed
// to name wrappers and transfers on this account's behalf.
const loadRecoveryBundle = async (
  inputs: Pick<AccountRecoveryInputs, "boundary">,
): Promise<{
  readonly userId: Uint8Array;
  readonly userIdentityGeneration: number;
}> => {
  const profile = inputs.boundary.profile;
  const device = inputs.boundary.device;
  const pin = {
    serverProfileId: profile.serverProfileId ?? "",
    origin: profile.origin,
  };
  const bundle = await createBrowserDeviceStorage(pin).load({
    pin,
    deviceId: uuidToBytes(device.id ?? ""),
  });
  return {
    userId: bundle.userId,
    userIdentityGeneration: bundle.userIdentityGeneration,
  };
};

// The signature trust set for a workspace boundary's account-key objects:
// the boundary's trust keys and devices, the device's own key, every peer
// device, plus any creator key the service named on a listed wrapper.
export const accountKeyVerification = (
  boundary: WorkspaceBoundary,
  // Wrapper or envelope listings whose claimed creator keys may verify an
  // object created by a since-departed Device of this User.
  wrappers: ReadonlyArray<Readonly<{ readonly creatorPublicKey?: string }>>,
): Readonly<{
  readonly trustedKeys: AccountKeyTrustedKeys;
  readonly context: AccountKeyVerificationContext;
}> | null => {
  const device = boundary.device;
  if (
    !boundary.session.userId ||
    !boundary.profile.serverProfileId ||
    !device.id ||
    !device.signingPublicKey
  )
    return null;
  try {
    const localSigningKey = hexToBytes(device.signingPublicKey);
    return Object.freeze({
      trustedKeys: accountKeyTrustedKeys(
        boundary,
        localSigningKey,
        authenticatedCreatorKeys(
          wrappers.flatMap((entry) =>
            entry.creatorPublicKey ? [entry.creatorPublicKey] : [],
          ),
          boundary.verifiedSigners?.reportedAccount ??
            reportedAccountSigningKeys(boundary),
        ),
      ),
      context: accountKeyVerificationContext(boundary),
    });
  } catch {
    return null;
  }
};

// The stored Device's signing key, needed to create wrappers, envelopes,
// and transfers on this account's behalf.
export const loadDeviceSigningKey = async (
  boundary: WorkspaceBoundary,
): Promise<CryptoKey | null> => {
  const profile = boundary.profile;
  const device = boundary.device;
  if (!profile.serverProfileId || !device.id) return null;
  const pin = {
    serverProfileId: profile.serverProfileId,
    origin: profile.origin,
  };
  try {
    const bundle = await createBrowserDeviceStorage(pin).load({
      pin,
      deviceId: uuidToBytes(device.id),
    });
    return (await loadDeviceKeyMaterial(bundle)).signingPrivateKey;
  } catch {
    return null;
  }
};

export const TRANSFER_CODE_INCOMPLETE =
  "Paste the whole transfer code the sending device shows. It ends with that account's fingerprint, which this browser checks.";
export const TRANSFER_FINGERPRINT_MISMATCH =
  "The key in this transfer belongs to a different account than the code names. Nothing was unlocked. Don't trust this server until you've checked it.";

// Unlock the Account Master Key from one of the account's methods. Every
// failure collapses to the uniform message so the UI never reveals which
// check rejected the attempt; a success holds the key in memory for the
// page session and bumps the generation so the session loader re-derives
// the project's keys through the envelope path.
export const unlockAccount = async (
  inputs: AccountRecoveryInputs,
  method: AccountRecoveryUnlockMethod,
  secret: string,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
): Promise<void> => {
  const { actor, boundary, wrappers, accountMasterKey, passkeyAvailable } =
    inputs;
  if (
    (!actor ||
      !boundary.device.active ||
      (await loadDeviceSigningKey(boundary)) === null) &&
    method === "recovery-code" &&
    inputs.onRecoveredDevice
  ) {
    feedback.setBusy(true);
    feedback.setError(null);
    try {
      if (
        !(await probeBrowserDeviceStorage()).durable ||
        !probeBrowserLocalStorage()
      )
        throw new Error("Persistent browser storage is required for recovery");
      if (!boundary.session.userId || !boundary.profile.serverProfileId)
        throw new Error("Sign in before recovery");
      const pin = {
        origin: boundary.profile.origin,
        serverProfileId: boundary.profile.serverProfileId,
      };
      const entries = await fetchAccountKeyWrappers({
        origin: pin.origin,
        deviceId: "",
      });
      const entry = entries.find(
        (candidate) => candidate.type === "recovery-code",
      );
      if (!entry?.creatorPublicKey)
        throw new Error("Recovery authorization unavailable");
      const code = decodeRecoveryCode(secret);
      const prepared = await prepareDeviceRecovery({
        pin,
        userId: boundary.session.userId,
        recoveryCode: code,
        wrapperBytes: akFromBase64(entry.object),
        creatorPublicKey: hexToBytes(entry.creatorPublicKey),
      });
      code.fill(0);
      await createBrowserDeviceStorage(pin).save(prepared.bootstrap.bundle);
      const userId = boundary.session.userId;
      const deviceId = prepared.bootstrap.deviceId;
      // The ids already stored stay: the server may be unreachable, and one
      // of them may still be a working Device.
      rememberBrowserDevice(pin.origin, pin.serverProfileId, userId, deviceId);
      const response = await fetch(`${pin.origin}/api/v1/devices/bootstrap`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(prepared.request),
      });
      if (!response.ok) {
        // A refusal created nothing; after a server error the Device may
        // exist.
        if (response.status < 500)
          removeStoredBrowserDeviceId(
            pin.origin,
            pin.serverProfileId,
            userId,
            deviceId,
          );
        throw new Error("Recovery authorization rejected");
      }
      await inputs.onRecoveredDevice(deviceId, prepared.accountMasterKey);
      await forgetReplacedDevices(
        boundary.profile.id,
        { apiOrigin: pin.origin, pin },
        userId,
        deviceId,
      );
      feedback.clearInputs();
      feedback.setAccountUnlocked(true);
      feedback.setMessage(
        "This browser was recovered with your existing account key.",
      );
      onMutated();
    } catch {
      feedback.setError(
        "Could not recover this browser. Check the Recovery Code and connection. Older codes must first be rotated from an existing Device.",
      );
    } finally {
      feedback.setBusy(false);
    }
    return;
  }
  const verification = accountKeyVerification(boundary, wrappers);
  if (!actor || !verification) {
    feedback.setError(
      "This browser's device keys aren't available, so it can't verify that. Set up this browser first.",
    );
    return;
  }
  feedback.setBusy(true);
  feedback.setError(null);
  feedback.setMessage(null);
  try {
    let accountMasterKeyBytes: Uint8Array;
    if (method === "recovery-code" || method === "password") {
      const entry = wrappers.find(
        (wrapper) =>
          wrapper.type ===
          (method === "recovery-code" ? "recovery-code" : "password"),
      );
      if (!entry) throw new Error(UNLOCK_FAILURE);
      accountMasterKeyBytes =
        method === "recovery-code"
          ? (await unlockWithRecoveryCode(entry, secret, verification))
              .accountMasterKey
          : (await unlockWithPassword(entry, secret, verification))
              .accountMasterKey;
    } else if (method === "passkey-prf") {
      const entry = wrappers.find((wrapper) => wrapper.type === "passkey-prf");
      if (!entry || !passkeyAvailable) throw new Error(UNLOCK_FAILURE);
      const parsed = parseAccountKeyWrapper(akFromBase64(entry.object));
      const credentialId = parsed.credentialId;
      const prfInput = parsed.prfInput;
      if (!credentialId || !prfInput) throw new Error(UNLOCK_FAILURE);
      // A genuine passkey assertion: the platform runs the user-verification
      // prompt and evaluates the stored passkey's PRF over the stored input,
      // so the 32-byte output that seals the wrapper derives from the
      // credential. The credential response never leaves the browser, and
      // the PRF output is never stored or transmitted.
      const prfOutput = await runPasskeyAssertion(
        globalThis,
        credentialId,
        prfInput,
      );
      accountMasterKeyBytes = (
        await unlockWithPasskeyPrf(entry, prfOutput, verification)
      ).accountMasterKey;
    } else {
      // The code carries the sending account's fingerprint (ADR 0022); a
      // bare transfer id leaves nothing to check the received key against.
      let code: ReturnType<typeof parseAccountKeyTransferCode>;
      try {
        code = parseAccountKeyTransferCode(secret);
      } catch {
        throw new Error(TRANSFER_CODE_INCOMPLETE);
      }
      const expectedFingerprint = code.accountFingerprint;
      if (expectedFingerprint === null)
        throw new Error(TRANSFER_CODE_INCOMPLETE);
      const accepted = await acceptAccountKeyTransfer(actor, code.transferId);
      const pin = {
        serverProfileId: boundary.profile.serverProfileId ?? "",
        origin: boundary.profile.origin,
      };
      const deviceId = boundary.device.id ?? "";
      const userId = boundary.session.userId ?? "";
      const material = await loadDeviceKeyMaterial(
        await createBrowserDeviceStorage(pin).load({
          pin,
          deviceId: uuidToBytes(deviceId),
        }),
      );
      if (!material.encryptionPublicKey || !material.signingPublicKey)
        throw new Error(UNLOCK_FAILURE);
      const raw = async (key: CryptoKey) =>
        new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", key));
      const pins = await loadBrowserAccountTrustPins(pin, deviceId);
      const servedRoster = boundary.accountRosters?.[userId];
      // Only a roster signed by the account key the transfer carries, and
      // listing the sender and this browser, vouches for it.
      let opened: Awaited<ReturnType<typeof openAccountKeyTransferWithRoster>>;
      try {
        opened = await openAccountKeyTransferWithRoster(
          parseAccountKeyTransfer(akFromBase64(accepted.object)),
          material.encryptionPrivateKey,
          {
            serverProfileId: pin.serverProfileId,
            userId,
            device: {
              deviceId,
              encryptionPublicKey: await raw(material.encryptionPublicKey),
              signingPublicKey: await raw(material.signingPublicKey),
            },
            nowMs: Date.now(),
            roster: servedRoster ? akFromBase64(servedRoster) : null,
            expectedIdentity:
              pins.own && pins.own.userId === userId
                ? hexToBytes(pins.own.identity)
                : null,
          },
        );
      } catch {
        throw new Error(UNLOCK_FAILURE);
      }
      if (
        !sameFingerprint(
          expectedFingerprint,
          await accountFingerprint(opened.identity),
        )
      ) {
        opened.accountMasterKey.fill(0);
        throw new Error(TRANSFER_FINGERPRINT_MISMATCH);
      }
      accountMasterKeyBytes = opened.accountMasterKey;
      try {
        const signingPrivateKey = await loadDeviceSigningKey(boundary);
        if (signingPrivateKey) {
          const transferId = hexToBytes(
            parseAccountKeyTransferCode(secret).transferId,
          );
          const signature = new Uint8Array(
            await globalThis.crypto.subtle.sign(
              { name: "Ed25519" },
              signingPrivateKey,
              accountKeyTransferAcknowledgementMessage(transferId),
            ),
          );
          await acknowledgeAccountKeyTransfer(
            actor,
            parseAccountKeyTransferCode(secret).transferId,
            signature,
          );
        }
      } catch {
        // The key is already unwrapped. A failed acknowledgement leaves the
        // transfer retryable until it expires.
      }
    }
    accountMasterKey.write(accountMasterKeyBytes);
    feedback.setAccountUnlocked(true);
    feedback.setMessage(
      "This browser can now open your account's encryption key. Keep your recovery code safe for another device or cleared browser storage.",
    );
    // A password set under the older, weaker rule still unlocks, but the
    // person is asked to change it now (it is guessable offline).
    if (method === "password")
      feedback.setPasswordNeedsChange?.(
        encryptionPasswordProblem(secret) !== null,
      );
    onMutated();
  } catch (error) {
    feedback.setError(
      error instanceof AccountKeyRequestError && error.code === "state_conflict"
        ? "That transfer expired or was already used. Ask the sender to create a new one."
        : error instanceof PasskeyPrfError
          ? error.message
          : error instanceof Error &&
              (error.message === UNLOCK_FAILURE ||
                error.message === TRANSFER_CODE_INCOMPLETE ||
                error.message === TRANSFER_FINGERPRINT_MISMATCH)
            ? error.message
            : "We couldn't unlock the account. Try again.",
    );
    feedback.clearInputs();
  } finally {
    feedback.setBusy(false);
    onMutated();
  }
};

// A recovery-code ceremony stays in the page until the user confirms
// they saved the code. Nothing is published before that confirmation, and
// a retry reuses this same key, code, wrapper, and operation id. Closing
// the tab before confirmation discards it; a lost publish response is
// retried as the same commit.
export type RecoveryCeremony = {
  readonly purpose: "setup" | "rotation";
  readonly accountMasterKey: Uint8Array;
  readonly codeText: string;
  readonly note: string;
  readonly wrapper: Awaited<ReturnType<typeof createAccountKeyWrapper>>;
  readonly wrapperOperationId: string;
  readonly replacesWrapperId: string | null;
  readonly envelope: Awaited<
    ReturnType<typeof createAccountKeyEnvelope>
  > | null;
  readonly envelopeOperationId: string | null;
  readonly envelopeProjectId: string | null;
  readonly envelopeProjectEpoch: number | null;
  wrapperCommitted: boolean;
  // The publish was sent and nobody has confirmed whether the server kept
  // it, so this code may already be the account's only working one.
  wrapperUnconfirmed?: boolean;
  envelopeCommitted: boolean;
};

export type RecoveryCeremonyHolder = {
  current: RecoveryCeremony | null;
};

const SETUP_NOTE =
  "You'll need this code to get back into your account if you lose this browser. It's only shown once.";
const ROTATION_NOTE =
  "Your current recovery code keeps working until you confirm this new one. The new code is only shown once.";

const presentCeremony = (
  holder: RecoveryCeremonyHolder,
  feedback: AccountRecoveryFeedback,
): void => {
  const ceremony = holder.current;
  if (!ceremony) return;
  feedback.setCode(ceremony.codeText, ceremony.note);
};

const prepareRecoveryCeremony = async (
  inputs: AccountRecoveryInputs,
  purpose: "setup" | "rotation",
): Promise<RecoveryCeremony> => {
  const { actor, boundary } = inputs;
  if (!actor) throw new Error("Sign in before changing recovery.");
  const verification = accountKeyVerification(boundary, inputs.wrappers);
  const signingPrivateKey = await loadDeviceSigningKey(boundary);
  if (!verification || !signingPrivateKey)
    throw new Error(
      "This browser's device keys aren't available, so it can't protect your account. Set up this browser first.",
    );
  const existingKey =
    purpose === "rotation" ? inputs.accountMasterKey.read() : null;
  if (purpose === "rotation" && !existingKey) throw new Error(UNLOCK_FAILURE);
  const accountMasterKey = existingKey ?? (await generateAccountMasterKey());
  const recoveryCode = await generateRecoveryCode();
  const profile = boundary.profile;
  const device = boundary.device;
  const bundle = await loadRecoveryBundle(inputs);
  const wrapper = await createAccountKeyWrapper({
    serverProfileId: profile.serverProfileId ?? "",
    userId: bundle.userId,
    deviceId: uuidToBytes(device.id ?? ""),
    userIdentityGeneration: bundle.userIdentityGeneration,
    createdAtMs: Date.now(),
    accountMasterKey,
    signingPrivateKey,
    kind: { type: "recoveryCode", recoveryCode },
  });
  let envelope: RecoveryCeremony["envelope"] = null;
  let envelopeOperationId: string | null = null;
  let envelopeProjectId: string | null = null;
  let envelopeProjectEpoch: number | null = null;
  const environment = boundary.environment;
  if (purpose === "setup" && environment.projectId) {
    const peerHoldsEpochKey = (boundary.peerDevices ?? []).some(
      (peer) => peer.hasEpochGrant,
    );
    const existingEnvelope =
      (await openProjectEpochEnvelope(
        boundary.accountKeyEnvelope,
        accountMasterKey,
        {
          trustedKeys: verification.trustedKeys,
          context: verification.context,
          projectId: environment.projectId,
          projectEpoch: Number(environment.projectEpoch ?? 1),
        },
      )) ?? null;
    if (
      existingEnvelope === null &&
      (boundary.epochGrant || (!boundary.grantsReady && !peerHoldsEpochKey))
    ) {
      const epochKey = boundary.epochGrant
        ? await openProjectEpochGrant(
            akFromBase64(boundary.epochGrant),
            (
              await loadDeviceKeyMaterial(
                await createBrowserDeviceStorage({
                  serverProfileId: profile.serverProfileId ?? "",
                  origin: profile.origin,
                }).load({
                  pin: {
                    serverProfileId: profile.serverProfileId ?? "",
                    origin: profile.origin,
                  },
                  deviceId: uuidToBytes(device.id ?? ""),
                }),
              )
            ).encryptionPrivateKey,
            projectGrantVerification(boundary),
          )
        : globalThis.crypto.getRandomValues(new Uint8Array(32));
      envelopeProjectEpoch = Number(environment.projectEpoch ?? 1);
      envelopeProjectId = environment.projectId;
      envelopeOperationId = globalThis.crypto.randomUUID();
      envelope = await createAccountKeyEnvelope({
        serverProfileId: profile.serverProfileId ?? "",
        userId: bundle.userId,
        deviceId: uuidToBytes(device.id ?? ""),
        createdAtMs: Date.now(),
        accountMasterKey,
        signingPrivateKey,
        kind: {
          type: "projectEpochKey",
          projectId: uuidToBytes(environment.projectId),
          projectEpoch: envelopeProjectEpoch,
          contentKey: epochKey,
        },
      });
    }
  }
  return {
    purpose,
    accountMasterKey,
    codeText: encodeRecoveryCode(recoveryCode),
    note: purpose === "setup" ? SETUP_NOTE : ROTATION_NOTE,
    wrapper,
    wrapperOperationId: globalThis.crypto.randomUUID(),
    replacesWrapperId:
      inputs.wrappers.find((entry) => entry.type === "recovery-code")
        ?.wrapperId ?? null,
    envelope,
    envelopeOperationId,
    envelopeProjectId,
    envelopeProjectEpoch,
    wrapperCommitted: false,
    envelopeCommitted: envelope === null,
  };
};

// Show a recovery code and wait. A later confirmation publishes this exact
// ceremony; calling setup or rotation again while it is still unconfirmed
// shows the same code instead of minting another key.
export const setupAccountRecovery = (
  inputs: AccountRecoveryInputs,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  holder: RecoveryCeremonyHolder,
): void => {
  const { actor, boundary } = inputs;
  if (!actor || !boundary.session.userId) {
    feedback.setError("Sign in before setting up recovery.");
    return;
  }
  if (holder.current?.purpose === "setup") {
    presentCeremony(holder, feedback);
    return;
  }
  void (async () => {
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    try {
      holder.current = await prepareRecoveryCeremony(inputs, "setup");
      presentCeremony(holder, feedback);
    } catch (error) {
      if (
        error instanceof AccountKeyRequestError &&
        error.code === "state_conflict"
      ) {
        inputs.accountMasterKey.clear();
        feedback.setAccountUnlocked(false);
        feedback.setCode(null, null);
        feedback.setError(
          "Another device already created this account's key. This browser discarded its new key. Unlock with the recovery code from the device that finished setup.",
        );
        return;
      }
      feedback.setError(
        recoveryErrorMessage(error, "We couldn't set up recovery. Try again."),
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

export const rotateRecoveryCode = (
  inputs: AccountRecoveryInputs,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  holder: RecoveryCeremonyHolder,
): void => {
  const { actor } = inputs;
  if (!actor) {
    feedback.setError(
      "This browser can't change the account's recovery options.",
    );
    return;
  }
  if (
    holder.current?.purpose === "rotation" &&
    !holder.current.wrapperCommitted
  ) {
    presentCeremony(holder, feedback);
    return;
  }
  void (async () => {
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    try {
      holder.current = await prepareRecoveryCeremony(inputs, "rotation");
      presentCeremony(holder, feedback);
    } catch (error) {
      feedback.setError(
        recoveryErrorMessage(
          error,
          "The rotation didn't complete. The old code still works.",
        ),
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

// Whether the service answered that it won't do this. A lost connection, a
// server error, or a reply without a problem code doesn't say so.
const isExplicitRefusal = (error: unknown): boolean =>
  error instanceof AccountKeyRequestError &&
  error.code !== null &&
  error.code !== "service_unavailable";

// Publish the ceremony's wrapper. A failed request doesn't prove the server
// did nothing: the reply may have been lost, and the server may still be
// working on it after the code is missing from the list. Only a refusal
// settles it, and only when no earlier attempt is still unanswered.
const publishCeremonyWrapper = async (
  actor: AccountKeyActor,
  ceremony: RecoveryCeremony,
  identityGeneration: string,
): Promise<void> => {
  const unanswered = ceremony.wrapperUnconfirmed === true;
  ceremony.wrapperUnconfirmed = true;
  try {
    await publishAccountKeyWrapper(
      actor,
      ceremony.wrapperOperationId,
      ceremony.wrapper,
      identityGeneration,
      ceremony.purpose === "setup" ? "establish" : "rotate",
    );
  } catch (error) {
    if (!unanswered && isExplicitRefusal(error)) {
      ceremony.wrapperUnconfirmed = false;
      throw error;
    }
    const listed = await fetchAccountKeyWrappers(actor).catch(() => null);
    const ownWrapperId = bytesToHex(ceremony.wrapper.wrapperId);
    if (!listed?.some((entry) => entry.wrapperId === ownWrapperId)) throw error;
  }
  ceremony.wrapperUnconfirmed = false;
  ceremony.wrapperCommitted = true;
};

// Publish the ceremony the user just confirmed. A failed or lost response
// leaves the ceremony in place, so the next confirmation retries the same
// wrapper and the same project-key envelope.
export const commitPresentedRecoveryCode = (
  inputs: AccountRecoveryInputs,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  holder: RecoveryCeremonyHolder,
): void => {
  const ceremony = holder.current;
  const { actor } = inputs;
  if (!ceremony || !actor) return;
  void (async () => {
    feedback.setBusy(true);
    feedback.setError(null);
    try {
      const listed = await fetchAccountKeyWrappers(actor);
      const active = listed.find((entry) => entry.type === "recovery-code");
      const ownWrapperId = bytesToHex(ceremony.wrapper.wrapperId);
      if (
        ceremony.purpose === "setup" &&
        active &&
        active.wrapperId !== ownWrapperId
      ) {
        holder.current = null;
        feedback.setCode(null, null);
        feedback.setError(
          "Another tab already created this account's recovery code. This code was not activated. Unlock with the code from that tab.",
        );
        return;
      }
      if (
        ceremony.purpose === "rotation" &&
        active &&
        active.wrapperId !== ceremony.replacesWrapperId &&
        active.wrapperId !== ownWrapperId
      ) {
        // The unanswered attempt may have been replaced, or may still
        // replace the other tab's code.
        if (ceremony.wrapperUnconfirmed) {
          feedback.setError(
            "Another tab replaced the recovery code, and we couldn't confirm what happened to this one. Keep both codes, then reload this page.",
          );
          presentCeremony(holder, feedback);
          return;
        }
        holder.current = null;
        feedback.setCode(null, null);
        feedback.setError(
          "Another tab already replaced the recovery code. The code shown here was not activated.",
        );
        return;
      }
      const bundle = await loadRecoveryBundle(inputs);
      if (!ceremony.wrapperCommitted)
        await publishCeremonyWrapper(
          actor,
          ceremony,
          String(bundle.userIdentityGeneration),
        );
      if (
        ceremony.envelope &&
        ceremony.envelopeOperationId &&
        ceremony.envelopeProjectId &&
        ceremony.envelopeProjectEpoch !== null &&
        !ceremony.envelopeCommitted
      ) {
        await publishAccountKeyEnvelope(
          actor,
          ceremony.envelopeOperationId,
          ceremony.envelope,
          {
            envelopeType: "PROJECT_EPOCH_KEY",
            projectId: ceremony.envelopeProjectId,
            projectEpoch: ceremony.envelopeProjectEpoch,
          },
        );
        ceremony.envelopeCommitted = true;
      }
      inputs.accountMasterKey.write(ceremony.accountMasterKey);
      feedback.setAccountUnlocked(true);
      feedback.setCode(null, null);
      holder.current = null;
      feedback.setMessage(
        ceremony.purpose === "rotation"
          ? "Your recovery code was rotated."
          : "Recovery is on. Keep this code safe: it can unlock your account on a new device or after this browser's storage is cleared.",
      );
    } catch (error) {
      if (
        ceremony.purpose === "setup" &&
        !ceremony.wrapperCommitted &&
        !ceremony.wrapperUnconfirmed &&
        error instanceof AccountKeyRequestError &&
        error.code === "state_conflict"
      ) {
        holder.current = null;
        inputs.accountMasterKey.clear();
        feedback.setAccountUnlocked(false);
        feedback.setCode(null, null);
        feedback.setError(
          "Another device already created this account's key. This browser discarded its new key. Unlock with the recovery code from the device that finished setup.",
        );
        return;
      }
      const published = ceremony.wrapperCommitted;
      if (ceremony.wrapperUnconfirmed) {
        feedback.setError(
          ceremony.purpose === "rotation"
            ? "We couldn't confirm whether the server switched to this code. Keep both this code and your previous one, then confirm again."
            : "We couldn't confirm whether the server activated this code. Keep it, then confirm again.",
        );
        presentCeremony(holder, feedback);
        return;
      }
      feedback.setError(
        published
          ? "The recovery code is active, but the project key was not stored. Confirm the saved code again to retry that same key."
          : "The recovery code was not activated. Nothing changed.",
      );
      if (!published) {
        feedback.setMessage(
          ceremony.purpose === "rotation"
            ? "The previous recovery code still works."
            : null,
        );
      }
      presentCeremony(holder, feedback);
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

export const discardPresentedRecoveryCode = (
  holder: RecoveryCeremonyHolder,
  feedback: AccountRecoveryFeedback,
): void => {
  if (holder.current?.wrapperUnconfirmed) {
    feedback.setError(
      "This code may already be the only one that works. Keep it, then confirm again to find out.",
    );
    presentCeremony(holder, feedback);
    return;
  }
  if (holder.current?.wrapperCommitted) {
    feedback.setError(
      "The recovery code is already active. Confirm again to finish storing the project key.",
    );
    presentCeremony(holder, feedback);
    return;
  }
  holder.current = null;
  feedback.setCode(null, null);
};

export const addEncryptionPassword = (
  inputs: AccountRecoveryInputs,
  password: string,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  onAdded: () => void,
): void => {
  const { actor, boundary } = inputs;
  if (!actor) {
    feedback.setError(
      "This browser can't change the account's recovery options.",
    );
    return;
  }
  void (async () => {
    const verification = accountKeyVerification(boundary, inputs.wrappers);
    const signingPrivateKey = await loadDeviceSigningKey(boundary);
    const accountMasterKey = inputs.accountMasterKey.read();
    if (!verification || !signingPrivateKey || !accountMasterKey) {
      feedback.setError(
        "Unlock the account in this browser first, then add an encryption password.",
      );
      return;
    }
    const problem = encryptionPasswordProblem(password);
    if (problem !== null) {
      feedback.setError(encryptionPasswordAdvice(problem));
      return;
    }
    // Changing the password: the new wrapper is added first, then every
    // older password wrapper is retired, so the account is never left
    // without the password the person just chose.
    const replaced = inputs.wrappers.filter(
      (wrapper) => wrapper.type === "password",
    );
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    let added = false;
    try {
      const profile = boundary.profile;
      const device = boundary.device;
      const bundle = await loadRecoveryBundle(inputs);
      const wrapper = await createAccountKeyWrapper({
        serverProfileId: profile.serverProfileId ?? "",
        userId: bundle.userId,
        deviceId: uuidToBytes(device.id ?? ""),
        userIdentityGeneration: bundle.userIdentityGeneration,
        createdAtMs: Date.now(),
        accountMasterKey,
        signingPrivateKey,
        kind: {
          type: "password",
          password: new TextEncoder().encode(password),
        },
      });
      await publishAccountKeyWrapper(
        actor,
        globalThis.crypto.randomUUID(),
        wrapper,
        String(bundle.userIdentityGeneration),
        "add",
      );
      added = true;
      for (const wrapper of replaced)
        await revokeAccountKeyWrapper(
          actor,
          globalThis.crypto.randomUUID(),
          wrapper.wrapperId,
        );
      onAdded();
      feedback.setPasswordNeedsChange?.(false);
      feedback.setMessage(
        replaced.length > 0
          ? "Your encryption password was changed. The old one no longer unlocks this account."
          : "You can now unlock this account with the encryption password in browsers that are already set up. Keep your recovery code: a new browser needs it.",
      );
    } catch (error) {
      feedback.setError(
        added
          ? "Your new password was added, but the old one may still work. Change the password again to retire it."
          : recoveryErrorMessage(
              error,
              "The password wasn't added. Try again.",
            ),
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

export const removeEncryptionPassword = (
  inputs: AccountRecoveryInputs,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  onRemoved: () => void,
): void => {
  const { actor, wrappers } = inputs;
  const entry = wrappers.find((wrapper) => wrapper.type === "password");
  if (!actor || !entry) return;
  void (async () => {
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    try {
      await revokeAccountKeyWrapper(
        actor,
        globalThis.crypto.randomUUID(),
        entry.wrapperId,
      );
      onRemoved();
      feedback.setMessage(
        "The encryption password no longer unlocks this account. Your recovery code still works.",
      );
    } catch (error) {
      feedback.setError(
        error instanceof AccountKeyRequestError &&
          error.code === "state_conflict"
          ? "The account keeps at least one recovery method, so the server refused to remove this one. Add another method first, then try again."
          : "The password wasn't removed. Try again.",
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

// Add a passkey that can unlock this account: the browser's authenticator
// creates a credential that supports the WebAuthn PRF extension, and the
// account's key is wrapped under that credential's 32-byte PRF output for a
// fresh, random PRF input. No key rotation: the Account Master Key is
// unchanged, so every existing method (recovery code, password, other
// passkeys, every device) keeps working; the passkey is one more door onto
// the same key. The PRF input is stored in the wrapper, the PRF output is
// ephemeral and never stored or transmitted. A credential that cannot
// deliver the PRF output is discarded by the client module before this
// point, so the account is never offered a passkey that could not unlock
// it.
export const addPasskeyPrf = (
  inputs: AccountRecoveryInputs,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
): void => {
  const { actor, boundary } = inputs;
  if (!actor) {
    feedback.setError(
      "This browser can't change the account's recovery options.",
    );
    return;
  }
  if (!inputs.passkeyAvailable) {
    feedback.setError(
      "This browser can't use the passkey PRF, so it can't add a passkey. On a browser that can, the passkey can still unlock the account from here.",
    );
    return;
  }
  void (async () => {
    const verification = accountKeyVerification(boundary, inputs.wrappers);
    const signingPrivateKey = await loadDeviceSigningKey(boundary);
    const accountMasterKey = inputs.accountMasterKey.read();
    if (!verification || !signingPrivateKey || !accountMasterKey) {
      feedback.setError(
        "Unlock the account in this browser first, then add a passkey.",
      );
      return;
    }
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    try {
      const bundle = await loadRecoveryBundle(inputs);
      const prfInput = globalThis.crypto.getRandomValues(new Uint8Array(32));
      // The browser runs the real passkey creation ceremony (user
      // verification included) and confirms the new credential can evaluate
      // the PRF; only then is a wrapper published. If the prompt is
      // cancelled, nothing changed.
      const created = await createPasskeyWithPrf(
        globalThis,
        prfInput,
        bundle.userId,
      );
      const wrapper = await createAccountKeyWrapper({
        serverProfileId: boundary.profile.serverProfileId ?? "",
        userId: bundle.userId,
        deviceId: uuidToBytes(boundary.device.id ?? ""),
        userIdentityGeneration: bundle.userIdentityGeneration,
        createdAtMs: Date.now(),
        accountMasterKey,
        signingPrivateKey,
        kind: {
          type: "passkeyPrf",
          credentialId: created.credentialId,
          prfInput,
          prfOutput: created.prfOutput,
        },
      });
      await publishAccountKeyWrapper(
        actor,
        globalThis.crypto.randomUUID(),
        wrapper,
        String(bundle.userIdentityGeneration),
        "add",
      );
      feedback.setMessage(
        "You can now unlock this account with the passkey in browsers that are already set up. Keep your recovery code: a new browser needs it.",
      );
    } catch (error) {
      feedback.setError(
        error instanceof PasskeyPrfError
          ? error.message
          : recoveryErrorMessage(error, "The passkey wasn't added. Try again."),
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

export const removePasskeyPrf = (
  inputs: AccountRecoveryInputs,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  onRemoved: () => void,
): void => {
  const { actor, wrappers } = inputs;
  const entry = wrappers.find((wrapper) => wrapper.type === "passkey-prf");
  if (!actor || !entry) return;
  void (async () => {
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    try {
      await revokeAccountKeyWrapper(
        actor,
        globalThis.crypto.randomUUID(),
        entry.wrapperId,
      );
      onRemoved();
      feedback.setMessage(
        "The passkey no longer unlocks this account. Your recovery code still works.",
      );
    } catch (error) {
      feedback.setError(
        error instanceof AccountKeyRequestError &&
          error.code === "state_conflict"
          ? "The account keeps at least one recovery method, so the server refused to remove this one. Add another method first, then try again."
          : "The passkey wasn't removed. Try again.",
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

// Hand this account's key to one of the User's other Devices: sealed to
// the target's encryption key and staged as a one-time transfer the
// target redeems before it expires. The key stays on this browser, so a
// transfer is an addition, not a move.
export const sendAccountKeyTransfer = (
  inputs: AccountRecoveryInputs,
  transferTargetId: string | null,
  feedback: AccountRecoveryFeedback,
  onMutated: AccountRecoveryOnMutated,
  onStaged: (
    staged: Readonly<{
      readonly transferId: string;
      readonly transferCode: string;
      readonly expiresAt: string;
      readonly recipientDeviceId: string;
    }>,
  ) => void,
  // The receiving Device's key fingerprint the person compared and
  // confirmed; needed when that Device is not in the signed roster yet.
  confirmedFingerprint: string | null = null,
): void => {
  const { actor, boundary } = inputs;
  const reported = boundary.peerDevices?.find(
    (peer) => peer.id === transferTargetId,
  );
  const accountMasterKey = inputs.accountMasterKey.read();
  if (!actor || !reported || !accountMasterKey) {
    feedback.setError(
      "Unlock the account in this browser and choose one of its devices first.",
    );
    return;
  }
  void (async () => {
    const signingPrivateKey = await loadDeviceSigningKey(boundary);
    if (!signingPrivateKey || !boundary.device.id || !boundary.session.userId) {
      feedback.setError(
        "This browser's device keys aren't available, so it can't send a transfer.",
      );
      return;
    }
    const deviceId = boundary.device.id;
    const userId = boundary.session.userId;
    feedback.setBusy(true);
    feedback.setError(null);
    feedback.setMessage(null);
    try {
      const pin = {
        serverProfileId: boundary.profile.serverProfileId ?? "",
        origin: boundary.profile.origin,
      };
      const material = await loadDeviceKeyMaterial(
        await createBrowserDeviceStorage(pin).load({
          pin,
          deviceId: uuidToBytes(deviceId),
        }),
      );
      if (!material.encryptionPublicKey || !material.signingPublicKey)
        throw new Error("device keys are unavailable");
      const raw = async (key: CryptoKey) =>
        new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", key));
      // The key goes only to a Device in this account's signed roster, with
      // the keys that roster lists (ADR 0022).
      const establish = async (
        approved?: Parameters<
          typeof establishBrowserAccountTrust
        >[0]["approved"],
      ) => {
        const trust = await establishBrowserAccountTrust({
          boundary,
          accountMasterKey,
          actor,
          encryptionPublicKey: await raw(
            material.encryptionPublicKey as CryptoKey,
          ),
          signingPublicKey: await raw(material.signingPublicKey as CryptoKey),
          ...(approved ? { approved } : {}),
        });
        const own = trust.resolution.users.get(userId);
        if (own?.status !== "verified" || !own.roster || !own.identity)
          throw new TransferRecipientError(
            "This account's signed device list couldn't be verified, so the key wasn't sent. Refresh and try again.",
          );
        return { roster: own.roster, identity: own.identity };
      };
      const trusted = await establish();
      const target = reported.id.toLowerCase();
      const rostered = (roster: typeof trusted.roster) =>
        roster.devices.find(
          (device) =>
            device.deviceId === target && device.revokedAtMs === undefined,
        );
      let listed = rostered(trusted.roster);
      if (!listed) {
        let candidate: Readonly<{
          deviceId: string;
          encryptionPublicKey: Uint8Array;
          signingPublicKey: Uint8Array;
          addedAtMs: number;
        }>;
        try {
          candidate = {
            deviceId: target,
            encryptionPublicKey: hexToBytes(reported.encryptionPublicKey),
            signingPublicKey: hexToBytes(reported.signingPublicKey),
            addedAtMs: Date.now(),
          };
        } catch {
          throw new TransferRecipientError(
            "The server returned an invalid key for that device. Nothing was sent.",
          );
        }
        // The fingerprint the person typed from the receiving Device's own
        // screen, against the keys the server reports for it: a server that
        // substituted keys cannot make that Device show their fingerprint.
        const fingerprint = await deviceKeyFingerprint(candidate);
        if (confirmedFingerprint === null)
          throw new TransferRecipientError(
            "That device isn't in your signed device list yet. Type the key fingerprint it shows (Recovery on that device, or dotrelay device list) and try again.",
          );
        if (!sameFingerprint(confirmedFingerprint, fingerprint))
          throw new TransferRecipientError(
            "The fingerprint you typed doesn't match the key the server reports for that device, so nothing was sent. Check it on that device; if it still differs, don't send the key.",
          );
        listed = rostered((await establish([candidate])).roster);
        if (!listed)
          throw new TransferRecipientError(
            "That device couldn't be added to your signed device list. Nothing was sent. Try again.",
          );
      }
      const recipientPublicKey = await globalThis.crypto.subtle.importKey(
        "raw",
        asArrayBuffer(listed.encryptionPublicKey),
        { name: "X25519" },
        false,
        [],
      );
      const profile = boundary.profile;
      const bundle = await loadRecoveryBundle(inputs);
      // Transfers are short-lived by design: the receiver redeems it on
      // its own schedule, and an unclaimed one stops being redeemable
      // once the window lapses.
      const validityMs = 5 * 60 * 1000;
      const transfer = await createAccountKeyTransfer({
        serverProfileId: profile.serverProfileId ?? "",
        userId: bundle.userId,
        deviceId: uuidToBytes(deviceId),
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + validityMs,
        accountMasterKey,
        recipientDeviceId: listed.deviceId,
        recipientEncryptionPublicKey: recipientPublicKey,
        signingPrivateKey,
      });
      const staged = await stageAccountKeyTransfer(
        actor,
        globalThis.crypto.randomUUID(),
        transfer,
        {
          recipientDeviceId: listed.deviceId,
          expiresAt: new Date(Date.now() + validityMs).toISOString(),
        },
      );
      // The code comes from the transfer this browser built, never from
      // the server's response, and ends with this account's fingerprint.
      const transferId = bytesToHex(transfer.transferId);
      onStaged({
        transferId,
        transferCode: formatAccountKeyTransferCode(
          transferId,
          await accountFingerprint(trusted.identity),
        ),
        expiresAt: staged.expiresAt,
        recipientDeviceId: listed.deviceId,
      });
      feedback.setMessage(
        "The transfer is staged. The receiving device redeems it from its own Recovery area, or on the CLI with `dotrelay device recover --transfer <code>`.",
      );
    } catch (error) {
      feedback.setError(
        error instanceof TransferRecipientError
          ? error.message
          : recoveryErrorMessage(error, "The transfer wasn't sent. Try again."),
      );
    } finally {
      feedback.setBusy(false);
      onMutated();
    }
  })();
};

class TransferRecipientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferRecipientError";
  }
}

export type UnlockMethodOffer = Readonly<{
  readonly id: AccountRecoveryUnlockMethod;
  readonly label: string;
  readonly available: boolean;
  readonly note: string | undefined;
}>;

// The unlock methods, in display order. A method is offered only when
// the account actually has it (except "transfer", which always can):
// surfacing a method whose wrapper doesn't exist would only end in the
// uniform failure.
export const unlockMethods = (
  wrappers: readonly AccountKeyWrapperEntry[],
  passkeyAvailable: boolean,
): readonly UnlockMethodOffer[] => [
  {
    id: "recovery-code" as const,
    label: "Recovery code",
    available: wrappers.some((wrapper) => wrapper.type === "recovery-code"),
    note: undefined,
  },
  {
    id: "password" as const,
    label: "Encryption password",
    available: wrappers.some((wrapper) => wrapper.type === "password"),
    note: undefined,
  },
  {
    id: "passkey-prf" as const,
    label: "Passkey",
    available:
      passkeyAvailable &&
      wrappers.some((wrapper) => wrapper.type === "passkey-prf"),
    note: !passkeyAvailable ? "PRF not supported in this browser" : undefined,
  },
  {
    id: "transfer" as const,
    label: "From another device",
    available: true,
    note: undefined,
  },
];
