import { readFile, readdir, rm } from "node:fs/promises";
import { atomicWriteProtectedFile } from "./output";
import {
  type AccountTrustPins,
  assertPinnedProjectEpochKeys,
  assertProjectEpochCurrent,
  authenticatedCreatorKeys,
  createAccountKeyEnvelope,
  createProjectEpochKeyLinkBackfill,
  createProtocolTransport,
  createVerifiedEnvironmentSession,
  type DecodedVariable,
  exportSigningPublicKey,
  pinProjectEpochKeys,
  ProjectEpochTrustError,
  recordProjectEpoch,
  openAccountKeyEnvelope,
  openOwnedUserValueKey,
  openProjectEpochGrant,
  ProjectEpochGrantVerificationError,
  isSignedByTrustedKey,
  type UserAccountTrust,
  openProjectEpochKeyChain,
  type PublicationContext,
  parseAccountKeyEnvelope,
  type SharedValueKeyRing,
  type SyncPageWire,
  UnreadableLaneError,
  USER_VALUE_KEY_GENERATION,
} from "@dotrelay/client";
import {
  bytesToUuid,
  encodeProtocolObject,
  parseProtocolObject,
  sha384,
  sha384ToHex,
  uuidToBytes,
} from "@dotrelay/contracts";
import { createEnvironment, resolveEnvironmentReference } from "./admin";
import type { ParsedArguments } from "./args";
import { createSessionStore } from "./auth";
import { note } from "./components";
import { createProgress } from "./progress";
import { describeCliClient } from "./device-describe";
import { deviceMetadataPath, readDeviceId } from "./device-storage";
import { CliError, CliInvocationError, sanitizeCliLine } from "./errors";
import { loadAccountMasterKey } from "./workflow-account-key";
import {
  establishAccountTrust,
  loadAccountTrustPins,
  saveAccountTrustPins,
} from "./workflow-account-trust";
import {
  clearPendingRotation,
  grantRecoveredKeyToSelf,
  hasPendingRotation,
  PENDING_ROTATION_NOTICE,
  resolvePendingRotation,
} from "./workflow-pending-rotation";
import {
  accountKeyTrustedKeys,
  authoredAtFloor,
  type Boundary,
  adminClient,
  base64,
  bytesToHex,
  collectSigningTrust,
  createDeviceAdmin,
  deviceProofOption,
  fromBase64,
  hexToBytes,
  historySigningKeys,
  opaqueEnvironmentId,
  parseBoundary,
  projectGrantVerification,
  rawPublicKey,
  readTrustedHead,
  resolveRequestedEnvironmentReference,
  rotationOwedNotice,
  safeProjectEpoch,
  statePath,
  verifyDeviceBundle,
  type WorkflowOptions,
  type WorkflowSession,
  workspaceBoundaryFields,
  writeTrustedHead,
  zeros,
} from "./workflow-core";
import {
  bootstrapProjectGrant,
  wrapEpochKeyToPeers,
} from "./workflow-epoch-grants";

// What a teammate must do so this User's Devices can read the Project. The
// service only lists this User's own Devices to a pull, so another person's
// pull can never share keys with this User: an owner or admin has to choose
// to share them, in the web app or with dotrelay team share-keys.
const SHARE_PROJECT_KEYS_HOW =
  'in the DotRelay web app, they open Members and choose "Share project keys" for you. Or they run dotrelay team share-keys <your-github-login>.';

export const SHARE_PROJECT_KEYS_STEP = `A team owner or admin has to share the project keys with you. To do that, ${SHARE_PROJECT_KEYS_HOW}`;

// Names who can fix a missing Project key: another of this User's own
// Devices when one holds the key, otherwise an owner or admin.
export const missingProjectKeyNotice = (
  input: Readonly<{
    readonly ownDeviceHoldsKey: boolean;
    readonly accountKeyUnlocked: boolean;
  }>,
): string => {
  // A locked Device trusts none of the account's other Devices (ADR 0022),
  // so unlocking comes before any share from them.
  if (!input.accountKeyUnlocked)
    return input.ownDeviceHoldsKey
      ? `This device doesn't have the project key yet, and it's locked. Unlock it with dotrelay device recover, then run dotrelay pull again. It then reads the project key from your account, or gets it from another of your devices after you run dotrelay pull there. Otherwise a team owner or admin can share the project keys with you. To do that, ${SHARE_PROJECT_KEYS_HOW}`
      : `This device doesn't have the project key yet. ${SHARE_PROJECT_KEYS_STEP} Then run dotrelay pull again.`;
  return input.ownDeviceHoldsKey
    ? `This device doesn't have the project key yet, but another of your devices can read this project. Run dotrelay pull on that device, then run dotrelay pull here again. Otherwise a team owner or admin can share the project keys with you. To do that, ${SHARE_PROJECT_KEYS_HOW}`
    : `This device doesn't have the project key yet. ${SHARE_PROJECT_KEYS_STEP} Then run dotrelay pull again.`;
};

// id instead of creating another Environment to publish into. Each CLI process
// builds a fresh options object per run, so object identity tracks the
// invocation; in-process callers that reuse one options object across runs
// (test harnesses) share the memo, which is the intended behaviour.
const createdEnvironmentByInvocation = new WeakMap<object, string>();

// The signing keys of teammates the user hasn't confirmed, as the service and
// their own rosters report them. They only say who sent a key, never that it
// can be used.
const unconfirmedSigningKeys = (
  reported: Boundary,
  users: ReadonlyMap<string, UserAccountTrust>,
): Uint8Array[] => {
  const unconfirmed = (userId: string): boolean => {
    const user = users.get(userId);
    return (
      userId !== reported.session.userId &&
      !(user?.status === "verified" && user.confirmed)
    );
  };
  return [
    ...reported.signingTrustDevices
      .filter((device) => unconfirmed(device.userId))
      .flatMap((device) => {
        try {
          return [hexToBytes(device.signingPublicKey)];
        } catch {
          return [];
        }
      }),
    ...[...users.values()]
      .filter((user) => unconfirmed(user.userId))
      .flatMap((user) => user.roster?.devices ?? [])
      .map((device) => device.signingPublicKey),
  ];
};

export const loadWorkflowSession = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
): Promise<WorkflowSession> => {
  const knownDeviceId =
    options.deviceId ??
    (await readDeviceId(
      deviceMetadataPath(options.stateDirectory, options.profile.pin),
    ));
  const admin = knownDeviceId
    ? createDeviceAdmin(options, knownDeviceId)
    : adminClient(options);
  const { readWorktreeContext } = await import("./context");
  const localContext = await readWorktreeContext(options.contextPath);
  let requestedEnvironment =
    options.environmentId ??
    resolveRequestedEnvironmentReference(parsed, localContext);
  if (
    requestedEnvironment !== undefined &&
    !opaqueEnvironmentId.test(requestedEnvironment)
  ) {
    const projectId = localContext?.projectId;
    if (projectId === undefined) {
      // Project link and environment resolution both need a signed-in
      // Device, so a missing session is reported before a missing link.
      const token = await createSessionStore(options.credentials).get(
        options.profile.pin,
      );
      if (!token)
        throw new CliError(
          "authentication",
          "you're not signed in to this server. Run dotrelay login.",
          {},
          "authentication_required",
        );
      throw new CliInvocationError(
        "this worktree isn't linked to a project, so the environment can't be looked up. Run dotrelay project link.",
      );
    }
    requestedEnvironment = (
      await resolveEnvironmentReference(
        admin,
        projectId,
        requestedEnvironment,
        {
          noInput: options.noInput,
          ...(options.prompt ? { prompt: options.prompt } : {}),
          ...(options.terminal ? { terminal: options.terminal } : {}),
        },
      )
    ).id;
  }
  // Best-effort display-name refresh before the boundary is read so the
  // names shown for this Device and its peers reflect the current hostname.
  if (knownDeviceId)
    await admin
      .post(
        "/api/v1/devices/self",
        (() => {
          const client = describeCliClient();
          return {
            client: {
              displayName: client.displayName,
              clientKind: client.clientKind,
              ...(client.osName ? { osName: client.osName } : {}),
              ...(client.clientSummary
                ? { clientSummary: client.clientSummary }
                : {}),
            },
          };
        })(),
        ["name", "clientKind", "osName", "clientSummary", "nameOverridden"],
      )
      .catch(() => undefined);
  let boundary = parseBoundary(
    await admin.get(
      `/api/v1/workspace/boundary${requestedEnvironment ? `?environment=${encodeURIComponent(requestedEnvironment)}` : ""}`,
      workspaceBoundaryFields,
    ),
  );
  if (!boundary.session.active || !boundary.session.userId)
    throw new CliError(
      "authentication",
      "you're not signed in to this server. Run dotrelay login.",
      {},
      "authentication_required",
    );
  if (!boundary.device.active)
    throw knownDeviceId
      ? new CliError(
          "authentication",
          "this device isn't active on this server. Run dotrelay device enroll or dotrelay device recover.",
          {},
          "device_not_active",
        )
      : new CliError(
          "authentication",
          "this machine isn't set up as a device on this server yet. Run dotrelay login or dotrelay device enroll.",
          {},
          "device_bundle_missing",
        );
  if (!knownDeviceId)
    throw new CliError(
      "authentication",
      "this machine isn't set up as a device on this server yet. Run dotrelay login or dotrelay device enroll.",
      {},
      "device_bundle_missing",
    );
  const deviceId = knownDeviceId;
  const {
    bundle,
    keys,
    encryptionPublicKey: deviceEncryptionPublicKey,
    signingPublicKey: deviceSigningPublicKey,
  } = await verifyDeviceBundle(
    options,
    boundary,
    deviceId,
    "this device isn't active on this server. Run dotrelay device enroll or dotrelay device recover.",
  );
  if (!boundary.cryptoAvailable)
    throw new CliError(
      "crypto",
      "the server doesn't support the encryption this version of DotRelay uses",
      {},
      "crypto_provider_unavailable",
    );
  if (!boundary.epochCurrent)
    throw new CliError(
      "conflict",
      "the project's keys were rotated since this device last synced",
      {},
      "stale_epoch",
    );
  if (boundary.rotationRequired)
    throw new CliError(
      "conflict",
      "this project's keys have to be rotated first. A team owner or admin needs to run dotrelay project rotate.",
      {},
      "rotation_required",
    );
  if (
    !boundary.environment.projectId ||
    !boundary.environment.teamId ||
    !boundary.environment.projectEpoch
  )
    throw new CliError(
      "conflict",
      "the server didn't say which project this environment belongs to",
      {},
      "environment_context_missing",
    );
  let selectedEnvironment =
    requestedEnvironment ?? boundary.environment.id ?? undefined;
  let createdEnvironmentId: string | undefined;
  if (!selectedEnvironment) {
    if (parsed.command !== "init")
      throw new CliInvocationError(
        "no environment is selected. Pass --environment <environment-id-or-label>.",
      );
    const earlier = createdEnvironmentByInvocation.get(options);
    if (earlier !== undefined) {
      // A previous phase of this invocation already created the Environment.
      createdEnvironmentId = earlier;
      selectedEnvironment = earlier;
    } else {
      createdEnvironmentId = (
        await createEnvironment(admin, boundary.environment.projectId)
      ).id;
      createdEnvironmentByInvocation.set(options, createdEnvironmentId);
      selectedEnvironment = createdEnvironmentId;
    }
  }
  const token = await createSessionStore(options.credentials).get(
    options.profile.pin,
  );
  if (!token)
    throw new CliError(
      "authentication",
      "you're not signed in to this server. Run dotrelay login.",
      {},
      "authentication_required",
    );
  // A Device that holds the Account Master Key opens the Project Epoch Key
  // from the Account Key Envelope the service holds, so it reads
  // pre-existing content without any peer. A peer that already holds the
  // current epoch grant owns the real key in the meantime: self-minting a
  // fresh random key can never decrypt pre-existing content and blocks the
  // peer re-share, so the key must come from a Device that holds it.
  const pendingActions: string[] = [];
  const peerHoldsEpochKey = boundary.peerDevices.some(
    (peer) => peer.hasEpochGrant,
  );
  let accountMasterKey: Uint8Array | null = null;
  try {
    accountMasterKey = await loadAccountMasterKey(options, deviceId);
  } catch {
    accountMasterKey = null;
  }
  // From here on every key list comes from a verified Account Device roster
  // (ADR 0015): the boundary is narrowed before any key is used.
  const reportedBoundary = boundary;
  const accountTrust = await establishAccountTrust({
    options,
    boundary,
    userId: boundary.session.userId,
    deviceId,
    accountMasterKey,
    encryptionPublicKey: await rawPublicKey(deviceEncryptionPublicKey),
    signingPublicKey: new Uint8Array(
      await crypto.subtle.exportKey("raw", deviceSigningPublicKey),
    ),
  });
  boundary = accountTrust.boundary;
  pendingActions.push(...accountTrust.notices);
  // The narrowed boundary keeps the identity fields checked above.
  if (
    !boundary.session.userId ||
    !boundary.environment.projectId ||
    !boundary.environment.teamId ||
    !boundary.environment.projectEpoch
  )
    throw new CliError(
      "conflict",
      "the server didn't say which project this environment belongs to",
      {},
      "environment_context_missing",
    );
  // A rotation moves a Project forward for good: the service may not hand
  // this installation an epoch older than one it already accepted (ADR 0022).
  let trustPins: AccountTrustPins = accountTrust.resolution.pins;
  try {
    assertProjectEpochCurrent(
      trustPins,
      boundary.environment.projectId,
      safeProjectEpoch(boundary.environment.projectEpoch),
    );
  } catch (error) {
    throw projectEpochTrustFailure(error);
  }
  let epochKey: Uint8Array | undefined;
  let epochEnvelopePublished = false;
  // A rotation from this Device whose commit was uncertain left its new key
  // sealed locally. When the served link proves it committed, that key is
  // this epoch's key: adopt it before anything could mint another one.
  const recoveredRotation = await resolvePendingRotation({
    options,
    boundary,
    encryptionPrivateKey: keys.encryptionPrivateKey,
    trustedSigningKeys: historySigningKeys(
      boundary,
      await exportSigningPublicKey(deviceSigningPublicKey),
    ),
    cancel: (operationId) =>
      createProtocolTransport({
        origin: options.profile.origin,
        authorization: `Bearer ${token}`,
        ...deviceProofOption(createDeviceAdmin(options, deviceId)),
        ...(options.fetch ? { fetch: options.fetch as never } : {}),
      })
        .cancel({ operationId, deviceId })
        .then(
          () => true,
          () => false,
        ),
  });
  const recoveredRotationKey = recoveredRotation?.key;
  if (recoveredRotationKey) epochKey = recoveredRotationKey;
  else if (
    boundary.environment.projectId &&
    (await hasPendingRotation(options, boundary.environment.projectId))
  )
    pendingActions.push(PENDING_ROTATION_NOTICE);
  const { projectId } = boundary.environment;
  const projectEpoch = safeProjectEpoch(boundary.environment.projectEpoch);
  // Opens this User's envelope for the session's Project and epoch, or
  // undefined when it is for another one or fails verification.
  const openEpochEnvelope = async (
    object: string,
    masterKey: Uint8Array,
  ): Promise<Uint8Array | undefined> => {
    try {
      const envelope = parseAccountKeyEnvelope(
        fromBase64(object, "account key envelope"),
      );
      if (
        envelope.projectId === undefined ||
        bytesToHex(envelope.projectId) !== bytesToHex(uuidToBytes(projectId)) ||
        envelope.projectEpoch !== projectEpoch
      )
        return undefined;
      return await openAccountKeyEnvelope(envelope, masterKey, {
        trustedKeys: accountKeyTrustedKeys(
          boundary,
          await exportSigningPublicKey(deviceSigningPublicKey),
        ),
        context: {
          serverProfileId: uuidToBytes(options.profile.pin.serverProfileId),
          userId: bundle.userId,
          // The envelope's deviceId/userIdentityGeneration are the creator
          // Device's (signature-authenticated); do not pin them to the opener.
          envelopeType: envelope.envelopeType,
          projectId: envelope.projectId,
          projectEpoch: envelope.projectEpoch,
        },
      });
    } catch {
      return undefined;
    }
  };
  // Saves an epoch key to the account and returns the key now in force.
  // Another Device can save one after this session read the boundary: an open
  // dashboard polls during setup and keys the Project init just created. The
  // first saved key wins, so a freshly minted key gives way to it. A key this
  // Device already held is proven ("keep") and never does: swapping it would
  // lose what it sealed, and a recovered rotation's only copy.
  const publishEpochKey = async (
    contentKey: Uint8Array,
    masterKey: Uint8Array,
    userId: string,
    onConflict: "adopt" | "keep",
  ): Promise<Uint8Array> => {
    const envelope = await createAccountKeyEnvelope({
      serverProfileId: options.profile.pin.serverProfileId,
      userId: uuidToBytes(userId),
      deviceId: uuidToBytes(deviceId),
      createdAtMs: Date.now(),
      accountMasterKey: masterKey,
      signingPrivateKey: keys.signingPrivateKey,
      kind: {
        type: "projectEpochKey",
        projectId: uuidToBytes(projectId),
        projectEpoch,
        contentKey,
      },
    });
    const operationId = crypto.randomUUID();
    try {
      await createDeviceAdmin(options, deviceId).post(
        "/api/v1/account-keys/envelopes",
        {
          operationId,
          objectId: crypto.randomUUID(),
          object: base64(encodeProtocolObject(envelope.object)),
          projectId,
          projectEpoch: String(projectEpoch),
          ciphertextHash: sha384ToHex(await sha384(envelope.ciphertext)),
          ciphertextLength: envelope.ciphertext.length,
        },
        ["objectId", "idempotent"],
        { idempotencyKey: operationId },
      );
      return contentKey;
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== "state_conflict")
        throw error;
    }
    const latest = parseBoundary(
      await admin.get(
        `/api/v1/workspace/boundary?environment=${encodeURIComponent(selectedEnvironment)}`,
        workspaceBoundaryFields,
      ),
    );
    const saved = latest.accountKeyEnvelope
      ? await openEpochEnvelope(latest.accountKeyEnvelope, masterKey)
      : undefined;
    if (!saved)
      throw new CliError(
        "conflict",
        "another device already saved a key for this project epoch to your account, and this device couldn't use it. Run the command again to retry.",
        {},
        "account_key_envelope_conflict",
      );
    if (onConflict === "keep" && bytesToHex(saved) !== bytesToHex(contentKey))
      throw new CliError(
        "conflict",
        "another device saved a different key for this project epoch to your account. This device kept its own key and shared nothing.",
        {},
        "account_key_envelope_conflict",
      );
    return saved;
  };
  if (
    epochKey === undefined &&
    accountMasterKey !== null &&
    boundary.accountKeyEnvelope !== undefined
  )
    epochKey = await openEpochEnvelope(
      boundary.accountKeyEnvelope,
      accountMasterKey,
    );
  // An epoch this installation already holds a key for never gets a new
  // one, whatever the service reports about grants and peers.
  const epochKeyPinned = Object.hasOwn(
    trustPins.projects?.[boundary.environment.projectId.toLowerCase()]?.keys ??
      {},
    String(safeProjectEpoch(boundary.environment.projectEpoch)),
  );
  const refuseNewEpochKey = (): void => {
    if (epochKeyPinned)
      throw projectEpochTrustFailure(
        new ProjectEpochTrustError("key-mismatch"),
      );
  };
  if (
    epochKey === undefined &&
    accountMasterKey !== null &&
    !boundary.grantsReady &&
    !peerHoldsEpochKey &&
    boundary.environment.projectId !== null
  ) {
    refuseNewEpochKey();
    // No Device holds this epoch's key, so this unlocked Device establishes
    // it: a fresh random Project Epoch Key wrapped by the User's AMK.
    const userId = boundary.session.userId;
    if (userId === undefined)
      throw new CliError(
        "transient",
        "the server didn't say who you're signed in as. Run dotrelay login.",
        {},
        "session_invalid",
      );
    epochKey = await publishEpochKey(
      crypto.getRandomValues(new Uint8Array(32)),
      accountMasterKey,
      userId,
      "adopt",
    );
    epochEnvelopePublished = true;
  } else if (epochKey === undefined && boundary.epochGrant) {
    const grant = fromBase64(boundary.epochGrant, "project epoch grant");
    const verification = projectGrantVerification(
      boundary,
      deviceId,
      options.profile.pin.serverProfileId,
      await exportSigningPublicKey(deviceSigningPublicKey),
    );
    try {
      epochKey = await openProjectEpochGrant(
        grant,
        keys.encryptionPrivateKey,
        verification,
      );
    } catch (error) {
      // A new member's first key comes from a teammate they haven't confirmed
      // yet. The key stays unopened, but the commands that show and confirm
      // that teammate's fingerprint must still run. Confirming someone fixes
      // nothing when the signer is already trusted, or is nobody known. The
      // narrowed boundary leaves out a teammate whose identity changed, so
      // the signer is looked up in what the service reported.
      if (
        !(error instanceof ProjectEpochGrantVerificationError) ||
        (await isSignedByTrustedKey(
          parseProtocolObject(grant),
          verification.trustedSigningKeys,
        )) ||
        !(await isSignedByTrustedKey(
          parseProtocolObject(grant),
          unconfirmedSigningKeys(
            reportedBoundary,
            accountTrust.resolution.users,
          ),
        ))
      )
        throw error;
      if (
        parsed.command !== "team" ||
        (parsed.subcommand !== "members" && parsed.subcommand !== "trust")
      )
        throw new CliError(
          "crypto",
          "the project key this device was sent is signed by someone whose account you haven't confirmed, so it wasn't used. Run dotrelay team members --fingerprints and compare the sender's fingerprint with them over another channel. Then run dotrelay team trust <user-id> and try again.",
          {},
          "trust_failed",
        );
    }
  } else if (
    epochKey === undefined &&
    accountMasterKey === null &&
    !boundary.grantsReady &&
    !peerHoldsEpochKey
  ) {
    refuseNewEpochKey();
    epochKey = await bootstrapProjectGrant(
      options,
      token,
      boundary,
      deviceId,
      keys,
    );
  } else if (epochKey === undefined && !boundary.grantsReady) {
    pendingActions.push(
      missingProjectKeyNotice({
        ownDeviceHoldsKey: peerHoldsEpochKey,
        accountKeyUnlocked: accountMasterKey !== null,
      }),
    );
  }
  // Whichever path delivered it, a key for an epoch this installation
  // already pinned must be the same key (ADR 0022).
  if (epochKey && boundary.environment.projectId)
    try {
      await assertPinnedProjectEpochKeys(trustPins, {
        serverProfileId: options.profile.pin.serverProfileId,
        projectId: boundary.environment.projectId,
        keys: new Map([
          [safeProjectEpoch(boundary.environment.projectEpoch), epochKey],
        ]),
      });
    } catch (error) {
      throw projectEpochTrustFailure(error);
    }
  // Older or independently bootstrapped Devices can hold a valid grant
  // without an Account Key Envelope. Publish the real key before claiming
  // that recovery on another Device will open this Project.
  if (
    epochKey &&
    accountMasterKey &&
    !boundary.accountKeyEnvelope &&
    !epochEnvelopePublished &&
    boundary.environment.projectId &&
    boundary.session.userId
  )
    await publishEpochKey(
      epochKey,
      accountMasterKey,
      boundary.session.userId,
      "keep",
    );
  if (recoveredRotationKey && boundary.environment.projectId) {
    if (accountMasterKey === null)
      await grantRecoveredKeyToSelf({
        options,
        boundary,
        deviceId,
        encryptionPublicKey: deviceEncryptionPublicKey,
        signingPrivateKey: keys.signingPrivateKey,
        epochKey: recoveredRotationKey,
      });
    await clearPendingRotation(
      options,
      boundary.environment.projectId,
      recoveredRotation?.operationId ?? "",
    );
  }
  // A locked Device's missing Account Master Key is surfaced by the device
  // backup/recover commands, not here: the missing-grant action above already
  // names the actionable fix when the epoch key is unavailable, and an empty
  // Environment needs no key at all.
  if (epochKey) {
    for (const action of await wrapEpochKeyToPeers(
      options,
      token,
      boundary,
      deviceId,
      keys,
      epochKey,
    ))
      pendingActions.push(action);
  }
  // The rotation itself is what clears the obligation, so project rotate
  // does not repeat the advice it is acting on.
  if (
    boundary.environment.rotationOwed &&
    !(parsed.command === "project" && parsed.subcommand === "rotate")
  )
    pendingActions.push(rotationOwedNotice(boundary.environment.rotationOwed));
  if (pendingActions.length > 0 && !parsed.json) {
    const output = options.terminal?.output ?? process.stderr;
    for (const action of pendingActions)
      output.write(`${note(action, "warn")}\n`);
  }
  const transport = createProtocolTransport({
    pendingPublication: {
      read: async () => {
        try {
          const directory = `${options.stateDirectory}/publications-${deviceId}`;
          const names = (await readdir(directory))
            .filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))
            .sort();
          return names[0]
            ? await readFile(`${directory}/${names[0]}`, "utf8")
            : null;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      },
      write: async (value, operationId) => {
        if (!/^[0-9a-f-]{36}$/i.test(operationId))
          throw new Error("Invalid publication operation id");
        const path = `${options.stateDirectory}/publications-${deviceId}/${operationId}.json`;
        if (value === null) await rm(path, { force: true });
        else await atomicWriteProtectedFile(path, value);
      },
    },
    origin: options.profile.origin,
    authorization: `Bearer ${token}`,
    ...deviceProofOption(createDeviceAdmin(options, deviceId)),
    ...(options.fetch ? { fetch: options.fetch as never } : {}),
  });
  const signingPublicKey = await exportSigningPublicKey(deviceSigningPublicKey);
  // This Device's own key speaks for the User its bundle belongs to.
  const signingTrustKeys = collectSigningTrust(boundary, signingPublicKey, {
    userId: bytesToUuid(bundle.userId),
    deviceId,
  });
  let userValueKey: Uint8Array | undefined;
  if (accountMasterKey !== null && boundary.session.userId) {
    const unlockedKey = accountMasterKey;
    const ownerUserId = uuidToBytes(boundary.session.userId);
    const trustedKeys = accountKeyTrustedKeys(boundary, signingPublicKey);
    const verification = {
      trustedKeys,
      context: {
        serverProfileId: uuidToBytes(options.profile.pin.serverProfileId),
        userId: ownerUserId,
      },
      ownerUserId,
    };
    const openEnvelope = async (
      object: string,
      claimedCreatorKey?: string,
    ): Promise<Uint8Array | null> => {
      const extras = authenticatedCreatorKeys(
        claimedCreatorKey ? [claimedCreatorKey] : [],
        boundary.verifiedSigners?.account ?? [],
      );
      return openOwnedUserValueKey(
        fromBase64(object, "Only me value key envelope"),
        unlockedKey,
        extras.length === 0
          ? verification
          : {
              ...verification,
              trustedKeys: accountKeyTrustedKeys(
                boundary,
                signingPublicKey,
                extras,
              ),
            },
      );
    };
    try {
      if (boundary.userValueKeyEnvelope) {
        const opened = await openEnvelope(boundary.userValueKeyEnvelope);
        if (opened) userValueKey = opened;
      }
      if (!userValueKey) {
        const contentKey = crypto.getRandomValues(new Uint8Array(32));
        const envelope = await createAccountKeyEnvelope({
          serverProfileId: options.profile.pin.serverProfileId,
          userId: ownerUserId,
          deviceId: uuidToBytes(deviceId),
          createdAtMs: Date.now(),
          accountMasterKey: unlockedKey,
          signingPrivateKey: keys.signingPrivateKey,
          kind: {
            type: "userValueKey",
            ownerUserId,
            valueGeneration: USER_VALUE_KEY_GENERATION,
            contentKey,
          },
        });
        const operationId = crypto.randomUUID();
        try {
          await createDeviceAdmin(options, deviceId).post(
            "/api/v1/account-keys/envelopes",
            {
              operationId,
              objectId: crypto.randomUUID(),
              object: base64(encodeProtocolObject(envelope.object)),
              ownerUserId: boundary.session.userId,
              valueGeneration: String(USER_VALUE_KEY_GENERATION),
              ciphertextHash: sha384ToHex(await sha384(envelope.ciphertext)),
              ciphertextLength: envelope.ciphertext.length,
            },
            ["objectId", "idempotent"],
            { idempotencyKey: operationId },
          );
          userValueKey = contentKey;
        } catch (error) {
          if (!(error instanceof CliError) || error.code !== "state_conflict")
            throw error;
          const listed = await createDeviceAdmin(options, deviceId).get(
            "/api/v1/account-keys/envelopes",
            ["envelopes"],
          );
          const envelopes = listed.envelopes;
          if (Array.isArray(envelopes)) {
            for (const entry of envelopes) {
              if (
                !entry ||
                typeof entry !== "object" ||
                !("object" in entry) ||
                typeof entry.object !== "string" ||
                entry.envelopeType !== "user-value-key" ||
                entry.valueGeneration !== String(USER_VALUE_KEY_GENERATION)
              )
                continue;
              const claimed =
                "creatorPublicKey" in entry &&
                typeof entry.creatorPublicKey === "string"
                  ? entry.creatorPublicKey
                  : undefined;
              const opened = claimed
                ? await openEnvelope(entry.object, claimed)
                : await openEnvelope(entry.object);
              if (opened) {
                userValueKey = opened;
                break;
              }
            }
          }
        }
      }
    } catch {
      userValueKey = undefined;
    }
  }
  // Lanes sealed before a Project epoch rotation keep the earlier epoch's
  // key; the Project's key chain (ADR 0014) recovers it from the current key.
  const sharedValueKeyRing =
    epochKey &&
    boundary.environment.projectId !== null &&
    boundary.environment.teamId !== null
      ? await projectEpochKeyRing({
          options,
          deviceId,
          boundary,
          projectId: boundary.environment.projectId,
          teamId: boundary.environment.teamId,
          currentKey: epochKey,
          accountMasterKey,
          userId: bundle.userId,
          localSigningKey: signingPublicKey,
          signingPrivateKey: keys.signingPrivateKey,
        })
      : undefined;
  // Every key this session will read or seal with is pinned, and must match
  // what this installation pinned before for the same epoch.
  if (epochKey && boundary.environment.projectId) {
    try {
      const pinned = await pinProjectEpochKeys(trustPins, {
        serverProfileId: options.profile.pin.serverProfileId,
        projectId: boundary.environment.projectId,
        currentEpoch: safeProjectEpoch(boundary.environment.projectEpoch),
        keys: new Map([
          ...(sharedValueKeyRing ?? new Map<number, Uint8Array>()),
          [safeProjectEpoch(boundary.environment.projectEpoch), epochKey],
        ]),
      });
      trustPins = pinned.pins;
      if (pinned.changed) await saveAccountTrustPins(options, trustPins);
    } catch (error) {
      throw projectEpochTrustFailure(error);
    }
  }
  // Without the parent Revision this is only the Device and Membership
  // floor; each publication raises it to its head's authored-at instant.
  const authoredAtNotBeforeMs = authoredAtFloor(boundary, deviceId);
  const publicationContext: PublicationContext = {
    serverProfileId: options.profile.pin.serverProfileId,
    teamId: boundary.environment.teamId,
    projectId: boundary.environment.projectId,
    environmentId: selectedEnvironment,
    actorUserId: boundary.session.userId,
    actorDeviceId: deviceId,
    projectEpoch: safeProjectEpoch(boundary.environment.projectEpoch),
    expectedHeadId: null,
    expectedHeadHash: null,
    valueRecipientPublicKey: deviceEncryptionPublicKey,
    userDefinedValueRecipientPublicKey: deviceEncryptionPublicKey,
    signingPrivateKey: keys.signingPrivateKey,
    revisionSigningPublicKey: signingPublicKey,
    ...(epochKey ? { sharedValueSecret: epochKey } : {}),
    ...(userValueKey ? { userDefinedValueSecret: userValueKey } : {}),
    ...(authoredAtNotBeforeMs !== undefined ? { authoredAtNotBeforeMs } : {}),
  };
  const session = createVerifiedEnvironmentSession({
    context: publicationContext,
    transport,
    sharedValuePrivateKey: keys.encryptionPrivateKey,
    userDefinedValuePrivateKey: keys.encryptionPrivateKey,
    signingTrustKeys,
    // Legacy lanes apply only from this account and confirmed teammates.
    legacyLaneAuthors: boundary.verifiedSigners?.confirmedUserIds ?? [],
    ...(epochKey ? { sharedValueSecret: epochKey } : {}),
    ...(sharedValueKeyRing && sharedValueKeyRing.size > 0
      ? { sharedValueKeyRing }
      : {}),
    ...(userValueKey ? { userDefinedValueSecret: userValueKey } : {}),
  });
  return {
    boundary,
    bundle,
    keys,
    deviceId,
    transport,
    publicationContext,
    session,
    pendingActions,
    ...(sharedValueKeyRing && sharedValueKeyRing.size > 0
      ? { sharedValueKeyRing }
      : {}),
    ...(createdEnvironmentId ? { createdEnvironmentId } : {}),
  };
};

// Rebuilds the Project's epoch key ring by walking the key chain down from
// the current key. When the chain has gaps (Projects rotated before links
// existed) and this Device holds the Account Master Key, the User's past-epoch
// Account Key Envelopes are the backfill source: the missing links are
// created, published, and the chain walked again. The ring itself only ever
// comes from verified links.
const projectEpochKeyRing = async (input: {
  readonly options: WorkflowOptions;
  readonly deviceId: string;
  readonly boundary: Boundary;
  readonly projectId: string;
  readonly teamId: string;
  readonly currentKey: Uint8Array;
  readonly accountMasterKey: Uint8Array | null;
  readonly userId: Uint8Array;
  readonly localSigningKey: Uint8Array;
  readonly signingPrivateKey: CryptoKey;
}): Promise<SharedValueKeyRing> => {
  const currentEpoch = safeProjectEpoch(
    input.boundary.environment.projectEpoch,
  );
  const links: Uint8Array[] = [];
  for (const link of input.boundary.epochKeyLinks) {
    try {
      links.push(fromBase64(link, "project epoch key link"));
    } catch {
      // A malformed entry claims no epoch.
    }
  }
  const binding = {
    serverProfileId: input.options.profile.pin.serverProfileId,
    teamId: input.teamId,
    projectId: input.projectId,
  };
  const trustedSigningKeys = historySigningKeys(
    input.boundary,
    input.localSigningKey,
  );
  const walk = (candidates: readonly Uint8Array[]) =>
    openProjectEpochKeyChain({
      ...binding,
      links: candidates,
      currentEpoch,
      currentKey: input.currentKey,
      trustedSigningKeys,
    });
  const chain = await walk(links);
  if (chain.break?.reason !== "missing" || input.accountMasterKey === null)
    return chain.ring;
  const past = await pastProjectEpochKeys({
    options: input.options,
    deviceId: input.deviceId,
    boundary: input.boundary,
    accountMasterKey: input.accountMasterKey,
    userId: input.userId,
    localSigningKey: input.localSigningKey,
  });
  const created = await createProjectEpochKeyLinkBackfill({
    ...binding,
    links,
    currentEpoch,
    knownKeys: new Map([...past, ...chain.ring]),
    signingDeviceId: input.deviceId,
    signingPrivateKey: input.signingPrivateKey,
  });
  if (created.length === 0) return chain.ring;
  const admin = createDeviceAdmin(input.options, input.deviceId);
  const published: Uint8Array[] = [];
  for (const link of created) {
    const operationId = crypto.randomUUID();
    try {
      await admin.post(
        `/api/v1/projects/${input.projectId}/epoch-key-links`,
        {
          operationId,
          objectId: link.objectId,
          object: base64(link.canonicalBytes),
        },
        ["objectId", "idempotent"],
        { idempotencyKey: operationId },
      );
      published.push(link.canonicalBytes);
    } catch {
      // Another client may have won this epoch; its link arrives next sync.
    }
  }
  return published.length > 0
    ? (await walk([...links, ...published])).ring
    : chain.ring;
};

// Opens the User's Account Key Envelopes for this Project's earlier epochs.
// They are only the backfill source for missing key chain links; the ring
// itself comes from the chain. An envelope that is malformed, for another
// Project, or fails verification is skipped.
const pastProjectEpochKeys = async (input: {
  readonly options: WorkflowOptions;
  readonly deviceId: string;
  readonly boundary: Boundary;
  readonly accountMasterKey: Uint8Array;
  readonly userId: Uint8Array;
  readonly localSigningKey: Uint8Array;
}): Promise<SharedValueKeyRing> => {
  const ring = new Map<number, Uint8Array>();
  const { boundary } = input;
  const projectId = boundary.environment.projectId;
  const currentEpoch = safeProjectEpoch(boundary.environment.projectEpoch);
  if (!projectId || currentEpoch <= 1) return ring;
  let envelopes: unknown;
  try {
    envelopes = (
      await createDeviceAdmin(input.options, input.deviceId).get(
        "/api/v1/account-keys/envelopes",
        ["envelopes"],
      )
    ).envelopes;
  } catch {
    return ring;
  }
  if (!Array.isArray(envelopes)) return ring;
  const projectIdHex = bytesToHex(uuidToBytes(projectId));
  for (const entry of envelopes) {
    if (
      !entry ||
      typeof entry !== "object" ||
      entry.envelopeType !== "project-epoch-key" ||
      typeof entry.object !== "string"
    )
      continue;
    try {
      const envelope = parseAccountKeyEnvelope(
        fromBase64(entry.object, "account key envelope"),
      );
      const epoch = envelope.projectEpoch;
      if (
        envelope.projectId === undefined ||
        bytesToHex(envelope.projectId) !== projectIdHex ||
        epoch === undefined ||
        epoch >= currentEpoch ||
        ring.has(epoch)
      )
        continue;
      const claimed =
        typeof entry.creatorPublicKey === "string"
          ? [entry.creatorPublicKey]
          : [];
      const extras = authenticatedCreatorKeys(
        claimed,
        boundary.verifiedSigners?.account ?? [],
      );
      ring.set(
        epoch,
        await openAccountKeyEnvelope(envelope, input.accountMasterKey, {
          trustedKeys: accountKeyTrustedKeys(
            boundary,
            input.localSigningKey,
            extras,
          ),
          context: {
            serverProfileId: uuidToBytes(
              input.options.profile.pin.serverProfileId,
            ),
            userId: input.userId,
            envelopeType: envelope.envelopeType,
            projectId: envelope.projectId,
            projectEpoch: epoch,
          },
        }),
      );
    } catch {
      // Unverifiable envelopes contribute no key.
    }
  }
  return ring;
};

// A Project epoch or key the service presents that contradicts what this
// installation already accepted (ADR 0022).
const projectEpochTrustFailure = (error: unknown): CliError => {
  if (error instanceof CliError) return error;
  if (!(error instanceof ProjectEpochTrustError)) throw error;
  return error.code === "epoch-rollback"
    ? new CliError(
        "crypto",
        "the server says this project is on an older key epoch than this machine already verified, so the epoch went backwards. Don't push from this device, and don't trust this server until you've checked it.",
        {},
        "project_epoch_rollback",
      )
    : new CliError(
        "crypto",
        "the server sent a project key that differs from the one this machine already verified for that epoch. Don't trust this server until you've checked it.",
        {},
        "project_key_mismatch",
      );
};

export const syncWorkflow = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
  // A re-sync right before publishing repeats work the user already saw
  // finish, so it runs without its own progress line.
  sync: Readonly<{ readonly quiet?: boolean }> = {},
): Promise<
  Readonly<{
    workflow: WorkflowSession;
    page: SyncPageWire;
    variables: readonly DecodedVariable[];
  }>
> => {
  const workflow = await loadWorkflowSession(options, parsed);
  const environmentId = workflow.publicationContext.environmentId;
  // The local head file records the last verified result, but the CLI does not
  // persist decrypted manifests. Replaying the chain from the stable genesis
  // anchor gives every invocation the prior Variables it needs without
  // creating a plaintext cache.
  const trustedRevisionId = environmentId;
  const trustedRevisionHash = zeros(48);
  let synced: Awaited<ReturnType<typeof workflow.session.syncAndDecode>>;
  // Fetching and verifying the history is the slow part of pull, push and
  // diff, so it gets a spinner on a terminal. Nothing else writes to the
  // terminal while it runs.
  const output = options.terminal?.output ?? process.stderr;
  const showsProgress =
    sync.quiet !== true &&
    !parsed.json &&
    !options.noInput &&
    ["pull", "push", "init", "diff"].includes(parsed.command);
  const progress = createProgress({
    output,
    live: (output as { isTTY?: boolean }).isTTY === true,
    quiet: !showsProgress,
    transient: parsed.command === "diff",
  });
  progress.start("Fetching and verifying the environment's history");
  try {
    synced = await workflow.session.syncAndDecode({
      environmentId,
      deviceId: workflow.deviceId,
      request: {
        trustedRevisionId,
        trustedRevisionHash,
        pagination: { ...(parsed.limit ? { limit: parsed.limit } : {}) },
      },
    });
  } catch (error) {
    progress.fail("Couldn't fetch the environment's history");
    if (!(error instanceof UnreadableLaneError)) throw error;
    // A legacy (format 1) lane binds no Environment, so it is applied only
    // from this account or a teammate whose identity was confirmed here
    // (ADR 0023). Name the author so the user can compare their fingerprint.
    if (error.reason === "unconfirmed-legacy-author")
      throw new CliError(
        "crypto",
        `a value in this environment was last published in an older format by a teammate you haven't confirmed on this machine${error.authorUserId ? ` (${sanitizeCliLine(error.authorUserId)})` : ""}. Compare their fingerprint (dotrelay team members --fingerprints), then confirm it with dotrelay team trust <user-id>. Or ask them to publish the value again.`,
        {},
        "unconfirmed_legacy_lane",
      );
    // The verified history says the Manifest changed but this Device cannot
    // read it: failing here keeps the local file and the trusted head
    // untouched and names the grant that must be repaired.
    const detail =
      error.laneKind === "USER_DEFINED_VALUE"
        ? "this device can't decrypt the environment's Only me values. Nothing was written. Run dotrelay device enroll or dotrelay device recover, then push the affected values again."
        : `this device can't decrypt the environment with the project key it has. Nothing was written.\n${SHARE_PROJECT_KEYS_STEP}\nThen run dotrelay pull again.`;
    throw new CliError("incomplete-export", detail, {}, "unreadable_manifest");
  }
  const live = synced.variables.filter((variable) => !variable.tombstone);
  // Count what this device actually opened: a teammate's "Only me" Value is
  // never sent here, so it isn't "decrypted".
  const count = live.filter((variable) => variable.value !== null).length;
  progress.done(
    live.length === 0
      ? "Checked the environment: nothing has been published yet"
      : `Verified the history and decrypted ${count} ${count === 1 ? "value" : "values"} on this device`,
  );
  const page = synced.page;
  const localHead = await readTrustedHead(
    statePath(options.stateDirectory, environmentId),
  );
  if (localHead) {
    const localHeadVerified = page.revisions.some(
      (revision) =>
        revision.id === localHead.id &&
        bytesToHex(revision.digest) === bytesToHex(localHead.hash),
    );
    const verifiedEmptyHead =
      localHead.id === environmentId &&
      localHead.hash.every((byte) => byte === 0) &&
      page.currentHeadId === null;
    if (!localHeadVerified && !verifiedEmptyHead)
      throw new CliError(
        "crypto",
        "the last revision this machine verified isn't in the environment's history anymore. Don't trust this server until you've checked it.",
        {},
        "trusted_head_conflict",
      );
  }
  if (page.projectEpoch !== BigInt(safeProjectEpoch(page.projectEpoch)))
    throw new CliError(
      "transient",
      "the server returned an invalid project epoch",
      {},
      "response_invalid",
    );
  // The verified history fixes how far this Project's epoch has moved. A
  // Server Profile that reports an older epoch than its own signed history
  // would have this Device seal new Values under a key from before a
  // rotation (ADR 0022).
  const verifiedEpoch = page.revisions.reduce(
    (highest, revision) =>
      revision.projectEpoch > highest ? revision.projectEpoch : highest,
    0n,
  );
  const sessionEpoch = BigInt(workflow.publicationContext.projectEpoch);
  if (page.projectEpoch < sessionEpoch || verifiedEpoch > page.projectEpoch)
    throw projectEpochTrustFailure(
      new ProjectEpochTrustError("epoch-rollback"),
    );
  // A rotation that landed while this command ran: the key this session
  // holds is no longer the current one.
  if (page.projectEpoch > sessionEpoch)
    throw new CliError(
      "conflict",
      "the project's keys were rotated while this command ran. Run it again.",
      {},
      "stale_epoch",
    );
  if (verifiedEpoch > 0n) {
    const pins = await loadAccountTrustPins(options);
    const recorded = recordProjectEpoch(
      pins,
      workflow.publicationContext.projectId,
      Number(verifiedEpoch),
    );
    if (recorded.changed) await saveAccountTrustPins(options, recorded.pins);
  }
  if (page.currentHeadId && page.currentHeadHash)
    await writeTrustedHead(
      statePath(options.stateDirectory, environmentId),
      page.currentHeadId,
      page.currentHeadHash,
      options.profile.pin.serverProfileId,
    );
  const variables = synced.variables;
  return { workflow, page, variables };
};
