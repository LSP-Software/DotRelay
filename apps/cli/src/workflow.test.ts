import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { PassThrough, Writable } from "node:stream";
import {
  accountFingerprint,
  deviceKeyFingerprint,
  formatAccountKeyTransferCode,
  createAccountKeyEnvelope,
  createAccountKeyTransfer,
  createAccountKeyWrapper,
  createCliDeviceStorage,
  createDeviceBootstrap,
  createEpochRotationArtifacts,
  createMemoryCredentialStore,
  createMemoryDeviceRecordStore,
  createProjectEpochGrantBootstrap,
  createAccountDeviceRoster,
  createProjectEpochKeyLink,
  createPublicationArtifacts,
  deriveAccountSigningKey,
  emptyAccountTrustPins,
  serializeAccountTrustPins,
  verifyAccountDeviceRoster,
  encodeRecoveryCode,
  generateAccountMasterKey,
  generateRecoveryCode,
  openAccountKeyTransfer,
  parseAccountKeyTransfer,
  projectEpochKeyCommitment,
  resetMemoryCredentialStore,
} from "@dotrelay/client";
import {
  bytesToUuid,
  createProblem,
  encodeProtocolObject,
  decodeSyncPage,
  encodeSyncPage,
  exportSigningPublicKey,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  parseProtocolObject,
  type ProblemCode,
  type SyncPageWire,
  sha384,
  uuidToBytes,
} from "@dotrelay/contracts";
import type { StrictJsonClient } from "./admin";
import { writePublicationBaseline } from "./baseline-store";
import { createSessionStore } from "./auth";
import type { CredentialStore } from "./credentials";
import { CliError, EXIT_CODES } from "./errors";
import type { GitTrackingProbe } from "./git-tracking";
import { run } from "./index";
import type { FetchFunction } from "./profile";
import {
  consumeDisplayedRecoveryCode,
  PENDING_RECOVERY_CODE_SERVICE,
} from "./workflow-account-key";
import { loadAccountTrustPins } from "./workflow-account-trust";
import { missingProjectKeyNotice } from "./workflow-session";

// Each run has a directory of its own, so two runs of this file at once can't
// read or delete each other's state.
const runDirectory = `${import.meta.dir}/.tmp-${crypto.randomUUID().slice(0, 8)}`;

const profile = {
  name: "relay",
  origin: "https://relay.example",
  pin: {
    origin: "https://relay.example",
    serverProfileId: "11111111-1111-4111-8111-111111111111",
  },
} as const;
const ids = {
  user: "22222222-2222-4222-8222-222222222222",
  device: "33333333-3333-4333-8333-333333333333",
  approver: "77777777-7777-4777-8777-777777777777",
  team: "44444444-4444-4444-8444-444444444444",
  project: "55555555-5555-4555-8555-555555555555",
  environment: "66666666-6666-4666-8666-666666666666",
} as const;

const boundary = {
  session: { active: true, userId: ids.user },
  environment: {
    headRevision: "empty-environment",
    id: ids.environment,
    projectId: ids.project,
    teamId: ids.team,
    headHash: null,
    projectEpoch: "1",
  },
  device: { active: true, id: ids.device },
  grantsReady: true,
  epochCurrent: true,
  rotationRequired: false,
  profile: { name: "relay", origin: profile.origin, pinned: true },
  crypto: { available: true },
} as const;

// The test checkout's own Git state must never steer a pull; these probes pin
// the repository state each scenario asserts on.
const gitOutside: GitTrackingProbe = async () => ({ state: "outside" });
const gitTracked: GitTrackingProbe = async () => ({ state: "tracked" });

// Builds the Account Key material a test needs to seed the fake service: an
// Account Master Key, a Recovery Code wrapper (or none), and a Project Epoch
// Key envelope sealed under the key. The CLI unwraps these locally, so the
// service only ever sees the service-visible, signed objects.
const accountKeyFixture = async (
  bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>,
  options: Readonly<{
    readonly recoveryCode?: Uint8Array;
    readonly projectEpochKey?: Uint8Array;
    readonly accountMasterKey?: Uint8Array;
  }> = {},
): Promise<{
  accountMasterKey: Uint8Array;
  recoveryCode?: Uint8Array;
  recoveryWrapperObject?: string;
  recoveryWrapperId?: string;
  envelopeObject?: string;
  projectEpochKey?: Uint8Array;
}> => {
  const keyMaterial = bootstrap.keyMaterial;
  const signingPrivateKey = keyMaterial.signingPrivateKey;
  if (!signingPrivateKey)
    throw new Error("Device signing private key is missing");
  const accountMasterKey =
    options.accountMasterKey ?? generateAccountMasterKey();
  const result: {
    accountMasterKey: Uint8Array;
    recoveryCode?: Uint8Array;
    recoveryWrapperObject?: string;
    recoveryWrapperId?: string;
    envelopeObject?: string;
    projectEpochKey?: Uint8Array;
  } = { accountMasterKey };
  if (options.recoveryCode !== undefined) {
    const wrapper = await createAccountKeyWrapper({
      serverProfileId: profile.pin.serverProfileId,
      userId: uuidToBytes(ids.user),
      deviceId: uuidToBytes(ids.device),
      userIdentityGeneration: bootstrap.bundle.userIdentityGeneration,
      createdAtMs: Date.now(),
      accountMasterKey,
      signingPrivateKey,
      kind: { type: "recoveryCode", recoveryCode: options.recoveryCode },
    });
    result.recoveryCode = options.recoveryCode;
    result.recoveryWrapperObject = Buffer.from(
      encodeProtocolObject(wrapper.object),
    ).toString("base64");
    result.recoveryWrapperId = bytesToHex(wrapper.wrapperId);
  }
  if (options.projectEpochKey !== undefined) {
    const envelope = await createAccountKeyEnvelope({
      serverProfileId: profile.pin.serverProfileId,
      userId: uuidToBytes(ids.user),
      deviceId: uuidToBytes(bootstrap.deviceId),
      createdAtMs: Date.now(),
      accountMasterKey,
      signingPrivateKey,
      kind: {
        type: "projectEpochKey",
        projectId: uuidToBytes(ids.project),
        projectEpoch: 1,
        contentKey: options.projectEpochKey,
      },
    });
    result.envelopeObject = Buffer.from(
      encodeProtocolObject(envelope.object),
    ).toString("base64");
    result.projectEpochKey = options.projectEpochKey;
  }
  return result;
};

// A fake Account Key service layered over a test's admin: it serves the
// active wrappers a test seeded, accepts transfers by id, records envelope and
// wrapper publications, and delegates every other path (session, boundary,
// environments) to the wrapped admin so a test's boundary overrides still apply.
const accountKeyService = (
  baseAdmin: StrictJsonClient,
  seed: Readonly<{
    readonly recoveryWrapper?: Readonly<{
      readonly wrapperId: string;
      readonly object: string;
      readonly creatorDeviceId?: string;
      readonly creatorPublicKey?: string;
    }>;
    readonly wrappers?: ReadonlyArray<{
      readonly wrapperId: string;
      readonly type: "passkey-prf" | "password" | "recovery-code";
      readonly object: string;
    }>;
    readonly transfer?: Readonly<{
      readonly id: string;
      readonly object: string;
    }>;
    readonly acceptBehavior?: "accepted" | "state-conflict";
    readonly establishConflict?: boolean;
  }> = {},
) => {
  const publishedWrappers: string[] = [];
  const wrapperIntents: unknown[] = [];
  const acknowledgedTransfers: string[] = [];
  const acceptedTransfers: string[] = [];
  let established = false;
  const publishedEnvelopes: string[] = [];
  const postedTransfers: Array<
    Record<string, unknown> & {
      readonly object: string;
    }
  > = [];
  const revokedWrappers: string[] = [];
  const admin: StrictJsonClient = {
    get: async (path, fields) => {
      if (path === "/api/v1/account-keys/wrappers") {
        const wrappers = seed.wrappers
          ? [...seed.wrappers]
          : seed.recoveryWrapper
            ? [
                {
                  wrapperId: seed.recoveryWrapper.wrapperId,
                  type: "recovery-code" as const,
                  object: seed.recoveryWrapper.object,
                  ...(seed.recoveryWrapper.creatorDeviceId
                    ? { creatorDeviceId: seed.recoveryWrapper.creatorDeviceId }
                    : {}),
                  ...(seed.recoveryWrapper.creatorPublicKey
                    ? {
                        creatorPublicKey: seed.recoveryWrapper.creatorPublicKey,
                      }
                    : {}),
                },
              ]
            : [];
        return { wrappers };
      }
      return baseAdmin.get(path, fields);
    },
    post: async (path, body, fields, options) => {
      if (path === "/api/v1/account-keys/wrappers") {
        if (body.intent === "establish") {
          if (established || seed.establishConflict === true)
            throw new CliError(
              "conflict",
              "account key is already established",
              {},
              "state_conflict",
            );
          established = true;
        }
        publishedWrappers.push(String(body.wrapperId));
        wrapperIntents.push(body.intent);
        return { wrapperId: body.wrapperId, idempotent: false };
      }
      if (path === "/api/v1/account-keys/wrappers/revoke") {
        revokedWrappers.push(String(body.wrapperId));
        return { revoked: true, idempotent: false };
      }
      if (path === "/api/v1/account-keys/transfers") {
        postedTransfers.push({ ...body } as (typeof postedTransfers)[number]);
        return {
          transferId: body.transferId,
          recipientDeviceId: body.recipientDeviceId,
          expiresAt: "2026-12-31T23:59:59.000Z",
          idempotent: false,
        };
      }
      if (path === "/api/v1/account-keys/envelopes") {
        publishedEnvelopes.push(
          `${body.ownerUserId ? "user" : "project"}:${String(body.objectId)}`,
        );
        return { objectId: body.objectId, idempotent: false };
      }
      const acknowledged =
        /^\/api\/v1\/account-keys\/transfers\/([^/]+)\/acknowledge$/u.exec(
          path,
        );
      if (acknowledged) {
        acknowledgedTransfers.push(acknowledged[1] ?? "");
        return { acknowledged: true, idempotent: false };
      }
      const match =
        /^\/api\/v1\/account-keys\/transfers\/([^/]+)\/accept$/u.exec(path);
      if (match) {
        acceptedTransfers.push(match[1] ?? "");
        const transfer = seed.transfer;
        if (
          !transfer ||
          transfer.id !== match[1] ||
          seed.acceptBehavior === "state-conflict"
        )
          throw new CliError(
            "conflict",
            "the account key transfer is not pending or has expired",
            {},
            "state_conflict",
          );
        return { accepted: true, object: transfer.object };
      }
      return baseAdmin.post(path, body, fields, options);
    },
  };
  return {
    admin,
    publishedWrappers: () => publishedWrappers,
    wrapperIntents: () => wrapperIntents,
    acknowledgedTransfers: () => acknowledgedTransfers,
    acceptedTransfers: () => acceptedTransfers,
    publishedEnvelopes: () => publishedEnvelopes,
    postedTransfers: () => postedTransfers,
    revokedWrappers: () => revokedWrappers,
  };
};

const bytesToHex = (value: Uint8Array): string =>
  [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const rawSigningPublicKey = async (key: CryptoKey): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.exportKey("raw", key)).slice(0, 32);
// A real peer Device key pair: the raw public key seeds the boundary so
// the CLI seals the transfer to a key it can actually find, and the
// private key lets a test prove the sealed AMK comes back unchanged.
const peerX25519 = async (): Promise<{
  readonly id: string;
  readonly encryptionPublicKey: string;
  readonly encryptionPrivateKey: CryptoKey;
}> => {
  const encryptionKeyPair = (await crypto.subtle.generateKey(
    { name: "X25519" },
    true,
    ["deriveBits"],
  )) as unknown as CryptoKeyPair;
  const publicRaw = await crypto.subtle.exportKey(
    "raw",
    encryptionKeyPair.publicKey,
  );
  return {
    id: crypto.randomUUID(),
    encryptionPublicKey: bytesToHex(new Uint8Array(publicRaw)),
    encryptionPrivateKey: encryptionKeyPair.privateKey,
  };
};

type TestSigningTrustDevice = Readonly<{
  readonly signingPublicKey: string;
  readonly deviceId?: string;
  readonly userId?: string;
  readonly deviceActiveFromMs?: number | null;
  readonly deviceActiveUntilMs?: number | null;
  readonly memberSinceMs?: number | null;
  readonly memberUntilMs?: number | null;
  readonly membershipPeriods?: readonly Readonly<{
    readonly sinceMs: number;
    readonly untilMs: number | null;
  }>[];
}>;

// The base64 Account Device roster a User's AMK signs (ADR 0015).
const signedRosterB64 = async (
  amk: Uint8Array,
  userId: string,
  version: number,
  devices: Parameters<typeof createAccountDeviceRoster>[0]["devices"],
): Promise<string> =>
  Buffer.from(
    (
      await createAccountDeviceRoster({
        serverProfileId: profile.pin.serverProfileId,
        userId,
        version,
        devices,
        signingKey: await deriveAccountSigningKey(amk, {
          serverProfileId: profile.pin.serverProfileId,
          userId,
        }),
      })
    ).canonicalBytes,
  ).toString("base64");

const hexKey = (value: string): Uint8Array =>
  Uint8Array.from(Buffer.from(value, "hex"));

// An honest Server Profile after ADR 0015: every teammate a signing trust
// entry names has published a roster, signed by their own account key, that
// lists those Devices. This Device's account is covered when the test hands
// it the Account Master Key.
const honestRosters = async (
  input: Readonly<{
    readonly bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>;
    readonly signingTrustDevices: readonly TestSigningTrustDevice[];
    readonly peerDevices: readonly Readonly<{
      readonly id: string;
      readonly encryptionPublicKey: string;
      readonly signingPublicKey?: string;
    }>[];
    readonly accountMasterKey?: Uint8Array;
  }>,
): Promise<Record<string, string>> => {
  const byUser = new Map<string, TestSigningTrustDevice[]>();
  for (const device of input.signingTrustDevices) {
    if (!device.userId || !device.deviceId) continue;
    byUser.set(device.userId, [...(byUser.get(device.userId) ?? []), device]);
  }
  const entry = (device: TestSigningTrustDevice) => ({
    deviceId: device.deviceId ?? "",
    encryptionPublicKey: crypto.getRandomValues(new Uint8Array(32)),
    signingPublicKey: hexKey(device.signingPublicKey),
    addedAtMs: 0,
    ...(typeof device.deviceActiveUntilMs === "number"
      ? { revokedAtMs: device.deviceActiveUntilMs }
      : {}),
  });
  const rosters: Record<string, string> = {};
  for (const [userId, devices] of byUser) {
    if (userId === ids.user) continue;
    rosters[userId] = await signedRosterB64(
      generateAccountMasterKey(),
      userId,
      1,
      devices.map(entry),
    );
  }
  if (input.accountMasterKey) {
    const own = new Map<
      string,
      Parameters<typeof createAccountDeviceRoster>[0]["devices"][number]
    >();
    own.set(input.bootstrap.deviceId, {
      deviceId: input.bootstrap.deviceId,
      encryptionPublicKey: input.bootstrap.x25519PublicKey,
      signingPublicKey: input.bootstrap.ed25519PublicKey,
      addedAtMs: 0,
    });
    for (const device of byUser.get(ids.user) ?? [])
      if (!own.has(device.deviceId ?? ""))
        own.set(device.deviceId ?? "", entry(device));
    for (const peer of input.peerDevices)
      if (peer.signingPublicKey && !own.has(peer.id))
        own.set(peer.id, {
          deviceId: peer.id,
          encryptionPublicKey: hexKey(peer.encryptionPublicKey),
          signingPublicKey: hexKey(peer.signingPublicKey),
          addedAtMs: 0,
        });
    rosters[ids.user] = await signedRosterB64(
      input.accountMasterKey,
      ids.user,
      1,
      [...own.values()],
    );
  }
  return rosters;
};

const setup = async (
  options: Readonly<{
    /** Stored for this Device; its account roster is then served too. */
    readonly accountMasterKey?: Uint8Array;
    /** Overrides the honest rosters for the Users it names. */
    readonly accountRosters?: Readonly<Record<string, string | null>>;
    readonly signingTrustKeys?: readonly string[];
    readonly signingTrustDevices?: readonly TestSigningTrustDevice[];
    readonly revisions?: SyncPageWire["revisions"];
    readonly bootstrap?: Awaited<ReturnType<typeof createDeviceBootstrap>>;
    readonly withoutBoundaryEnvironment?: boolean;
    readonly rotationOwed?: Readonly<Record<string, unknown>>;
    readonly finalizeProblem?: ProblemCode;
    readonly grantsReady?: boolean;
    readonly epochGrant?: string;
    readonly accountKeyEnvelope?: string;
    readonly peerDevices?: readonly Readonly<{
      readonly id: string;
      readonly encryptionPublicKey: string;
      readonly hasEpochGrant: boolean;
      readonly name?: string;
      readonly clientKind?: string;
      readonly osName?: string;
      readonly clientSummary?: string;
    }>[];
  }> = {},
): Promise<{
  credentials: CredentialStore;
  deviceStorage: ReturnType<typeof createCliDeviceStorage>;
  admin: StrictJsonClient;
  fetch: FetchFunction;
  profilePath: string;
  stateDirectory: string;
  bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>;
  createdEnvironments: string[];
}> => {
  const { mkdir } = await import("node:fs/promises");
  const stateDirectory = `${runDirectory}/state-${crypto.randomUUID()}`;
  await mkdir(stateDirectory, { recursive: true });
  const profilePath = `${stateDirectory}/profile.json`;
  await Bun.write(
    profilePath,
    JSON.stringify({ version: 1, profiles: [profile] }),
  );
  const credentials = createMemoryCredentialStore();
  await createSessionStore(credentials).save(profile.pin, "session-token");
  const deviceStorage = createCliDeviceStorage(profile.pin, credentials, {
    recordStore: createMemoryDeviceRecordStore(),
  });
  const bootstrap =
    options.bootstrap ??
    (await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    }));
  await deviceStorage.save(bootstrap.bundle);
  if (options.accountMasterKey)
    await deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(bootstrap.deviceId) },
      options.accountMasterKey,
    );
  // A completed enrollment always records its Device id next to the bundle.
  const { writeDeviceId, deviceMetadataPath } =
    await import("./device-storage");
  await writeDeviceId(
    deviceMetadataPath(stateDirectory, profile.pin),
    profile.pin,
    bootstrap.deviceId,
  );
  const workspaceBoundary = {
    ...boundary,
    environment: {
      ...boundary.environment,
      id: options.withoutBoundaryEnvironment ? null : boundary.environment.id,
      ...(options.rotationOwed ? { rotationOwed: options.rotationOwed } : {}),
    },
    ...(options.signingTrustKeys
      ? { signingTrustKeys: options.signingTrustKeys }
      : {}),
    ...(options.signingTrustDevices
      ? { signingTrustDevices: options.signingTrustDevices }
      : {}),
    ...(options.epochGrant ? { epochGrant: options.epochGrant } : {}),
    ...(options.peerDevices ? { peerDevices: options.peerDevices } : {}),
    ...(options.accountKeyEnvelope
      ? { accountKeyEnvelope: options.accountKeyEnvelope }
      : {}),
    ...(options.grantsReady !== undefined
      ? { grantsReady: options.grantsReady }
      : {}),
    accountRosters: {
      ...(await honestRosters({
        bootstrap,
        signingTrustDevices: options.signingTrustDevices ?? [],
        peerDevices: (options.peerDevices ?? []) as never,
        ...(options.accountMasterKey
          ? { accountMasterKey: options.accountMasterKey }
          : {}),
      })),
      ...(options.accountRosters ?? {}),
    },
  };
  const createdEnvironments: string[] = [];
  const admin: StrictJsonClient = {
    get: async (path) => {
      if (path === "/api/v1/session")
        return { authenticated: true, user: { id: ids.user } };
      if (path === `/api/v1/projects/${ids.project}/environments`)
        return {
          environments: [
            {
              id: ids.environment,
              projectId: ids.project,
              label: "development",
              lifecycle: "active",
              currentHeadId: null,
            },
          ],
        };
      if (path === "/api/v1/teams")
        return { teams: [{ id: ids.team, name: "Platform" }] };
      return workspaceBoundary;
    },
    post: async (path) => {
      if (path === `/api/v1/projects/${ids.project}/environments`) {
        createdEnvironments.push(ids.environment);
        return {
          id: ids.environment,
          projectId: ids.project,
          label: "development",
          lifecycle: "active",
          currentHeadId: null,
        };
      }
      return {};
    },
  };
  const stagedObjects = new Map<string, Uint8Array>();
  let revisions: SyncPageWire["revisions"] = options.revisions ?? [];
  // Serves at most 256 objects in each page, whole Revisions only, as the
  // service does.
  const syncPage = (cursor?: string) => {
    const previous = revisions.at(-1);
    const start = cursor
      ? revisions.findIndex((revision) => revision.id === cursor) + 1
      : 0;
    let end = start;
    let objects = 0;
    for (const revision of revisions.slice(start)) {
      objects += revision.objects.length;
      if (end > start && objects > 256) break;
      end += 1;
    }
    return encodeSyncPage({
      environmentId: ids.environment,
      trustedRevisionId: ids.environment,
      trustedRevisionHash: new Uint8Array(48),
      currentHeadId: previous?.id ?? null,
      currentHeadHash: previous?.digest ?? null,
      // An honest page reports the Project's current epoch, never one below
      // its own history.
      projectEpoch: revisions.reduce(
        (highest, revision) =>
          revision.projectEpoch > highest ? revision.projectEpoch : highest,
        1n,
      ),
      revisions: revisions.slice(start, end),
      nextCursor:
        end < revisions.length ? (revisions[end - 1]?.id ?? null) : null,
    });
  };
  const fetcher: FetchFunction = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input as never, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/sync")) {
      const body = (await request.json().catch(() => ({}))) as {
        pagination?: { cursor?: string };
      };
      return new Response(syncPage(body.pagination?.cursor));
    }
    if (path.endsWith("/begin"))
      return Response.json({
        operationId: crypto.randomUUID(),
        status: "STAGED",
        idempotent: false,
        expiresAt: "2026-09-02T00:00:00Z",
      });
    const staging = /\/staging\/([^/]+)$/u.exec(path);
    if (staging?.[1] && request.method === "PUT") {
      stagedObjects.set(
        staging[1],
        new Uint8Array(await request.arrayBuffer()),
      );
      return Response.json({ staged: true }, { status: 201 });
    }
    if (path.endsWith("/finalize") && request.method === "POST") {
      if (options.finalizeProblem) {
        const problem = createProblem(options.finalizeProblem);
        return Response.json(problem, { status: problem.status });
      }
      const body = (await request.json()) as Record<string, unknown>;
      const revisionBody = body.revision as Record<string, unknown>;
      const revisionObjectId = revisionBody.protocolObjectId;
      if (typeof revisionObjectId !== "string")
        return Response.json(
          { error: "revision object id missing" },
          { status: 400 },
        );
      const revisionBytes = stagedObjects.get(revisionObjectId);
      if (!revisionBytes)
        return Response.json(
          { error: "revision object was not staged" },
          { status: 400 },
        );
      const parsedRevision = parseProtocolObject(revisionBytes);
      const revisionId = parsedRevision.get(16);
      const mutation = parsedRevision.get(35);
      const authoredAtMs = parsedRevision.get(34);
      if (!(revisionId instanceof Uint8Array) || typeof mutation !== "number")
        return Response.json(
          { error: "staged revision is malformed" },
          { status: 400 },
        );
      const previous = revisions.at(-1);
      // Some tests script a newer /sync page than this history, so only a
      // head this history has moved past is stale.
      if (
        revisions
          .slice(0, -1)
          .some((candidate) => candidate.id === body.expectedHeadId)
      )
        return Response.json(createProblem("stale_head"), { status: 409 });
      // Mirror the database revisions_parent_shape_check and the API's
      // genesis_exists guard so a permissive fake can never hide a mutation
      // that the real Server Profile would reject.
      if (mutation === 1 && previous)
        return Response.json(
          createProblem("genesis_exists", { headId: previous.id }),
          { status: 409 },
        );
      if (mutation !== 1 && !previous)
        return Response.json(createProblem("invalid_request"), { status: 400 });
      const objects = await Promise.all(
        [...stagedObjects.entries()].map(async ([objectId, bytes]) =>
          Object.freeze({
            objectId,
            canonicalBytes: bytes,
            digest: await sha384(bytes),
          }),
        ),
      );
      const digest = await sha384(revisionBytes);
      const revision = Object.freeze({
        id: bytesToUuid(revisionId),
        digest,
        parentId: previous?.id ?? null,
        parentHash: previous?.digest ?? null,
        mutation,
        projectEpoch: 1n,
        authoredAtMs:
          typeof authoredAtMs === "bigint"
            ? authoredAtMs
            : BigInt(typeof authoredAtMs === "number" ? authoredAtMs : 0),
        rollbackTargetId:
          typeof revisionBody.rollbackTargetId === "string"
            ? revisionBody.rollbackTargetId
            : null,
        objects: Object.freeze(objects),
      });
      revisions = Object.freeze([...revisions, revision]);
      stagedObjects.clear();
      return Response.json(
        { revisionId: revision.id, idempotent: false },
        { status: 201 },
      );
    }
    if (request.method === "DELETE") {
      stagedObjects.clear();
      return Response.json({ cancelled: true });
    }
    return Response.json({});
  };
  return {
    credentials,
    deviceStorage,
    admin,
    fetch: fetcher,
    profilePath,
    stateDirectory,
    bootstrap,
    createdEnvironments,
  };
};

// R10: the packaged CLI never takes the Recovery Code in argv, so these
// tests hand it over through a 0600 file, exactly like an automation caller.
const writeCodeFile = async (code: string, name: string): Promise<string> => {
  const path = `${runDirectory}/code-${name}`;
  await writeFile(path, code, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
};

beforeEach(async () => {
  await mkdir(runDirectory, { recursive: true });
});

afterEach(async () => {
  // The in-memory credential store is process-wide, so clear it to keep a
  // stored Account Master Key (or wrapping secret) from leaking across tests.
  resetMemoryCredentialStore();
  await rm(runDirectory, { recursive: true, force: true });
});

describe("protected CLI workflows", () => {
  test("pulls an empty Environment to stdout without requiring reveal", async () => {
    const runtime = await setup();
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--stdout",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("\n");
    expect(result.stderr).toBe("");
  });

  test("pulls with an Environment label resolved to the stable id before the boundary", async () => {
    const runtime = await setup();
    const contextPath = `${runtime.stateDirectory}/context.json`;
    await Bun.write(
      contextPath,
      JSON.stringify({
        serverProfileId: profile.pin.serverProfileId,
        projectId: ids.project,
      }),
    );
    const boundaryRequests: string[] = [];
    const admin = {
      get: async (path: string, fields: readonly string[]) => {
        if (path.startsWith("/api/v1/workspace/boundary"))
          boundaryRequests.push(path);
        return runtime.admin.get(path, fields);
      },
      post: runtime.admin.post,
    };
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        "development",
        "--stdout",
      ],
      { ...runtime, admin, worktreeConfig: contextPath },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("\n");
    expect(boundaryRequests).toEqual([
      `/api/v1/workspace/boundary?environment=${ids.environment}`,
    ]);
  });

  test("env use names login before project link when no session is stored", async () => {
    const runtime = await setup();
    await createSessionStore(runtime.credentials).remove(profile.pin);
    const result = await run(
      ["env", "use", "development", "--profile", "relay", "--json"],
      {
        ...runtime,
        worktreeConfig: `${runtime.stateDirectory}/no-context.json`,
      },
    );
    expect(result.exitCode).toBe(6);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "authentication",
      code: "authentication_required",
      exitCode: 6,
    });
    expect(String(diagnostic.detail)).not.toContain("project link");
  });

  test("env use names project link when a session exists but no Project is linked", async () => {
    const runtime = await setup();
    const result = await run(
      ["env", "use", "development", "--profile", "relay", "--json"],
      {
        ...runtime,
        worktreeConfig: `${runtime.stateDirectory}/no-context.json`,
      },
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "invocation",
      exitCode: 2,
    });
    expect(String(diagnostic.detail)).toContain("project link");
  });

  test("pull with an Environment label and no session names login before project link", async () => {
    const runtime = await setup();
    await createSessionStore(runtime.credentials).remove(profile.pin);
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        "development",
        "--output",
        `${runtime.stateDirectory}/pulled.json`,
        "--json",
      ],
      {
        ...runtime,
        worktreeConfig: `${runtime.stateDirectory}/no-context.json`,
      },
    );
    expect(result.exitCode).toBe(6);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "authentication",
      code: "authentication_required",
      exitCode: 6,
    });
    expect(String(diagnostic.detail)).not.toContain("project link");
  });

  test("init accepts an Environment label as its positional argument", async () => {
    const runtime = await setup();
    const contextPath = `${runtime.stateDirectory}/context.json`;
    await Bun.write(
      contextPath,
      JSON.stringify({
        serverProfileId: profile.pin.serverProfileId,
        projectId: ids.project,
      }),
    );
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const boundaryRequests: string[] = [];
    const admin = {
      get: async (path: string, fields: readonly string[]) => {
        if (path.startsWith("/api/v1/workspace/boundary"))
          boundaryRequests.push(path);
        return runtime.admin.get(path, fields);
      },
      post: runtime.admin.post,
    };
    const result = await run(
      [
        "init",
        "development",
        "--profile",
        "relay",
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      { ...runtime, admin, worktreeConfig: contextPath },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"ok":true');
    expect(result.stdout).not.toContain("postgres://secret");
    expect(boundaryRequests.length).toBeGreaterThan(0);
    for (const request of boundaryRequests)
      expect(request).toBe(
        `/api/v1/workspace/boundary?environment=${ids.environment}`,
      );
  });

  test("init --no-input uses the selected server profile without --profile", async () => {
    const runtime = await setup();
    await Bun.write(
      runtime.profilePath,
      JSON.stringify({ version: 1, profiles: [profile], selected: "relay" }),
    );
    const contextPath = `${runtime.stateDirectory}/context.json`;
    await Bun.write(
      contextPath,
      JSON.stringify({
        serverProfileId: profile.pin.serverProfileId,
        projectId: ids.project,
      }),
    );
    const input = `${runtime.stateDirectory}/selected-profile.env`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const result = await run(
      [
        "init",
        "development",
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      { ...runtime, worktreeConfig: contextPath },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("refuses Values a peer Device signed when only plain signing trust keys name it", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    // Another Device of this account, listed in its signed roster.
    const peer = await generateSigningKeyPair();
    const peerId = "bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc";
    const peerHex = bytesToHex(await rawSigningPublicKey(peer.publicKey));
    const artifacts = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://example",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: peerId,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: peer.privateKey,
        mutation: "GENESIS",
      },
    );
    const revisionObject = artifacts.stagedObjects.find(
      (object) =>
        object.objectId === artifacts.request.revision.protocolObjectId,
    );
    if (!revisionObject) throw new Error("revision object is missing");
    const parsedRevision = parseProtocolObject(revisionObject.bytes);
    const digest = await sha384(revisionObject.bytes);
    const runtime = await setup({
      bootstrap,
      accountMasterKey: generateAccountMasterKey(),
      signingTrustKeys: [peerHex],
      peerDevices: [
        {
          id: peerId,
          encryptionPublicKey: "22".repeat(32),
          signingPublicKey: peerHex,
          hasEpochGrant: true,
        } as never,
      ],
      revisions: [
        {
          id: artifacts.request.revision.id,
          digest,
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: parsedRevision.get(35) as number,
          projectEpoch: 1n,
          authoredAtMs: BigInt(artifacts.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            artifacts.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--stdout",
        "--no-input",
      ],
      runtime,
    );
    // A plain key binds no author to the Revision it signs, so the CLI
    // trusts only its own key when the boundary names no signing Devices
    // (ADR 0023). The peer's Revision does not verify.
    expect(result.exitCode).toBe(EXIT_CODES.crypto);
    expect(result.stderr).toContain("doesn't verify");
    expect(result.stdout).not.toContain("postgres://example");
  });

  test("pulls Values signed by a peer Device through its trust entry windows", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    // Another Device of this account, listed in its signed roster.
    const peer = await generateSigningKeyPair();
    const peerId = "bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc";
    const artifacts = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://example",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: peerId,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: peer.privateKey,
        mutation: "GENESIS",
      },
    );
    const revisionObject = artifacts.stagedObjects.find(
      (object) =>
        object.objectId === artifacts.request.revision.protocolObjectId,
    );
    if (!revisionObject) throw new Error("revision object is missing");
    const parsedRevision = parseProtocolObject(revisionObject.bytes);
    const digest = await sha384(revisionObject.bytes);
    const runtime = await setup({
      bootstrap,
      accountMasterKey: generateAccountMasterKey(),
      signingTrustDevices: [
        {
          signingPublicKey: bytesToHex(
            await rawSigningPublicKey(peer.publicKey),
          ),
          deviceId: peerId,
          userId: ids.user,
          deviceActiveFromMs: 0,
          deviceActiveUntilMs: null,
          memberSinceMs: 0,
          memberUntilMs: null,
        },
      ],
      revisions: [
        {
          id: artifacts.request.revision.id,
          digest,
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: parsedRevision.get(35) as number,
          projectEpoch: 1n,
          authoredAtMs: BigInt(artifacts.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            artifacts.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--stdout",
        "--no-input",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DATABASE_URL='postgres://example'");
    expect(result.stderr).toBe("");
  });

  test("rejects a Revision authored after its signing Device's window closed", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const peer = await generateSigningKeyPair();
    const closedAtMs = Date.now() - 60_000;
    const artifacts = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://example",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: peer.privateKey,
        mutation: "GENESIS",
      },
    );
    const revisionObject = artifacts.stagedObjects.find(
      (object) =>
        object.objectId === artifacts.request.revision.protocolObjectId,
    );
    if (!revisionObject) throw new Error("revision object is missing");
    const parsedRevision = parseProtocolObject(revisionObject.bytes);
    const digest = await sha384(revisionObject.bytes);
    const runtime = await setup({
      bootstrap,
      signingTrustDevices: [
        {
          signingPublicKey: bytesToHex(
            await rawSigningPublicKey(peer.publicKey),
          ),
          deviceId: ids.device,
          userId: ids.user,
          deviceActiveFromMs: 0,
          deviceActiveUntilMs: closedAtMs,
          memberSinceMs: 0,
          memberUntilMs: null,
        },
      ],
      revisions: [
        {
          id: artifacts.request.revision.id,
          digest,
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: parsedRevision.get(35) as number,
          projectEpoch: 1n,
          authoredAtMs: BigInt(artifacts.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            artifacts.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const outputPath = `${runtime.stateDirectory}/pull-output`;
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        outputPath,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(EXIT_CODES.crypto);
    let written = "";
    try {
      written = await Bun.file(outputPath).text();
    } catch {
      // A rejected pull must not materialize the Values file.
    }
    expect(written).not.toContain("postgres://example");
    expect(JSON.parse(result.stderr)).toMatchObject({
      category: "crypto",
      code: "history_unverifiable",
    });
  });

  // A genesis Revision signed by `signingPrivateKey` at `nowMs`, ready to
  // seed the fake service's history.
  // A teammate whose Membership periods ADR 0017 is about; the honest
  // Server Profile serves their signed roster.
  const teammate = {
    userId: "abababab-abab-4bab-8bab-abababababab",
    deviceId: "acacacac-acac-4cac-8cac-acacacacacac",
  } as const;

  const seedGenesis = async (
    bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>,
    signingPrivateKey: CryptoKey,
    nowMs: number,
    actor: Readonly<{ userId: string; deviceId: string }> = {
      userId: ids.user,
      deviceId: ids.device,
    },
  ): Promise<SyncPageWire["revisions"][number]> => {
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const artifacts = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://example",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: actor.userId,
        actorDeviceId: actor.deviceId,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey,
        mutation: "GENESIS",
        nowMs,
      },
    );
    const revisionObject = artifacts.stagedObjects.find(
      (object) =>
        object.objectId === artifacts.request.revision.protocolObjectId,
    );
    if (!revisionObject) throw new Error("revision object is missing");
    return {
      id: artifacts.request.revision.id,
      digest: await sha384(revisionObject.bytes),
      parentId: ids.environment,
      parentHash: new Uint8Array(48),
      mutation: 1,
      projectEpoch: 1n,
      authoredAtMs: BigInt(artifacts.request.revision.authoredAtMs),
      rollbackTargetId: null,
      objects: await Promise.all(
        artifacts.stagedObjects.map(async (object) =>
          Object.freeze({
            objectId: object.objectId,
            canonicalBytes: object.bytes,
            digest: await sha384(object.bytes),
          }),
        ),
      ),
    };
  };

  const pullStdout = (runtime: Awaited<ReturnType<typeof setup>>) =>
    run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--stdout",
        "--no-input",
      ],
      runtime,
    );

  test("verifies a Revision authored during the author's earlier Membership period (ADR 0017)", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await generateSigningKeyPair();
    const authoredAtMs = Date.now() - 3 * 60 * 60_000;
    const revision = await seedGenesis(
      bootstrap,
      peer.privateKey,
      authoredAtMs,
      teammate,
    );
    const currentSinceMs = Date.now() - 60_000;
    const entry = {
      signingPublicKey: bytesToHex(await rawSigningPublicKey(peer.publicKey)),
      deviceId: teammate.deviceId,
      userId: teammate.userId,
      deviceActiveFromMs: 0,
      deviceActiveUntilMs: null,
      // The current period alone starts after the Revision was authored.
      memberSinceMs: currentSinceMs,
      memberUntilMs: null,
    };
    const withPeriods = await setup({
      bootstrap,
      signingTrustDevices: [
        {
          ...entry,
          membershipPeriods: [
            { sinceMs: authoredAtMs - 60_000, untilMs: authoredAtMs + 60_000 },
            { sinceMs: currentSinceMs, untilMs: null },
          ],
        },
      ],
      revisions: [revision],
    });
    const verified = await pullStdout(withPeriods);
    expect(verified.exitCode).toBe(0);
    expect(verified.stdout).toContain("DATABASE_URL='postgres://example'");
    // Without the earlier period the same history is refused.
    resetMemoryCredentialStore();
    const currentOnly = await setup({
      bootstrap,
      signingTrustDevices: [entry],
      revisions: [revision],
    });
    const refused = await pullStdout(currentOnly);
    expect(refused.exitCode).toBe(EXIT_CODES.crypto);
    expect(refused.stdout).not.toContain("postgres://example");
  });

  test("refuses a Revision authored between two Membership periods", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await generateSigningKeyPair();
    const authoredAtMs = Date.now() - 3 * 60 * 60_000;
    const currentSinceMs = Date.now() - 60_000;
    const runtime = await setup({
      bootstrap,
      signingTrustDevices: [
        {
          signingPublicKey: bytesToHex(
            await rawSigningPublicKey(peer.publicKey),
          ),
          deviceId: teammate.deviceId,
          userId: teammate.userId,
          deviceActiveFromMs: 0,
          deviceActiveUntilMs: null,
          memberSinceMs: currentSinceMs,
          memberUntilMs: null,
          membershipPeriods: [
            { sinceMs: 0, untilMs: authoredAtMs - 60_000 },
            { sinceMs: currentSinceMs, untilMs: null },
          ],
        },
      ],
      revisions: [
        await seedGenesis(bootstrap, peer.privateKey, authoredAtMs, teammate),
      ],
    });
    const refused = await pullStdout(runtime);
    expect(refused.exitCode).toBe(EXIT_CODES.crypto);
    expect(refused.stdout).not.toContain("postgres://example");
  });

  const historyJson = async (runtime: Awaited<ReturnType<typeof setup>>) => {
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    return JSON.parse(history.stdout) as {
      revisions: Array<{ authoredAtMs: string }>;
      pendingActions?: string[];
    };
  };

  test("push raises a slow clock to this Device's Membership activation", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.signingPublicKey)
      throw new Error("Device signing public key is missing");
    // The service activated this Membership two minutes "ahead" of the
    // local clock; a Revision stamped with the local time would be refused.
    const memberSinceMs = Date.now() + 120_000;
    const runtime = await setup({
      bootstrap,
      signingTrustDevices: [
        {
          signingPublicKey: bytesToHex(
            await rawSigningPublicKey(bootstrap.keyMaterial.signingPublicKey),
          ),
          deviceId: ids.device,
          userId: ids.user,
          deviceActiveFromMs: 0,
          deviceActiveUntilMs: null,
          memberSinceMs,
          memberUntilMs: null,
          membershipPeriods: [{ sinceMs: memberSinceMs, untilMs: null }],
        },
      ],
    });
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    const [genesis] = (await historyJson(runtime)).revisions;
    expect(BigInt(genesis?.authoredAtMs ?? "0")).toBeGreaterThanOrEqual(
      BigInt(memberSinceMs),
    );
  });

  test("push never stamps a Revision before the head it chains onto", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.signingPrivateKey)
      throw new Error("Device signing private key is missing");
    // The head was authored by a Device whose clock runs ahead of this one.
    const headAuthoredAtMs = Date.now() + 120_000;
    const runtime = await setup({
      bootstrap,
      revisions: [
        await seedGenesis(
          bootstrap,
          bootstrap.keyMaterial.signingPrivateKey,
          headAuthoredAtMs,
        ),
      ],
    });
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://updated\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--force",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    const revisions = (await historyJson(runtime)).revisions;
    expect(revisions).toHaveLength(2);
    expect(BigInt(revisions[1]?.authoredAtMs ?? "0")).toBeGreaterThanOrEqual(
      BigInt(headAuthoredAtMs),
    );
  });

  test("a Revision the service refuses for its timestamp asks to check the clock", async () => {
    const runtime = await setup({
      finalizeProblem: "authored_at_out_of_range",
    });
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(4);
    const diagnostic = JSON.parse(pushed.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      category: "conflict",
      code: "authored_at_out_of_range",
    });
    expect(String(diagnostic.detail)).toContain("system clock");
  });

  test("reports an owed rotation as a pending action without blocking", async () => {
    const runtime = await setup({
      rotationOwed: {
        since: "2026-11-01T09:30:00.000Z",
        sinceEpoch: "1",
        membershipRemovals: 1,
        deviceRevocations: 2,
      },
    });
    const body = await historyJson(runtime);
    expect(body.pendingActions).toEqual([
      "1 member removed and 2 devices revoked since 2026-11-01. Removing access doesn't erase what they already pulled. A team owner or admin should run dotrelay project rotate, then change the secrets they could read.",
    ]);
    // Advice only: a pull still completes.
    const pulled = await pullStdout(runtime);
    expect(pulled.exitCode).toBe(0);
  });

  test("stages and finalizes an encrypted genesis publication", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const result = await run(
      [
        "init",
        ids.environment,
        "--profile",
        "relay",
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"ok":true');
    expect(result.stdout).not.toContain("postgres://secret");
  });

  test("push into an empty Environment publishes exactly one genesis Revision", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    expect(JSON.parse(pushed.stdout)).toMatchObject({
      ok: true,
      message: "Published",
    });
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    expect(JSON.parse(history.stdout)).toMatchObject({
      ok: true,
      revisions: [expect.objectContaining({ mutation: 1 })],
    });
  });

  test("retrying push after a published genesis resolves the head without a second Revision", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const publishArgs = [
      "push",
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--from",
      input,
      "--classify",
      "DATABASE_URL=shared",
      "--no-input",
      "--json",
    ];
    const published = await run(publishArgs, runtime);
    expect(published.exitCode).toBe(0);
    const retried = await run(publishArgs, runtime);
    expect(retried.exitCode).toBe(0);
    expect(JSON.parse(retried.stdout)).toMatchObject({
      ok: true,
      lanes: 0,
      message: "up to date, nothing to publish",
    });
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    expect(JSON.parse(history.stdout)).toMatchObject({
      ok: true,
      revisions: [expect.objectContaining({ mutation: 1 })],
    });
  });

  test("retrying push with changed content after a published genesis publishes an update against the verified head", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const publishArgs = [
      "push",
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--from",
      input,
      "--classify",
      "DATABASE_URL=shared",
      "--no-input",
      "--json",
    ];
    const published = await run(publishArgs, runtime);
    expect(published.exitCode).toBe(0);
    expect(JSON.parse(published.stdout)).toMatchObject({
      ok: true,
      message: "Published",
    });
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://rotated\n");
    const retried = await run(publishArgs, runtime);
    expect(retried.exitCode).toBe(0);
    expect(JSON.parse(retried.stdout)).toMatchObject({
      ok: true,
      message: "Published",
    });
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    const historyBody = JSON.parse(history.stdout) as {
      ok: boolean;
      revisions: Array<{ mutation: number }>;
    };
    expect(historyBody.ok).toBe(true);
    expect(historyBody.revisions.map((revision) => revision.mutation)).toEqual([
      1, 2,
    ]);
  });

  test("init and push into a populated Environment publish manifest updates", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const seeded = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://seeded",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
        mutation: "GENESIS",
      },
    );
    const seededRevisionObject = seeded.stagedObjects.find(
      (object) => object.objectId === seeded.request.revision.protocolObjectId,
    );
    if (!seededRevisionObject) throw new Error("revision object is missing");
    const runtime = await setup({
      bootstrap,
      revisions: [
        {
          id: seeded.request.revision.id,
          digest: await sha384(seededRevisionObject.bytes),
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: 1,
          projectEpoch: 1n,
          authoredAtMs: BigInt(seeded.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            seeded.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://seeded\nNEW_TOKEN=fresh\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "NEW_TOKEN=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(
      input,
      "DATABASE_URL=postgres://updated\nNEW_TOKEN=fresh\n",
    );
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    const historyBody = JSON.parse(history.stdout) as {
      ok: boolean;
      revisions: Array<{ mutation: number }>;
    };
    expect(historyBody.ok).toBe(true);
    expect(historyBody.revisions).toHaveLength(3);
    for (const revision of historyBody.revisions.slice(1))
      expect(revision.mutation).toBe(2);
  });

  test("init persists the Environment it created for later invocations", async () => {
    const runtime = await setup({ withoutBoundaryEnvironment: true });
    const input = `${runDirectory}/input`;
    const contextPath = `${runDirectory}/state-context-${crypto.randomUUID()}`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const result = await run(
      [
        "init",
        "--profile",
        "relay",
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      { ...runtime, worktreeConfig: contextPath },
    );
    expect(result.exitCode).toBe(0);
    expect(runtime.createdEnvironments).toEqual([ids.environment]);
    expect(JSON.parse(await Bun.file(contextPath).text())).toEqual({
      serverProfileId: profile.pin.serverProfileId,
      projectId: ids.project,
      environmentId: ids.environment,
    });
    const reuse = await run(
      ["pull", "--profile", "relay", "--stdout", "--no-input"],
      { ...runtime, worktreeConfig: contextPath },
    );
    expect(reuse.exitCode).toBe(0);
    expect(reuse.stdout).toContain("DATABASE_URL='postgres://secret'");
    expect(runtime.createdEnvironments).toEqual([ids.environment]);
  });

  test("classifies and confirms genesis publication from the terminal", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const terminalInput = new PassThrough();
    const terminalOutput = new PassThrough();
    const renderedChunks: string[] = [];
    terminalOutput.on("data", (chunk) => {
      renderedChunks.push(chunk.toString("utf8"));
    });
    terminalInput.write("\ny\n");
    terminalInput.end();
    const result = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--json",
      ],
      {
        ...runtime,
        terminal: { input: terminalInput, output: terminalOutput },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"ok":true');
    expect(result.stdout).not.toContain("postgres://secret");
    const rendered = renderedChunks.join("");
    expect(rendered).toContain("1 new variable in .env. Who gets each value?");
    expect(rendered).toContain("DATABASE_URL");
    expect(rendered).toContain("Team");
    expect(rendered).toContain("Publish? [y/N]");
  });

  test("toggles Variable ownership from the classification board", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const terminalInput = new PassThrough();
    const terminalOutput = new PassThrough();
    const renderedChunks: string[] = [];
    terminalOutput.on("data", (chunk) => {
      renderedChunks.push(chunk.toString("utf8"));
    });
    terminalInput.write("1\n\ny\n");
    terminalInput.end();
    const result = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--json",
      ],
      {
        ...runtime,
        terminal: { input: terminalInput, output: terminalOutput },
      },
    );
    expect(result.exitCode).toBe(0);
    const rendered = renderedChunks.join("");
    expect(rendered).toContain("API_KEY");
    expect(rendered).toContain("Only me");
  });

  test("push keeps existing Variable ownership and only classifies new names", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(
      input,
      "DATABASE_URL=postgres://secret\nAPI_KEY=tok\nNEW_TOKEN=fresh\n",
    );
    const terminalInput = new PassThrough();
    const terminalOutput = new PassThrough();
    const renderedChunks: string[] = [];
    terminalOutput.on("data", (chunk) => {
      renderedChunks.push(chunk.toString("utf8"));
    });
    terminalInput.write("\ny\n");
    terminalInput.end();
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--json",
      ],
      {
        ...runtime,
        terminal: { input: terminalInput, output: terminalOutput },
      },
    );
    expect(pushed.exitCode).toBe(0);
    const rendered = renderedChunks.join("");
    expect(rendered).toContain("NEW_TOKEN");
    expect(rendered).not.toContain("DATABASE_URL");
    expect(rendered).not.toContain("API_KEY");
  });

  test("push of existing Variables does not require --classify under --no-input", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://changed\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    expect(pushed.stdout).toContain('"ok":true');
  });

  test("push still requires --classify for new Variables under --no-input", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://secret\nNEW_TOKEN=fresh\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(2);
    expect(pushed.stderr).toContain("new variables need --classify");
  });

  test("diffs local dotenv names against the Environment without Values", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "KEEP=same\nCHANGED=prev\nGONE=old\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "KEEP=shared",
        "--classify",
        "CHANGED=shared",
        "--classify",
        "GONE=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "KEEP=same\nCHANGED=next\nNEW=fresh\n");
    const result = await run(
      [
        "diff",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--reveal",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      added: ["NEW"],
      updated: ["CHANGED"],
      removed: ["GONE"],
      unchangedCount: 1,
    });
    expect(result.stdout).not.toContain("same");
    expect(result.stdout).not.toContain("next");
    expect(result.stdout).not.toContain("fresh");
    expect(result.stdout).not.toContain("old");
    expect(result.stdout).not.toContain("prev");
  });

  test("diff human output masks Values until --reveal", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "KEEP=same\nCHANGED=prev\nGONE=old\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "KEEP=shared",
        "--classify",
        "CHANGED=shared",
        "--classify",
        "GONE=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "KEEP=same\nCHANGED=next\nNEW=fresh\n");
    const namesOnly = await run(
      [
        "diff",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
      ],
      runtime,
    );
    expect(namesOnly.exitCode).toBe(0);
    expect(namesOnly.stdout).toContain("1 added, 1 updated, 1 removed");
    expect(namesOnly.stdout).toContain("NEW");
    expect(namesOnly.stdout).toContain("CHANGED");
    expect(namesOnly.stdout).toContain("GONE");
    expect(namesOnly.stdout).not.toContain("KEEP");
    expect(namesOnly.stdout).not.toContain("fresh");
    expect(namesOnly.stdout).not.toContain("next");
    expect(namesOnly.stdout).not.toContain("prev");
    expect(namesOnly.stdout).not.toContain("old");
    expect(namesOnly.stdout).not.toContain("••••••••");
    const revealed = await run(
      [
        "diff",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--reveal",
        "--no-input",
      ],
      runtime,
    );
    expect(revealed.exitCode).toBe(0);
    expect(revealed.stdout).toContain("NEW");
    expect(revealed.stdout).toContain("+  fresh");
    expect(revealed.stdout).toContain("CHANGED  Team");
    expect(revealed.stdout).toContain("-  prev");
    expect(revealed.stdout).toContain("+  next");
    expect(revealed.stdout).toContain("GONE  Team");
    expect(revealed.stdout).toContain("-  old");
    const matching = await run(
      [
        "diff",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        `${runDirectory}/missing`,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(matching.exitCode).toBe(8);
    expect(JSON.parse(matching.stderr)).toMatchObject({
      code: "input_read_failed",
    });
    await Bun.write(input, "KEEP=same\nCHANGED=prev\nGONE=old\n");
    const unchanged = await run(
      [
        "diff",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
      ],
      runtime,
    );
    expect(unchanged.exitCode).toBe(0);
    expect(unchanged.stdout).toContain("Your .env matches the environment");
  });

  test("push confirmation describes the changed Variable instead of the live count", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=abc123x\nAPI_KEY=tok\n");
    const questions: string[] = [];
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
      },
    );
    expect(pushed.exitCode).toBe(0);
    expect(questions).toEqual(["Publish? [y/N]"]);
    expect(questions[0]).not.toContain("abc123x");
    expect(questions[0]).not.toContain("postgres://secret");
    expect(pushed.stdout).not.toContain("abc123x");
    expect(pushed.stdout).not.toContain("postgres://secret");
  });

  test("push --reveal shows plaintext Values only in that confirmation", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=abc123x\nAPI_KEY=tok\n");
    const questions: string[] = [];
    const revealed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--reveal",
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
      },
    );
    expect(revealed.exitCode).toBe(0);
    expect(questions).toEqual(["Publish? [y/N]"]);
    expect(revealed.stdout).not.toContain("abc123x");
    expect(revealed.stdout).not.toContain("postgres://secret");
    // The next review goes back to the masked default: reveal is scoped to
    // the single review it was requested for.
    await Bun.write(input, "DATABASE_URL=abc123x\nAPI_KEY=rotated\n");
    const masked = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return false;
        },
      },
    );
    expect(masked.exitCode).toBe(2);
    expect(questions[1]).not.toContain("rotated");
    expect(questions[1]).not.toContain("abc123x");
    expect(questions[1]).not.toContain("postgres://secret");
    expect(masked.stderr).toContain(
      "you didn't confirm, so nothing was published",
    );
    expect(masked.stderr).not.toContain("rotated");
    expect(masked.stderr).not.toContain("abc123x");
    expect(masked.stderr).not.toContain("postgres://secret");
  });

  test("a declined or failed publication leaks no Values even with --debug", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    await Bun.write(input, "DATABASE_URL=abc123x\nAPI_KEY=tok\n");
    const declined = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--debug",
      ],
      {
        ...runtime,
        confirm: async () => false,
      },
    );
    expect(declined.exitCode).toBe(2);
    expect(declined.stderr).toContain("└  Nothing was published");
    expect(declined.stderr).not.toContain("abc123x");
    expect(declined.stderr).not.toContain("postgres://secret");
    expect(declined.stdout).not.toContain("abc123x");
  });

  test("push confirmation lists added and removed Variables", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://secret\nNEW_TOKEN=fresh\n");
    const questions: string[] = [];
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "NEW_TOKEN=shared",
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
      },
    );
    expect(pushed.exitCode).toBe(0);
    expect(questions).toEqual(["Publish? [y/N]"]);
    expect(questions[0]).not.toContain("fresh");
    expect(questions[0]).not.toContain("tok");
    expect(pushed.stdout).not.toContain("fresh");
    expect(pushed.stdout).not.toContain("tok");
  });

  test("pull confirmation masks the Values that will replace the local file", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\nGONE=old\n");
    const questions: string[] = [];
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
        gitTrackingProbe: gitOutside,
      },
    );
    expect(pulled.exitCode).toBe(0);
    expect(questions).toEqual([
      `Replace ${input} with decrypted values? [y/N]`,
    ]);
    expect(questions[0]).not.toContain("postgres://local");
    expect(questions[0]).not.toContain("postgres://secret");
    expect(questions[0]).not.toContain("tok");
    expect(pulled.stdout).not.toContain("postgres://local");
    expect(pulled.stdout).not.toContain("postgres://secret");
  });

  test("pull --reveal shows plaintext Values in the replacement confirmation", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\nGONE=old\n");
    const questions: string[] = [];
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--reveal",
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
        gitTrackingProbe: gitOutside,
      },
    );
    expect(pulled.exitCode).toBe(0);
    expect(questions).toEqual([
      `Replace ${input} with decrypted values? [y/N]`,
    ]);
    expect(pulled.stdout).not.toContain("postgres://local");
    expect(pulled.stdout).not.toContain("postgres://secret");
  });

  test("pull --stdout --reveal decline leaks no Values through the error", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    const declined = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--stdout",
        "--reveal",
        "--debug",
      ],
      {
        ...runtime,
        confirm: async () => false,
      },
    );
    expect(declined.exitCode).toBe(2);
    expect(declined.stderr).toContain("└  No values were printed");
    expect(declined.stderr).not.toContain("postgres://secret");
    expect(declined.stderr).not.toContain("tok");
    expect(declined.stdout).not.toContain("postgres://secret");
  });

  test("pull reports no changes when the local file already matches", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    const questions: string[] = [];
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return false;
        },
        gitTrackingProbe: gitOutside,
      },
    );
    expect(pulled.exitCode).toBe(0);
    expect(questions).toEqual([]);
    expect(pulled.stdout).toBe(`└  ${input} already matches the environment\n`);
    expect(await Bun.file(input).text()).toBe(
      "DATABASE_URL=postgres://secret\n",
    );
  });

  test("pull --no-input retains a differing existing file without --force", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\nLOCAL_ONLY=kept\n");
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "output_conflict",
      changedCount: 3,
      exitCode: 4,
    });
    expect(String(diagnostic.detail)).toContain("it was left as it is");
    expect(String(diagnostic.detail)).toContain("--force");
    expect(String(diagnostic.detail)).not.toContain("postgres://local");
    expect(await Bun.file(input).text()).toBe(
      "DATABASE_URL=postgres://local\nLOCAL_ONLY=kept\n",
    );
    expect(await Bun.file(`${input}.previous`).exists()).toBe(false);
  });

  test("pull --no-input --force replaces the file and retains the prior copy", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\nLOCAL_ONLY=kept\n");
    const pullArguments = [
      "pull",
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--output",
      input,
      "--no-input",
      "--force",
      "--json",
    ];
    // Both local lines are edits no Revision ever held, so --force alone
    // refuses to discard them.
    const refused = await run(pullArguments, {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(refused.exitCode).toBe(4);
    expect(JSON.parse(refused.stderr)).toMatchObject({
      code: "output_conflict",
      changedCount: 2,
      variableNames: "DATABASE_URL, LOCAL_ONLY",
    });
    expect(await Bun.file(input).text()).toBe(
      "DATABASE_URL=postgres://local\nLOCAL_ONLY=kept\n",
    );
    const result = await run([...pullArguments, "--discard-local"], {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      output: input,
      previous: `${input}.previous`,
    });
    expect(await Bun.file(input).text()).toContain(
      "DATABASE_URL='postgres://secret'",
    );
    expect(await Bun.file(input).text()).toContain("API_KEY='tok'");
    expect(await Bun.file(`${input}.previous`).text()).toBe(
      "DATABASE_URL=postgres://local\nLOCAL_ONLY=kept\n",
    );
    const { stat } = await import("node:fs/promises");
    expect((await stat(`${input}.previous`)).mode & 0o777).toBe(0o600);
  });

  test("pull --no-input stays smooth for new files and matching files", async () => {
    const runtime = await setup();
    const output = `${runDirectory}/output`;
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    const fresh = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(fresh.exitCode).toBe(0);
    expect(JSON.parse(fresh.stdout)).toMatchObject({ ok: true, output });
    const written = await Bun.file(output).text();
    expect(written).toContain("DATABASE_URL='postgres://secret'");
    expect(await Bun.file(`${output}.previous`).exists()).toBe(false);
    const unchanged = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(unchanged.exitCode).toBe(0);
    expect(unchanged.stdout).toBe(
      `└  ${output} already matches the environment\n`,
    );
    expect(await Bun.file(output).text()).toBe(written);
  });

  test("pull warns when a process-control Variable first appears in the file", async () => {
    const runtime = await setup();
    const output = `${runDirectory}/output`;
    const input = `${runDirectory}/input`;
    await Bun.write(
      input,
      "DATABASE_URL=postgres://secret\nNODE_OPTIONS=--require=./x.js\n",
    );
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "NODE_OPTIONS=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    const pullArgs = [
      "pull",
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--output",
      output,
      "--no-input",
      "--json",
    ];
    const fresh = await run(pullArgs, {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(fresh.exitCode).toBe(0);
    const body = JSON.parse(fresh.stdout) as { warnings?: string[] };
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings?.[0]).toContain("NODE_OPTIONS");
    expect(body.warnings?.[0]).not.toContain("DATABASE_URL");
    // Once the file holds the Variable, a later pull does not repeat it.
    const again = await run(pullArgs, {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.stdout)).not.toHaveProperty("warnings");
  });

  test("pull keeps a Value the file single-quoted literal", async () => {
    const runtime = await setup();
    const output = `${runDirectory}/output`;
    const input = `${runDirectory}/input`;
    await Bun.write(input, "TOKEN='pa$word'\nREF=${HOME}/x\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "TOKEN=shared",
        "--classify",
        "REF=shared",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(output, "TOKEN='pa$word'\nOLD=1\n");
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--force",
        "--discard-local",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    const written = await Bun.file(output).text();
    expect(written).toContain("TOKEN='pa$word'\n");
    expect(written).toContain('REF="${HOME}/x"\n');
  });

  test("pull through a symlinked output names the file it writes", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    const target = `${runDirectory}/link-target-${crypto.randomUUID()}`;
    const link = `${runDirectory}/link-${crypto.randomUUID()}`;
    try {
      await Bun.write(input, "DATABASE_URL=postgres://secret\n");
      const initialized = await run(
        [
          "init",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--from",
          input,
          "--classify",
          "DATABASE_URL=shared",
          "--no-input",
          "--json",
        ],
        runtime,
      );
      expect(initialized.exitCode).toBe(0);
      const { symlink, realpath } = await import("node:fs/promises");
      await Bun.write(target, "OLD=1\n");
      await symlink(target, link);
      const pulled = await run(
        [
          "pull",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--output",
          link,
          "--no-input",
          "--force",
          "--discard-local",
          "--json",
        ],
        { ...runtime, gitTrackingProbe: gitOutside },
      );
      expect(pulled.exitCode).toBe(0);
      const body = JSON.parse(pulled.stdout) as Record<string, unknown>;
      expect(body.target).toBe(await realpath(target));
      expect(String(body.message)).toContain("a symlink to");
      expect(await Bun.file(target).text()).toContain("DATABASE_URL=");
    } finally {
      await rm(link, { force: true });
      await rm(target, { force: true });
    }
  });

  test("interactive pull replacement retains a recoverable prior file", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\n");
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--json",
      ],
      { ...runtime, confirm: async () => true, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    expect(await Bun.file(input).text()).toContain(
      "DATABASE_URL='postgres://secret'",
    );
    expect(await Bun.file(`${input}.previous`).text()).toBe(
      "DATABASE_URL=postgres://local\n",
    );
  });

  const seededEnvironment = async (
    runtime: Awaited<ReturnType<typeof setup>>,
    input: string,
  ): Promise<void> => {
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(initialized.exitCode).toBe(0);
  };

  test("pull establishes a repository-local Git exclusion for an untracked output", async () => {
    const runtime = await setup();
    const gitRoot = `${runDirectory}/git-${crypto.randomUUID()}`;
    try {
      await seededEnvironment(runtime, `${runDirectory}/input`);
      const gitDirectory = `${gitRoot}/.git`;
      const output = `${gitRoot}/.env`;
      const probe: GitTrackingProbe = async (path) => {
        // A temporary write target shares its output's exclusion.
        const name = path.slice(gitRoot.length + 1);
        const relativePath = name.endsWith(".tmp")
          ? name.slice(1, name.lastIndexOf(".", name.length - 5))
          : name;
        const exclusions = await readFile(
          `${gitDirectory}/info/exclude`,
          "utf8",
        ).catch(() => "");
        return Object.freeze({
          state: exclusions.includes(`/${relativePath}\n`)
            ? "ignored"
            : "untracked",
          gitDirectory,
          topLevel: gitRoot,
          relativePath,
        });
      };
      const result = await run(
        [
          "pull",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--output",
          output,
          "--no-input",
          "--json",
        ],
        { ...runtime, gitTrackingProbe: probe },
      );
      expect(result.exitCode).toBe(0);
      const body = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(body).toMatchObject({
        ok: true,
        output,
        gitExclusion: "established",
      });
      expect(String(body.message)).toContain(".git/info/exclude");
      expect(String(body.message)).toContain(
        ".git/info/exclude, so Git won't track it",
      );
      expect(await Bun.file(`${gitDirectory}/info/exclude`).text()).toBe(
        "/.env\n/..env.*.tmp\n/.env.previous\n/..env.previous.*.tmp\n/.env.previous.1\n/..env.previous.1.*.tmp\n/.env.previous.2\n/..env.previous.2.*.tmp\n",
      );
    } finally {
      await rm(gitRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  });

  test("pull reports an already-established local Git exclusion as present", async () => {
    const runtime = await setup();
    const gitRoot = `${runDirectory}/git-${crypto.randomUUID()}`;
    try {
      await mkdir(`${gitRoot}/.git/info`, { recursive: true });
      await Bun.write(
        `${gitRoot}/.git/info/exclude`,
        "/.env\n/..env.*.tmp\n/.env.previous\n/..env.previous.*.tmp\n/.env.previous.1\n/..env.previous.1.*.tmp\n/.env.previous.2\n/..env.previous.2.*.tmp\n",
      );
      await seededEnvironment(runtime, `${runDirectory}/input`);
      const output = `${gitRoot}/.env`;
      await mkdir(`${gitRoot}/.git/info`, { recursive: true });
      await Bun.write(
        `${gitRoot}/.git/info/exclude`,
        "/.env\n/..env.*.tmp\n/.env.previous\n/..env.previous.*.tmp\n/.env.previous.1\n/..env.previous.1.*.tmp\n/.env.previous.2\n/..env.previous.2.*.tmp\n",
      );
      const probe: GitTrackingProbe = async (path) =>
        Object.freeze({
          state: "ignored",
          gitDirectory: `${gitRoot}/.git`,
          topLevel: gitRoot,
          relativePath: path.slice(gitRoot.length + 1),
        });
      const result = await run(
        [
          "pull",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--output",
          output,
          "--no-input",
          "--json",
        ],
        { ...runtime, gitTrackingProbe: probe },
      );
      expect(result.exitCode).toBe(0);
      const body = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(body).toMatchObject({ ok: true, output, gitExclusion: "present" });
      expect(String(body.message)).not.toContain(".git/info/exclude");
      expect(await Bun.file(`${gitRoot}/.git/info/exclude`).text()).toBe(
        "/.env\n/..env.*.tmp\n/.env.previous\n/..env.previous.*.tmp\n/.env.previous.1\n/..env.previous.1.*.tmp\n/.env.previous.2\n/..env.previous.2.*.tmp\n",
      );
    } finally {
      await rm(gitRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  });

  test("pull refuses a Git-tracked output and offers untrack or an alternate path", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\nGONE=old\n");
    const questions: string[] = [];
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
        gitTrackingProbe: gitTracked,
      },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "output_tracked",
      exitCode: 4,
    });
    expect(String(diagnostic.detail)).toContain(`${input} is tracked by Git`);
    expect(String(diagnostic.detail)).toContain(`git rm --cached ${input}`);
    expect(String(diagnostic.detail)).toContain(
      "dotrelay pull --output <path>",
    );
    expect(questions).toEqual([]);
    expect(await Bun.file(input).text()).toBe(
      "DATABASE_URL=postgres://local\nGONE=old\n",
    );
    expect(await Bun.file(`${input}.previous`).exists()).toBe(false);
    expect(result.stderr).not.toContain("postgres://local");
    expect(result.stderr).not.toContain("postgres://secret");
    expect(result.stderr).not.toContain("tok");
  });

  test("pull --no-input --force still refuses a Git-tracked output", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://local\n");
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--no-input",
        "--force",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitTracked },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "output_tracked",
      exitCode: 4,
    });
    expect(await Bun.file(input).text()).toBe(
      "DATABASE_URL=postgres://local\n",
    );
    expect(await Bun.file(`${input}.previous`).exists()).toBe(false);
  });

  test("pull writes to a Git-ignored output and reports it as present", async () => {
    const runtime = await setup();
    const gitRoot = `${runDirectory}/git-${crypto.randomUUID()}`;
    try {
      await seededEnvironment(runtime, `${runDirectory}/input`);
      const output = `${gitRoot}/.env`;
      await mkdir(`${gitRoot}/.git/info`, { recursive: true });
      await Bun.write(
        `${gitRoot}/.git/info/exclude`,
        "/.env\n/..env.*.tmp\n/.env.previous\n/..env.previous.*.tmp\n/.env.previous.1\n/..env.previous.1.*.tmp\n/.env.previous.2\n/..env.previous.2.*.tmp\n",
      );
      const probe: GitTrackingProbe = async (path) =>
        Object.freeze({
          state: "ignored",
          gitDirectory: `${gitRoot}/.git`,
          topLevel: gitRoot,
          relativePath: path.slice(gitRoot.length + 1),
        });
      const result = await run(
        [
          "pull",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--output",
          output,
          "--no-input",
          "--json",
        ],
        { ...runtime, gitTrackingProbe: probe },
      );
      expect(result.exitCode).toBe(0);
      const body = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(body).toMatchObject({ ok: true, output, gitExclusion: "present" });
      expect(await Bun.file(output).text()).toContain(
        "DATABASE_URL='postgres://secret'",
      );
    } finally {
      await rm(gitRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  });

  test("pull skips the Git exposure check for output outside a repository", async () => {
    const runtime = await setup();
    const gitRoot = `${runDirectory}/git-${crypto.randomUUID()}`;
    try {
      await seededEnvironment(runtime, `${runDirectory}/input`);
      const output = `${gitRoot}/.env`;
      const result = await run(
        [
          "pull",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--output",
          output,
          "--no-input",
          "--json",
        ],
        { ...runtime, gitTrackingProbe: gitOutside },
      );
      expect(result.exitCode).toBe(0);
      const body = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(body).toMatchObject({ ok: true, output });
      expect("gitExclusion" in body).toBe(false);
      expect(await Bun.file(output).text()).toContain(
        "DATABASE_URL='postgres://secret'",
      );
    } finally {
      await rm(gitRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  });

  test("push keeps a Variable this file published before a pull recorded it", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const result = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      message: "up to date, nothing to publish",
    });
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    expect(
      (JSON.parse(history.stdout) as { revisions: unknown[] }).revisions,
    ).toHaveLength(1);
  });

  test("push --no-input --force publishes the removal", async () => {
    const runtime = await setup();
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\nAPI_KEY=tok\n");
    const initialized = await run(
      [
        "init",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--classify",
        "API_KEY=user-defined",
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(initialized.exitCode).toBe(0);
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const refused = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(refused.stderr)).toMatchObject({
      ok: false,
      code: "deletion_requires_approval",
    });
    const result = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--force",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      message: "Published",
      tombstones: 1,
    });
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    const historyBody = JSON.parse(history.stdout) as {
      revisions: Array<{ mutation: number }>;
    };
    expect(historyBody.revisions.map((revision) => revision.mutation)).toEqual([
      1, 2,
    ]);
  });

  test("rollback confirmation masks Values until --reveal", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const variableId = "99999999-9999-4999-8999-999999999999";
    const seeded = await createPublicationArtifacts(
      [
        {
          id: variableId,
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://secret",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
        mutation: "GENESIS",
      },
    );
    const seededRevisionObject = seeded.stagedObjects.find(
      (object) => object.objectId === seeded.request.revision.protocolObjectId,
    );
    if (!seededRevisionObject) throw new Error("revision object is missing");
    const runtime = await setup({
      bootstrap,
      revisions: [
        {
          id: seeded.request.revision.id,
          digest: await sha384(seededRevisionObject.bytes),
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: 1,
          projectEpoch: 1n,
          authoredAtMs: BigInt(seeded.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            seeded.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=abc123x\n");
    // A hand-written file with no pulled baseline replaces an existing
    // Value, which --no-input approves only with --force.
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--force",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    const questions: string[] = [];
    const revealedDeclined = await run(
      [
        "rollback",
        seeded.request.revision.id,
        "--variable",
        variableId,
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--reveal",
        "--debug",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return false;
        },
      },
    );
    expect(revealedDeclined.exitCode).toBe(2);
    expect(revealedDeclined.stderr).toContain("└  Nothing was rolled back");
    expect(revealedDeclined.stderr).not.toContain("abc123x");
    expect(revealedDeclined.stderr).not.toContain("postgres://secret");
    expect(questions).toEqual(["Roll back the selected variables? [y/N]"]);
    const rolled = await run(
      [
        "rollback",
        seeded.request.revision.id,
        "--variable",
        variableId,
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--json",
      ],
      {
        ...runtime,
        confirm: async (question) => {
          questions.push(question);
          return true;
        },
      },
    );
    expect(rolled.exitCode).toBe(0);
    expect(questions[1]).toBe("Roll back the selected variables? [y/N]");
    expect(questions[1]).not.toContain("abc123x");
    expect(questions[1]).not.toContain("postgres://secret");
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    const historyBody = JSON.parse(history.stdout) as {
      ok: boolean;
      revisions: Array<{ mutation: number }>;
    };
    expect(historyBody.ok).toBe(true);
    expect(historyBody.revisions).toHaveLength(3);
    expect(historyBody.revisions[2]?.mutation).toBe(3);
  });

  // Seeds a verified history the operator can read: a Genesis Revision with
  // a known Value, then an Update that changes it.
  const seededHistory = async (): Promise<{
    readonly runtime: Awaited<ReturnType<typeof setup>>;
    readonly genesis: Awaited<ReturnType<typeof createPublicationArtifacts>>;
    readonly variableId: string;
  }> => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const variableId = "99999999-9999-4999-8999-999999999999";
    const seeded = await createPublicationArtifacts(
      [
        {
          id: variableId,
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://secret",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
        mutation: "GENESIS",
      },
    );
    const seededRevisionObject = seeded.stagedObjects.find(
      (object) => object.objectId === seeded.request.revision.protocolObjectId,
    );
    if (!seededRevisionObject) throw new Error("revision object is missing");
    const runtime = await setup({
      bootstrap,
      revisions: [
        {
          id: seeded.request.revision.id,
          digest: await sha384(seededRevisionObject.bytes),
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: 1,
          projectEpoch: 1n,
          authoredAtMs: BigInt(seeded.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            seeded.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const input = `${runDirectory}/input`;
    await Bun.write(input, "DATABASE_URL=abc123x\n");
    // A hand-written file with no pulled baseline replaces an existing
    // Value, which --no-input approves only with --force.
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--force",
        "--json",
      ],
      runtime,
    );
    expect(pushed.exitCode).toBe(0);
    return { runtime, genesis: seeded, variableId };
  };

  test("human history renders readable dates and change context without Values", async () => {
    const { runtime, genesis } = await seededHistory();
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    expect(history.stdout).toContain("Environment development");
    expect(history.stdout).toContain("#1");
    expect(history.stdout).toContain("#2");
    expect(history.stdout).toContain("Created");
    expect(history.stdout).toContain("Update");
    expect(history.stdout).toContain(genesis.request.revision.id);
    expect(history.stdout).toContain("DATABASE_URL");
    expect(history.stdout).toContain("Team");
    expect(history.stdout).toContain("value changed");
    expect(history.stdout).toContain("current");
    // Each Revision names who published it.
    expect(history.stdout).toContain("by you");
    expect(history.stdout).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    // History output never carries Values, even the ones this Device can read.
    expect(history.stdout).not.toContain("postgres://secret");
    expect(history.stdout).not.toContain("abc123x");
  });

  test("rollback selects the target by ordinal and the Variable by name", async () => {
    const { runtime, genesis } = await seededHistory();
    const rolled = await run(
      [
        "rollback",
        "#1",
        "--variable",
        "DATABASE_URL",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--json",
      ],
      { ...runtime, confirm: async () => true },
    );
    expect(rolled.exitCode).toBe(0);
    const body = JSON.parse(rolled.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.message).toBe("Rollback published");
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    const historyBody = JSON.parse(history.stdout) as {
      revisions: Array<{
        mutation: number;
        rollbackTargetId: string | null;
      }>;
    };
    expect(historyBody.revisions).toHaveLength(3);
    expect(historyBody.revisions[2]?.mutation).toBe(3);
    expect(historyBody.revisions[2]?.rollbackTargetId).toBe(
      genesis.request.revision.id,
    );
  });

  test("rollback without a target names the positional on closed stdin", async () => {
    const { runtime } = await seededHistory();
    const input = new PassThrough();
    input.end();
    const result = await run(
      [
        "rollback",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--json",
      ],
      { ...runtime, terminal: { input, output: new PassThrough() } },
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "invocation",
      code: "invocation",
      exitCode: 2,
    });
    expect(String(diagnostic.detail)).toContain(
      "Pass the revision id or #number as an argument",
    );
  });

  test("rollback without Variables names --variable on closed stdin", async () => {
    const { runtime } = await seededHistory();
    const input = new PassThrough();
    input.end();
    const result = await run(
      [
        "rollback",
        "#1",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--json",
      ],
      { ...runtime, terminal: { input, output: new PassThrough() } },
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "invocation",
      code: "invocation",
      exitCode: 2,
    });
    expect(String(diagnostic.detail)).toContain("Pass at least one --variable");
  });

  test("rollback --no-input accepts a Variable name and a bare ordinal", async () => {
    const { runtime } = await seededHistory();
    const rolled = await run(
      [
        "rollback",
        "1",
        "--variable",
        "DATABASE_URL",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(rolled.exitCode).toBe(0);
    const body = JSON.parse(rolled.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.message).toBe("Rollback published");
  });

  test("a bare rollback chooses the target and Variables from the rendered history", async () => {
    const { runtime, genesis } = await seededHistory();
    const terminalInput = new PassThrough();
    terminalInput.end();
    const terminalOutput = new PassThrough();
    const rendered: string[] = [];
    terminalOutput.on("data", (chunk) => rendered.push(chunk.toString("utf8")));
    const rolled = await run(
      [
        "rollback",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--json",
      ],
      {
        ...runtime,
        terminal: { input: terminalInput, output: terminalOutput },
        prompt: async (question) => {
          if (question.startsWith("Roll back to which revision")) return "#1";
          if (question.startsWith("Which variables should roll back"))
            return "DATABASE_URL";
          throw new Error(`unexpected prompt: ${question}`);
        },
        confirm: async () => true,
      },
    );
    expect(rolled.exitCode).toBe(0);
    const body = JSON.parse(rolled.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.message).toBe("Rollback published");
    // The rendered history carried the readable selection context: the
    // operator picked a target from it without touching a JSON dump.
    const terminalText = rendered.join("");
    expect(terminalText).toContain("Created");
    expect(terminalText).toContain(genesis.request.revision.id);
  });

  test("rollback rejects an unknown Variable name and names the live Manifest", async () => {
    const { runtime } = await seededHistory();
    const result = await run(
      [
        "rollback",
        "#1",
        "--variable",
        "NOT_IN_MANIFEST",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic.category).toBe("invocation");
    expect(String(diagnostic.detail)).toContain(
      "there's no variable called NOT_IN_MANIFEST",
    );
    expect(String(diagnostic.detail)).toContain("DATABASE_URL");
  });

  test("rollback rejects an ordinal outside the verified history", async () => {
    const { runtime } = await seededHistory();
    const result = await run(
      [
        "rollback",
        "#99",
        "--variable",
        "DATABASE_URL",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic.category).toBe("invocation");
    expect(String(diagnostic.detail)).toContain(
      "isn't in the verified history",
    );
  });

  test("rollback rejects a Variable that did not exist in the target Revision", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    if (!bootstrap.keyMaterial.encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const genesisVariableId = "99999999-9999-4999-8999-999999999999";
    const laterVariableId = "99999999-9999-4999-8999-9999999999a0";
    const genesis = await createPublicationArtifacts(
      [
        {
          id: genesisVariableId,
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://secret",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: null,
        expectedHeadHash: null,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
        mutation: "GENESIS",
      },
    );
    const genesisRevisionObject = genesis.stagedObjects.find(
      (object) => object.objectId === genesis.request.revision.protocolObjectId,
    );
    if (!genesisRevisionObject) throw new Error("revision object is missing");
    const genesisDigest = await sha384(genesisRevisionObject.bytes);
    // A later Revision adds NEW_FLAG, so the live Manifest carries it while
    // the Genesis Revision it was added in does not.
    const later = await createPublicationArtifacts(
      [
        {
          id: genesisVariableId,
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://secret",
          required: true,
          hasDraftChange: false,
        },
        {
          id: laterVariableId,
          name: "NEW_FLAG",
          description: "Flag added after the target Revision.",
          ownership: "SHARED_VALUE",
          value: "on",
          required: false,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: genesis.request.revision.id,
        expectedHeadHash: genesisDigest,
        valueRecipientPublicKey: bootstrap.keyMaterial.encryptionPublicKey,
        signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
        mutation: "MANIFEST_UPDATE",
      },
    );
    const laterRevisionObject = later.stagedObjects.find(
      (object) => object.objectId === later.request.revision.protocolObjectId,
    );
    if (!laterRevisionObject) throw new Error("revision object is missing");
    const runtime = await setup({
      bootstrap,
      revisions: [
        {
          id: genesis.request.revision.id,
          digest: genesisDigest,
          parentId: ids.environment,
          parentHash: new Uint8Array(48),
          mutation: 1,
          projectEpoch: 1n,
          authoredAtMs: BigInt(genesis.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            genesis.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
        {
          id: later.request.revision.id,
          digest: await sha384(laterRevisionObject.bytes),
          parentId: genesis.request.revision.id,
          parentHash: genesisDigest,
          mutation: 2,
          projectEpoch: 1n,
          authoredAtMs: BigInt(later.request.revision.authoredAtMs),
          rollbackTargetId: null,
          objects: await Promise.all(
            later.stagedObjects.map(async (object) =>
              Object.freeze({
                objectId: object.objectId,
                canonicalBytes: object.bytes,
                digest: await sha384(object.bytes),
              }),
            ),
          ),
        },
      ],
    });
    const result = await run(
      [
        "rollback",
        genesis.request.revision.id,
        "--variable",
        "NEW_FLAG",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic.category).toBe("conflict");
    expect(diagnostic.code).toBe("rollback_variable_absent");
    expect(String(diagnostic.detail)).toContain("NEW_FLAG");
    // The refusal happens before any publication: the history is untouched.
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(history.exitCode).toBe(0);
    const historyBody = JSON.parse(history.stdout) as {
      revisions: unknown[];
    };
    expect(historyBody.revisions).toHaveLength(2);
  });

  test("rolling back to the current head publishes nothing", async () => {
    const { runtime } = await seededHistory();
    const rolled = await run(
      [
        "rollback",
        "#2",
        "--variable",
        "DATABASE_URL",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(rolled.exitCode).toBe(0);
    const body = JSON.parse(rolled.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.message).toBe("up to date, nothing to publish");
  });

  test("a bare rollback refuses a Variable answer that names nothing", async () => {
    const { runtime } = await seededHistory();
    const terminalInput = new PassThrough();
    terminalInput.end();
    const terminalOutput = new PassThrough();
    const result = await run(
      [
        "rollback",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--json",
      ],
      {
        ...runtime,
        terminal: { input: terminalInput, output: terminalOutput },
        prompt: async (question) => {
          if (question.startsWith("Roll back to which revision")) return "#1";
          if (question.startsWith("Which variables should roll back"))
            return " , ";
          throw new Error(`unexpected prompt: ${question}`);
        },
      },
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic.category).toBe("invocation");
    expect(String(diagnostic.detail)).toContain(
      "pick at least one variable to roll back",
    );
  });

  test("completes a Device enrollment from a protected handoff", async () => {
    const runtime = await setup();
    const requestPath = `${runDirectory}/.tmp-enrollment-request`;
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    const admin: StrictJsonClient = {
      // The machine that asks to join is not an active Device yet.
      get: async (path, fields) =>
        path === "/api/v1/workspace/boundary"
          ? { ...boundary, device: { active: false } }
          : runtime.admin.get(path, fields),
      post: async (path, body) => {
        posts.push({ path, body });
        if (path === "/api/v1/devices/enrollments")
          return { enrollmentId: body.enrollmentId };
        if (path.endsWith("/complete"))
          return { deviceId: body.deviceId, active: true, idempotent: false };
        return { approved: true, idempotent: false };
      },
    };
    const begin = await run(
      [
        "device",
        "begin",
        "--profile",
        "relay",
        "--output",
        requestPath,
        "--no-input",
        "--json",
      ],
      { ...runtime, admin },
    );
    expect(begin.exitCode).toBe(0);
    expect(begin.stdout).toContain('"active":false');
    const artifact = await Bun.file(requestPath).json();
    expect(artifact.kind).toBe("dotrelay-device-enrollment-request");
    expect(artifact).not.toHaveProperty("privateKey");

    const approverBootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.approver,
    });
    await runtime.deviceStorage.save(approverBootstrap.bundle);
    const approverPosts: Array<{
      path: string;
      body: Record<string, unknown>;
    }> = [];
    const approverAdmin: StrictJsonClient = {
      get: async (path) => {
        if (path === "/api/v1/session")
          return { authenticated: true, user: { id: ids.user } };
        return { ...boundary, device: { active: true, id: ids.approver } };
      },
      post: async (path, body) => {
        approverPosts.push({ path, body });
        return { approved: true, idempotent: false };
      },
    };

    const approve = await run(
      [
        "device",
        "approve",
        "--profile",
        "relay",
        "--from",
        requestPath,
        "--no-input",
        "--json",
      ],
      { ...runtime, admin: approverAdmin, deviceId: ids.approver },
    );
    expect(approve.exitCode).toBe(0);
    const approvePost = approverPosts.find((post) =>
      post.path.endsWith("/approve"),
    );
    // The approval activates the enrolled Device and records its
    // self-signed certificate.
    expect(approvePost?.body.certificateObjectId).toBe(
      artifact.certificateObjectId,
    );
    expect(typeof approvePost?.body.certificateObject).toBe("string");

    // Completion is performed by the prospective Device itself (the one that
    // self-started the enrollment), which `begin` recorded as this
    // installation's Device and which the approval activated. The boundary
    // must therefore report that Device as active.
    const prospectiveId = String(artifact.deviceId);
    const completeAdmin: StrictJsonClient = {
      get: async (path) => {
        if (path === "/api/v1/session")
          return { authenticated: true, user: { id: ids.user } };
        return { ...boundary, device: { active: true, id: prospectiveId } };
      },
      post: async (path, body) => {
        posts.push({ path, body });
        if (path.endsWith("/complete"))
          return { deviceId: prospectiveId, active: true, idempotent: false };
        return { approved: true, idempotent: false };
      },
    };
    const complete = await run(
      [
        "device",
        "complete",
        "--profile",
        "relay",
        "--from",
        requestPath,
        "--no-input",
        "--json",
      ],
      { ...runtime, admin: completeAdmin },
    );
    expect(complete.exitCode).toBe(0);
    expect(posts.some((post) => post.path.endsWith("/complete"))).toBe(true);
    const completePost = posts.find((post) => post.path.endsWith("/complete"));
    expect(completePost?.body.enrollmentObjectId).toBe(
      artifact.enrollmentObjectId,
    );
    expect(completePost?.body.enrollmentObjectId).not.toBe(
      artifact.enrollmentId,
    );
    // Completion only confirms the self-signed request; the Device and its
    // certificate were recorded when the enrollment started and was approved.
    expect(completePost?.body).not.toHaveProperty("certificateObjectId");
    expect(completePost?.body).not.toHaveProperty("certificateObject");
    await (
      await import("node:fs/promises")
    )
      .unlink(requestPath)
      .catch(() => undefined);
  });

  test("device backup creates a Recovery Code wrapper for an unlocked Device", async () => {
    const amk = generateAccountMasterKey();
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const backup = await run(
      ["device", "backup", "--profile", "relay", "--no-input", "--json"],
      { ...runtime, admin: service.admin },
    );
    expect(backup.exitCode).toBe(0);
    const report = JSON.parse(backup.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.recoveryCode).toBeString();
    expect(report.wrapperId).toBeString();
    // The wrapper is published once, and the code is the only credential a
    // headless machine needs.
    expect(service.publishedWrappers()).toHaveLength(1);
    expect(service.wrapperIntents()).toEqual(["rotate"]);
  });

  test("device backup on a locked Device reports that the account is not unlocked", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const backup = await run(
      ["device", "backup", "--profile", "relay", "--no-input", "--json"],
      { ...runtime, admin: service.admin },
    );
    expect(backup.exitCode).toBe(6);
    const diagnostic = JSON.parse(backup.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "authentication",
      code: "account_key_not_unlocked",
      exitCode: 6,
    });
    expect(service.publishedWrappers()).toHaveLength(0);
  });

  test("device recover unlocks a Device with a valid Recovery Code", async () => {
    const amk = generateAccountMasterKey();
    const recoveryCode = generateRecoveryCode();
    const runtime = await setup();
    const fixture = await accountKeyFixture(runtime.bootstrap, {
      accountMasterKey: amk,
      recoveryCode,
    });
    const signingKey = runtime.bootstrap.keyMaterial.signingPublicKey;
    if (!signingKey) throw new Error("Device signing public key is missing");
    const service = accountKeyService(runtime.admin, {
      recoveryWrapper: {
        wrapperId: fixture.recoveryWrapperId as string,
        object: fixture.recoveryWrapperObject as string,
        creatorDeviceId: ids.device,
        creatorPublicKey: bytesToHex(await exportSigningPublicKey(signingKey)),
      },
    });
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--recovery-code-file",
        await writeCodeFile(encodeRecoveryCode(recoveryCode), "valid"),
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).toBe(0);
    const report = JSON.parse(recover.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.via).toBe("recovery-code");
    // The Account Master Key is now stored on the Device, keyed to it.
    const stored = await runtime.deviceStorage.loadAccountKey({
      pin: profile.pin,
      deviceId: uuidToBytes(ids.device),
    });
    expect(stored).toBeDefined();
    expect(new Uint8Array(stored as Uint8Array).length).toBe(32);
  });

  test("device recover --no-input names only the channel that works", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const recover = await run(
      ["device", "recover", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).toBe(2);
    expect(recover.stderr).toContain("leave out --no-input to pipe the code");
  });

  test("device recover rejects a malformed Recovery Code", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--recovery-code-file",
        await writeCodeFile("not-a-valid-code", "malformed"),
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).toBe(2);
    const diagnostic = JSON.parse(recover.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "invocation",
      code: "recovery_code_malformed",
      exitCode: 2,
    });
  });

  test("device recover rejects a Recovery Code that does not match the wrapper", async () => {
    const amk = generateAccountMasterKey();
    const code = generateRecoveryCode();
    const runtime = await setup();
    const fixture = await accountKeyFixture(runtime.bootstrap, {
      accountMasterKey: amk,
      recoveryCode: code,
    });
    const service = accountKeyService(runtime.admin, {
      recoveryWrapper: {
        wrapperId: fixture.recoveryWrapperId as string,
        object: fixture.recoveryWrapperObject as string,
      },
    });
    const wrongCode = generateRecoveryCode();
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--recovery-code-file",
        await writeCodeFile(encodeRecoveryCode(wrongCode), "wrong"),
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).toBe(6);
    const diagnostic = JSON.parse(recover.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "authentication",
      code: "account_key_unlock_failed",
      exitCode: 6,
    });
    expect(String(diagnostic.detail)).toContain(profile.pin.origin);
  });

  test("clean-install recovery maps malformed and wrong codes to stable CLI errors", async () => {
    for (const scenario of ["malformed", "wrong"] as const) {
      const runtime = await setup();
      const fixture = await accountKeyFixture(runtime.bootstrap, {
        recoveryCode: generateRecoveryCode(),
      });
      const service = accountKeyService(runtime.admin, {
        recoveryWrapper: {
          wrapperId: fixture.recoveryWrapperId as string,
          object: fixture.recoveryWrapperObject as string,
          creatorPublicKey: bytesToHex(
            await exportSigningPublicKey(
              runtime.bootstrap.keyMaterial.signingPublicKey as CryptoKey,
            ),
          ),
        },
      });
      const admin: StrictJsonClient = {
        ...service.admin,
        get: async (path, fields) =>
          path === "/api/v1/workspace/boundary"
            ? { ...boundary, device: { active: false } }
            : service.admin.get(path, fields),
      };
      // A refused bootstrap may save the new Device's keys, but not leave them.
      let recoveryWrites = 0;
      const originalSave = runtime.deviceStorage.save;
      const result = await run(
        [
          "device",
          "recover",
          "--profile",
          "relay",
          "--recovery-code-file",
          await writeCodeFile(
            scenario === "malformed"
              ? "bad-code"
              : encodeRecoveryCode(generateRecoveryCode()),
            `clean-${scenario}`,
          ),
          "--no-input",
          "--json",
        ],
        {
          ...runtime,
          admin,
          fetch: async () =>
            Response.json(createProblem("state_conflict"), { status: 409 }),
          deviceStorage: {
            ...runtime.deviceStorage,
            save: async (bundle) => {
              recoveryWrites++;
              await originalSave(bundle);
            },
            remove: async (scope) => {
              recoveryWrites--;
              await runtime.deviceStorage.remove(scope);
            },
          },
        },
      );
      expect(JSON.parse(result.stderr)).toMatchObject({
        ok: false,
        code:
          scenario === "malformed"
            ? "recovery_code_malformed"
            : "account_key_unlock_failed",
        category: scenario === "malformed" ? "invocation" : "authentication",
        exitCode: scenario === "malformed" ? 2 : 6,
      });
      if (scenario !== "malformed")
        expect(String(JSON.parse(result.stderr).detail)).toContain(
          profile.pin.origin,
        );
      expect(recoveryWrites).toBe(0);
    }
  });

  test("device recover reports when the account has no active Recovery Code wrapper", async () => {
    const code = generateRecoveryCode();
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--recovery-code-file",
        await writeCodeFile(encodeRecoveryCode(code), "orphan"),
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).toBe(4);
    const diagnostic = JSON.parse(recover.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "recovery_wrapper_missing",
      exitCode: 4,
    });
  });

  test("device recover unlocks a Device from an Account Key Transfer", async () => {
    const amk = generateAccountMasterKey();
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    // The account roster, signed by the key the transfer carries, lists the
    // sending Device and this one (ADR 0022). Here both are this Device.
    const runtime = await setup({
      bootstrap,
      accountRosters: {
        [ids.user]: await signedRosterB64(amk, ids.user, 1, [
          {
            deviceId: ids.device,
            encryptionPublicKey: bootstrap.x25519PublicKey,
            signingPublicKey: bootstrap.ed25519PublicKey,
            addedAtMs: 0,
          },
        ]),
      },
    });
    const keyMaterial = runtime.bootstrap.keyMaterial;
    const signingPrivateKey = keyMaterial.signingPrivateKey;
    const encryptionPublicKey = keyMaterial.encryptionPublicKey;
    if (!encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const now = Date.now();
    const transfer = await createAccountKeyTransfer({
      serverProfileId: profile.pin.serverProfileId,
      userId: uuidToBytes(ids.user),
      deviceId: uuidToBytes(ids.device),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
      accountMasterKey: amk,
      recipientDeviceId: ids.device,
      recipientEncryptionPublicKey: encryptionPublicKey,
      signingPrivateKey,
    });
    const transferIdHex = bytesToHex(transfer.transferId);
    const objectB64 = Buffer.from(
      encodeProtocolObject(transfer.object),
    ).toString("base64");
    const fingerprint = await accountFingerprint(
      (
        await deriveAccountSigningKey(amk, {
          serverProfileId: profile.pin.serverProfileId,
          userId: ids.user,
        })
      ).identity,
    );
    const recoverWith = async (code: string) => {
      const service = accountKeyService(runtime.admin, {
        transfer: { id: transferIdHex, object: objectB64 },
      });
      const result = await run(
        [
          "device",
          "recover",
          "--profile",
          "relay",
          "--transfer",
          code,
          "--no-input",
          "--json",
        ],
        {
          ...runtime,
          admin: service.admin,
          fetch: async () => Response.json({}),
        },
      );
      return { result, service };
    };
    // A bare transfer id carries no fingerprint, so --no-input refuses it
    // before the transfer is fetched.
    const bare = await recoverWith(transferIdHex);
    expect(bare.result.exitCode).toBe(2);
    expect(JSON.parse(bare.result.stderr)).toMatchObject({
      code: "account_fingerprint_required",
    });
    expect(bare.service.acceptedTransfers()).toHaveLength(0);
    // A code naming another account's fingerprint is refused.
    const wrong = await recoverWith(
      formatAccountKeyTransferCode(transferIdHex, "00".repeat(20)),
    );
    expect(wrong.result.exitCode).toBe(5);
    expect(JSON.parse(wrong.result.stderr)).toMatchObject({
      code: "account_fingerprint_mismatch",
    });
    expect(wrong.service.acknowledgedTransfers()).toHaveLength(0);
    const { result: recover, service } = await recoverWith(
      formatAccountKeyTransferCode(transferIdHex, fingerprint),
    );
    expect(recover.exitCode).toBe(0);
    const report = JSON.parse(recover.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.via).toBe("transfer");
    const stored = await runtime.deviceStorage.loadAccountKey({
      pin: profile.pin,
      deviceId: uuidToBytes(ids.device),
    });
    expect(stored).toBeDefined();
    expect(new Uint8Array(stored as Uint8Array)).toEqual(new Uint8Array(amk));
    expect(service.acknowledgedTransfers()).toEqual([transferIdHex]);
  });

  test("device recover refuses an Account Key the service sealed and signed itself", async () => {
    // C-3: the service builds a transfer carrying a key it chose, sealed to
    // this Device and signed by a key it lists as trusted. Only a Device in
    // the account's own signed roster may hand over the Account Master Key.
    const attacker = await generateSigningKeyPair();
    const attackerKeyHex = bytesToHex(
      await rawSigningPublicKey(attacker.publicKey),
    );
    const runtime = await setup({
      signingTrustKeys: [attackerKeyHex],
      peerDevices: [
        {
          id: ids.approver,
          encryptionPublicKey: "11".repeat(32),
          signingPublicKey: attackerKeyHex,
          hasEpochGrant: true,
        } as never,
      ],
    });
    const encryptionPublicKey =
      runtime.bootstrap.keyMaterial.encryptionPublicKey;
    if (!encryptionPublicKey)
      throw new Error("Device encryption public key is missing");
    const now = Date.now();
    const transfer = await createAccountKeyTransfer({
      serverProfileId: profile.pin.serverProfileId,
      userId: uuidToBytes(ids.user),
      deviceId: uuidToBytes(ids.approver),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
      accountMasterKey: generateAccountMasterKey(),
      recipientDeviceId: ids.device,
      recipientEncryptionPublicKey: encryptionPublicKey,
      signingPrivateKey: attacker.privateKey,
    });
    const transferIdHex = bytesToHex(transfer.transferId);
    const service = accountKeyService(runtime.admin, {
      transfer: {
        id: transferIdHex,
        object: Buffer.from(encodeProtocolObject(transfer.object)).toString(
          "base64",
        ),
      },
    });
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--transfer",
        transferIdHex,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).not.toBe(0);
    expect(service.acknowledgedTransfers()).toHaveLength(0);
    const stored = await runtime.deviceStorage
      .loadAccountKey({
        pin: profile.pin,
        deviceId: uuidToBytes(ids.device),
      })
      .catch(() => null);
    expect(stored).toBeNull();
  });

  test("device recover does not acknowledge a transfer it cannot open", async () => {
    const runtime = await setup();
    const transferId = "ab".repeat(16);
    const service = accountKeyService(runtime.admin, {
      transfer: {
        id: transferId,
        object: Buffer.from("not-a-transfer").toString("base64"),
      },
    });
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--transfer",
        transferId,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).not.toBe(0);
    expect(service.acknowledgedTransfers()).toHaveLength(0);
    const stored = await runtime.deviceStorage
      .loadAccountKey({
        pin: profile.pin,
        deviceId: uuidToBytes(ids.device),
      })
      .catch(() => null);
    expect(stored).toBeNull();
  });

  test("device recover reports when a transfer is no longer pending", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin, {
      transfer: { id: "deadbeefdeadbeefdeadbeefdeadbeef", object: "unused" },
      acceptBehavior: "state-conflict",
    });
    const recover = await run(
      [
        "device",
        "recover",
        "--profile",
        "relay",
        "--transfer",
        formatAccountKeyTransferCode(
          "deadbeefdeadbeefdeadbeefdeadbeef",
          "00".repeat(20),
        ),
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(recover.exitCode).toBe(4);
    const diagnostic = JSON.parse(recover.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "state_conflict",
      exitCode: 4,
    });
  });

  test("device setup establishes the account key and its Recovery Code on a fresh Device", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.deviceId).toBe(ids.device);
    expect(report.recoveryCode).toBeString();
    expect(report.wrapperId).toBeString();
    // The mandatory Recovery Code wrapper is published once and the key is
    // now persisted on the Device, scoped to it.
    expect(service.publishedWrappers()).toHaveLength(1);
    expect(service.wrapperIntents()).toEqual(["establish"]);
    const stored = await runtime.deviceStorage.loadAccountKey({
      pin: profile.pin,
      deviceId: uuidToBytes(ids.device),
    });
    expect(stored).toBeDefined();
    expect(new Uint8Array(stored as Uint8Array).length).toBe(32);
  });

  test("device setup discards its candidate when establishment loses", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin, {
      establishConflict: true,
    });
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "account_key_already_exists",
      exitCode: 4,
    });
    expect(String(diagnostic.detail)).toContain(
      "this device threw away the one it made",
    );
    expect(service.publishedWrappers()).toHaveLength(0);
    const stored = await runtime.deviceStorage
      .loadAccountKey({
        pin: profile.pin,
        deviceId: uuidToBytes(ids.device),
      })
      .catch(() => null);
    expect(stored).toBeNull();
  });

  test("device setup wraps an already saved key that has no recovery code", async () => {
    const amk = generateAccountMasterKey();
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.recoveryCode).toBeString();
    expect(service.publishedWrappers()).toHaveLength(1);
    const stored = await runtime.deviceStorage.loadAccountKey({
      pin: profile.pin,
      deviceId: uuidToBytes(ids.device),
    });
    expect(Buffer.from(stored as Uint8Array)).toEqual(Buffer.from(amk));
  });

  test("device setup is a no-op when this Device already holds a recoverable key", async () => {
    const amk = generateAccountMasterKey();
    const code = generateRecoveryCode();
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const fixture = await accountKeyFixture(runtime.bootstrap, {
      accountMasterKey: amk,
      recoveryCode: code,
    });
    if (!fixture.recoveryWrapperId || !fixture.recoveryWrapperObject)
      throw new Error("fixture wrapper missing");
    const service = accountKeyService(runtime.admin, {
      recoveryWrapper: {
        wrapperId: fixture.recoveryWrapperId,
        object: fixture.recoveryWrapperObject,
      },
    });
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.message).toContain("already holds");
    expect(report.recoveryCode).toBeUndefined();
    expect(service.publishedWrappers()).toHaveLength(0);
  });

  test("device setup retries a lost wrapper publish without minting another key", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    let remainingFailures = 1;
    const admin = {
      ...service.admin,
      post: async (
        path: string,
        body: Record<string, unknown>,
        fields: readonly string[],
        options?: { readonly idempotencyKey?: string },
      ) => {
        if (path === "/api/v1/account-keys/wrappers" && remainingFailures > 0) {
          remainingFailures -= 1;
          throw new Error("lost response");
        }
        return service.admin.post(path, body, fields, options);
      },
    };
    const first = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(first.exitCode).not.toBe(0);
    expect(first.stderr).not.toContain("shown only once");
    expect(first.stdout).toBe("");
    expect(service.publishedWrappers()).toHaveLength(0);
    const second = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(second.exitCode).toBe(0);
    const report = JSON.parse(second.stdout) as Record<string, unknown>;
    const wrapperId = report.wrapperId;
    if (typeof wrapperId !== "string") throw new Error("wrapper id missing");
    expect(service.publishedWrappers()).toEqual([wrapperId]);
    const recoveryCode = report.recoveryCode;
    if (typeof recoveryCode !== "string") throw new Error("code missing");
    const clearDisplayed = consumeDisplayedRecoveryCode();
    if (!clearDisplayed) throw new Error("pending code missing");
    // The pending code is kept in the encrypted credential store, never as
    // a plaintext file in the state directory.
    const { readdir } = await import("node:fs/promises");
    expect(
      (await readdir(runtime.stateDirectory)).filter((name) =>
        name.includes("recovery-code"),
      ),
    ).toEqual([]);
    const deviceId = String(report.deviceId ?? "");
    const stored = await runtime.credentials.get(
      PENDING_RECOVERY_CODE_SERVICE,
      deviceId,
    );
    if (!stored) throw new Error("pending code not stored");
    const pending = JSON.parse(new TextDecoder().decode(stored)) as {
      recoveryCode?: string;
    };
    expect(pending.recoveryCode).toBe(recoveryCode);
    await clearDisplayed();
    expect(
      await runtime.credentials.get(PENDING_RECOVERY_CODE_SERVICE, deviceId),
    ).toBeNull();
  });

  // A server that keeps rotations like the real one: a new code retires the
  // old, and repeating an operation answers with its first result.
  const rotatingService = (runtime: Awaited<ReturnType<typeof setup>>) => {
    let active = "old";
    let reachable = true;
    let loseReply = false;
    let dropAfterReply = false;
    let commitLate = false;
    let rotateDuringPost = false;
    const seen = new Set<string>();
    const admin: StrictJsonClient = {
      get: async (path, fields) => {
        if (path !== "/api/v1/account-keys/wrappers")
          return runtime.admin.get(path, fields);
        if (!reachable) throw new Error("offline");
        return {
          wrappers: [
            { wrapperId: active, type: "recovery-code", object: "AA" },
          ],
        };
      },
      post: async (path, body, fields, options) => {
        if (path !== "/api/v1/account-keys/wrappers")
          return runtime.admin.post(path, body, fields, options);
        if (commitLate) throw new Error("connection lost");
        const idempotent = seen.has(String(body.operationId));
        seen.add(String(body.operationId));
        if (!idempotent) active = String(body.wrapperId);
        if (rotateDuringPost) {
          rotateDuringPost = false;
          active = "rotated-elsewhere";
          return { wrapperId: body.wrapperId, idempotent: true };
        }
        if (loseReply) {
          loseReply = false;
          if (dropAfterReply) reachable = false;
          throw new Error("lost response");
        }
        return { wrapperId: body.wrapperId, idempotent };
      },
    };
    return {
      backup: async () => {
        const result = await run(
          ["device", "backup", "--profile", "relay", "--no-input", "--json"],
          { ...runtime, admin, fetch: async () => Response.json({}) },
        );
        return {
          ...result,
          report: JSON.parse(result.stdout || result.stderr) as Record<
            string,
            unknown
          >,
        };
      },
      active: () => active,
      loseReply: () => {
        loseReply = true;
      },
      // The server handles the next post, then nothing gets through.
      dropConnection: () => {
        loseReply = true;
        dropAfterReply = true;
      },
      // The connection drops while the server is still working on the post.
      commitLate: () => {
        commitLate = true;
      },
      reconnect: () => {
        reachable = true;
        dropAfterReply = false;
      },
      rotateElsewhere: () => {
        active = "rotated-elsewhere";
      },
      // The next post reaches the server twice, and another device makes a
      // newer code before the repeat is answered.
      rotateDuringPost: () => {
        rotateDuringPost = true;
      },
    };
  };

  test("device backup shows the new code when only the reply was lost", async () => {
    const runtime = await setup({
      accountMasterKey: generateAccountMasterKey(),
    });
    const service = rotatingService(runtime);
    service.loseReply();
    const { exitCode, report } = await service.backup();
    expect(exitCode).toBe(0);
    expect(report.recoveryCode).toBeString();
    expect(report.wrapperId).toBe(service.active());
  });

  test("device backup doesn't vouch for the old code when it can't check", async () => {
    const runtime = await setup({
      accountMasterKey: generateAccountMasterKey(),
    });
    const service = rotatingService(runtime);
    service.dropConnection();
    const { exitCode, report } = await service.backup();
    expect(exitCode).not.toBe(0);
    expect(service.active()).not.toBe("old");
    expect(String(report.detail)).not.toContain("still works");
    expect(String(report.detail)).toContain("dotrelay device backup");
  });

  test("device backup doesn't vouch for the old code while the server may still switch", async () => {
    const runtime = await setup({
      accountMasterKey: generateAccountMasterKey(),
    });
    const service = rotatingService(runtime);
    service.commitLate();
    const { exitCode, report } = await service.backup();
    expect(exitCode).not.toBe(0);
    expect(service.active()).toBe("old");
    expect(String(report.detail)).not.toContain("still works");
    expect(String(report.detail)).toContain("dotrelay device backup");
  });

  test("device backup never shows a code another device replaced", async () => {
    const runtime = await setup({
      accountMasterKey: generateAccountMasterKey(),
    });
    const service = rotatingService(runtime);
    service.dropConnection();
    await service.backup();
    service.reconnect();
    service.rotateElsewhere();
    const { exitCode, report } = await service.backup();
    expect(exitCode).toBe(0);
    expect(report.wrapperId).toBe(service.active());
  });

  test("device backup stops when another device replaces the code as it is saved", async () => {
    const runtime = await setup({
      accountMasterKey: generateAccountMasterKey(),
    });
    const service = rotatingService(runtime);
    service.rotateDuringPost();
    const { exitCode, report } = await service.backup();
    expect(exitCode).toBe(4);
    expect(report.recoveryCode).toBeUndefined();
    expect(report.code).toBe("recovery_code_replaced");
    const again = await service.backup();
    expect(again.exitCode).toBe(0);
    expect(again.report.wrapperId).toBe(service.active());
  });

  test("device setup never shows a code another device replaced as it was saved", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: {
          ...service.admin,
          post: async (path, body, fields, options) => {
            const answer = await service.admin.post(
              path,
              body,
              fields,
              options,
            );
            return path === "/api/v1/account-keys/wrappers"
              ? { ...answer, idempotent: true }
              : answer;
          },
        },
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.recoveryCode).toBeUndefined();
    expect(String(report.message)).toContain("newer recovery code");
  });

  test("device setup does not publish when the local key cannot be saved", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const deviceStorage = {
      ...runtime.deviceStorage,
      saveAccountKey: async () => {
        throw new Error("disk full");
      },
    };
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        deviceStorage,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(service.publishedWrappers()).toHaveLength(0);
    const stored = await runtime.deviceStorage.loadAccountKey({
      pin: profile.pin,
      deviceId: uuidToBytes(ids.device),
    });
    expect(stored).toBeNull();
  });

  test("device setup refuses to mint a second key when the account already has one", async () => {
    const amk = generateAccountMasterKey();
    const code = generateRecoveryCode();
    const runtime = await setup();
    const fixture = await accountKeyFixture(runtime.bootstrap, {
      accountMasterKey: amk,
      recoveryCode: code,
    });
    const service = accountKeyService(runtime.admin, {
      recoveryWrapper: {
        wrapperId: fixture.recoveryWrapperId as string,
        object: fixture.recoveryWrapperObject as string,
      },
    });
    const result = await run(
      ["device", "setup", "--profile", "relay", "--no-input", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "account_key_already_exists",
      exitCode: 4,
    });
    expect(service.publishedWrappers()).toHaveLength(0);
  });

  test("device transfer seals the account key to the receiving Device and it opens back to the same key", async () => {
    const amk = generateAccountMasterKey();
    const peer = await peerX25519();
    // The receiving Device is in this account's signed roster, so the key
    // is sealed to its rostered key without a prompt.
    const peerSigning = await generateSigningKeyPair();
    const runtime = await setup({
      accountMasterKey: amk,
      peerDevices: [
        {
          id: peer.id,
          encryptionPublicKey: peer.encryptionPublicKey,
          signingPublicKey: bytesToHex(
            await rawSigningPublicKey(peerSigning.publicKey),
          ),
          hasEpochGrant: false,
        } as never,
      ],
    });
    const service = accountKeyService(runtime.admin);
    const result = await run(
      [
        "device",
        "transfer",
        "--profile",
        "relay",
        "--to",
        peer.id,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.deviceId).toBe(ids.device);
    expect(report.transferId).toBeString();
    expect(report.recipientDeviceId).toBe(peer.id);
    expect(report.expiresAt).toBeString();
    // The code the person carries ends with this account's fingerprint.
    const fingerprint = await accountFingerprint(
      (
        await deriveAccountSigningKey(amk, {
          serverProfileId: profile.pin.serverProfileId,
          userId: ids.user,
        })
      ).identity,
    );
    expect(report.accountFingerprint).toBe(fingerprint);
    expect(report.transferCode).toBe(
      formatAccountKeyTransferCode(String(report.transferId), fingerprint),
    );
    const posted = service.postedTransfers();
    expect(posted).toHaveLength(1);
    const transferBody = posted[0];
    expect(transferBody).toBeDefined();
    if (!transferBody) throw new Error("no transfer was posted");
    expect(transferBody.recipientDeviceId).toBe(peer.id);
    // The published object, opened with the receiver's X25519 key, yields the
    // very Account Master Key the sender sealed — proving the handoff is intact.
    const parsed = parseAccountKeyTransfer(
      new Uint8Array(Buffer.from(String(transferBody.object), "base64")),
    );
    expect(bytesToHex(parsed.recipientDeviceId)).toBe(
      peer.id.replaceAll("-", ""),
    );
    // The receiving Device opens the transfer as itself: the sender's (creator's)
    // Ed25519 key is the only trusted signer, and the ownDeviceId/nowMs bindings
    // assert the transfer is addressed to the receiver and still valid.
    const senderSigningKey = runtime.bootstrap.keyMaterial.signingPublicKey;
    if (!senderSigningKey)
      throw new Error("Device signing public key is missing");
    const senderSigningPublicKey =
      await exportSigningPublicKey(senderSigningKey);
    const opened = await openAccountKeyTransfer(
      parsed,
      peer.encryptionPrivateKey,
      {
        trustedKeys: { keys: [senderSigningPublicKey] },
        context: {
          ownDeviceId: uuidToBytes(peer.id),
          nowMs: Date.now(),
        },
      },
    );
    expect(new Uint8Array(opened)).toEqual(new Uint8Array(amk));
  });

  test("device transfer lets you choose the receiving Device", async () => {
    const amk = generateAccountMasterKey();
    const first = await peerX25519();
    const second = await peerX25519();
    const firstSigning = await generateSigningKeyPair();
    const secondSigning = await generateSigningKeyPair();
    const secondSigningHex = bytesToHex(
      await rawSigningPublicKey(secondSigning.publicKey),
    );
    const runtime = await setup({
      accountMasterKey: amk,
      peerDevices: [
        {
          id: first.id,
          encryptionPublicKey: first.encryptionPublicKey,
          signingPublicKey: bytesToHex(
            await rawSigningPublicKey(firstSigning.publicKey),
          ),
          hasEpochGrant: true,
          name: "CatchOS",
          clientKind: "cli",
          osName: "Linux",
          clientSummary: "dotrelay-cli",
        } as never,
      ],
    });
    // The second Device is active but not in the signed roster yet: the
    // service reports it, and the person compares its fingerprint.
    const reportsSecond: StrictJsonClient = {
      ...runtime.admin,
      get: async (path, fields) => {
        const body = await runtime.admin.get(path, fields);
        if (path !== "/api/v1/workspace/boundary") return body;
        return {
          ...body,
          peerDevices: [
            ...((body.peerDevices as unknown[]) ?? []),
            {
              // Unlabeled: the picker falls back to the Device id.
              id: second.id,
              encryptionPublicKey: second.encryptionPublicKey,
              signingPublicKey: secondSigningHex,
              hasEpochGrant: false,
            },
          ],
        };
      },
    };
    const postedRosters: string[] = [];
    const service = accountKeyService({
      ...reportsSecond,
      post: async (path, body, fields, options) => {
        if (path === "/api/v1/account-keys/rosters") {
          postedRosters.push(String(body.object));
          return { objectId: body.objectId, idempotent: false };
        }
        return reportsSecond.post(path, body, fields, options);
      },
    });
    const questions: string[] = [];
    const terminalInput = new PassThrough();
    terminalInput.end();
    const terminalOutput = new PassThrough();
    const rendered: string[] = [];
    terminalOutput.on("data", (chunk) => rendered.push(chunk.toString("utf8")));
    const result = await run(
      ["device", "transfer", "--profile", "relay", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
        terminal: { input: terminalInput, output: terminalOutput },
        prompt: async (question) => {
          if (question === "Device to receive the key") return "2";
          if (question.startsWith(`Device ${second.id} isn't in your signed`)) {
            questions.push(question);
            return "y";
          }
          throw new Error(`unexpected prompt: ${question}`);
        },
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.recipientDeviceId).toBe(second.id);
    const shown = rendered.join("");
    expect(shown).toContain("Device to receive the key");
    // A labeled peer is offered by its name, not by bare Device id...
    expect(shown).toContain("CatchOS");
    expect(shown).not.toContain(first.id);
    // ...and an unlabeled one falls back to its Device id.
    expect(shown).toContain(second.id);
    expect(shown).toContain("holds the project key");
    expect(shown).toContain("not in your signed device roster yet");
    // The person confirmed the reported key fingerprint, and the Device was
    // added to the signed roster before the key was sealed to it.
    expect(questions[0]).toContain(
      await deviceKeyFingerprint({
        encryptionPublicKey: hexKey(second.encryptionPublicKey),
        signingPublicKey: hexKey(secondSigningHex),
      }),
    );
    expect(postedRosters).toHaveLength(1);
    const { identity } = await deriveAccountSigningKey(amk, {
      serverProfileId: profile.pin.serverProfileId,
      userId: ids.user,
    });
    const extended = await verifyAccountDeviceRoster(
      Buffer.from(postedRosters[0] ?? "", "base64"),
      {
        serverProfileId: profile.pin.serverProfileId,
        userId: ids.user,
        identity,
      },
    );
    expect(extended.devices.map((device) => device.deviceId)).toContain(
      second.id,
    );
    expect(service.postedTransfers()[0]?.recipientDeviceId).toBe(second.id);
  });

  test("device transfer under --no-input refuses a Device the signed roster does not list", async () => {
    const amk = generateAccountMasterKey();
    const peer = await peerX25519();
    const runtime = await setup({ accountMasterKey: amk });
    const unlisted: StrictJsonClient = {
      ...runtime.admin,
      get: async (path, fields) => {
        const body = await runtime.admin.get(path, fields);
        if (path !== "/api/v1/workspace/boundary") return body;
        return {
          ...body,
          peerDevices: [
            {
              id: peer.id,
              encryptionPublicKey: peer.encryptionPublicKey,
              signingPublicKey: "33".repeat(32),
              hasEpochGrant: false,
            },
          ],
        };
      },
    };
    const service = accountKeyService(unlisted);
    const result = await run(
      [
        "device",
        "transfer",
        "--profile",
        "relay",
        "--to",
        peer.id,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "transfer_recipient_unverified",
    });
    expect(service.postedTransfers()).toHaveLength(0);
  });

  test("device transfer refuses a recipient that is not an active Device", async () => {
    const amk = generateAccountMasterKey();
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const result = await run(
      [
        "device",
        "transfer",
        "--profile",
        "relay",
        "--to",
        "88888888-8888-4888-8888-888888888888",
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "transfer_recipient_unknown",
      exitCode: 4,
    });
    expect(service.postedTransfers()).toHaveLength(0);
  });

  test("device transfer reports when this Device is not unlocked", async () => {
    const runtime = await setup();
    const service = accountKeyService(runtime.admin);
    const result = await run(
      [
        "device",
        "transfer",
        "--profile",
        "relay",
        "--to",
        "88888888-8888-4888-8888-888888888888",
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(6);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "authentication",
      code: "account_key_not_unlocked",
      exitCode: 6,
    });
    expect(service.postedTransfers()).toHaveLength(0);
  });

  test("device revoke-wrapper retires the named account-key wrapper", async () => {
    const amk = generateAccountMasterKey();
    const wrapperId = bytesToHex(new Uint8Array(16));
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const result = await run(
      [
        "device",
        "revoke-wrapper",
        "--profile",
        "relay",
        "--wrapper-id",
        wrapperId,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.wrapperId).toBe(wrapperId);
    expect(report.revoked).toBe(true);
    expect(report.idempotent).toBe(false);
    expect(service.revokedWrappers()).toEqual([wrapperId]);
  });

  test("device revoke-wrapper lets you choose the wrapper", async () => {
    const amk = generateAccountMasterKey();
    const firstCode = bytesToHex(new Uint8Array(16).fill(1));
    const secondCode = bytesToHex(new Uint8Array(16).fill(2));
    const passwordId = bytesToHex(new Uint8Array(16).fill(3));
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin, {
      wrappers: [
        { wrapperId: firstCode, type: "recovery-code", object: "obj-1" },
        { wrapperId: secondCode, type: "recovery-code", object: "obj-2" },
        { wrapperId: passwordId, type: "password", object: "obj-3" },
      ],
    });
    const terminalInput = new PassThrough();
    terminalInput.end();
    const terminalOutput = new PassThrough();
    const rendered: string[] = [];
    terminalOutput.on("data", (chunk) => rendered.push(chunk.toString("utf8")));
    const result = await run(
      ["device", "revoke-wrapper", "--profile", "relay", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
        terminal: { input: terminalInput, output: terminalOutput },
        prompt: async (question) => {
          if (question === "Wrapper to revoke") return "3";
          throw new Error(`unexpected prompt: ${question}`);
        },
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.wrapperId).toBe(passwordId);
    const shown = rendered.join("");
    expect(shown).toContain("Wrapper to revoke");
    expect(shown).toContain(firstCode);
    expect(shown).toContain(secondCode);
    expect(shown).toContain(passwordId);
    expect(shown).toContain("Recovery code wrapper");
    expect(shown).toContain("Encryption password wrapper");
    expect(service.revokedWrappers()).toEqual([passwordId]);
  });

  test("device revoke-wrapper never offers the last Recovery Code wrapper", async () => {
    const amk = generateAccountMasterKey();
    const codeId = bytesToHex(new Uint8Array(16).fill(4));
    const passwordId = bytesToHex(new Uint8Array(16).fill(5));
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin, {
      wrappers: [
        { wrapperId: codeId, type: "recovery-code", object: "obj-1" },
        { wrapperId: passwordId, type: "password", object: "obj-2" },
      ],
    });
    // Only the password wrapper is revocable, so the single remaining
    // choice is taken without a prompt and the Recovery Code wrapper is
    // never offered.
    const result = await run(
      ["device", "revoke-wrapper", "--profile", "relay", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.wrapperId).toBe(passwordId);
    expect(service.revokedWrappers()).toEqual([passwordId]);
  });

  test("device revoke-wrapper with --no-input requires --wrapper-id", async () => {
    const amk = generateAccountMasterKey();
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const result = await run(
      [
        "device",
        "revoke-wrapper",
        "--profile",
        "relay",
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(2);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "invocation",
      exitCode: 2,
    });
    expect(service.revokedWrappers()).toHaveLength(0);
  });

  test("device revoke-wrapper refuses when nothing can be revoked", async () => {
    const amk = generateAccountMasterKey();
    const codeId = bytesToHex(new Uint8Array(16).fill(6));
    const runtime = await setup();
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin, {
      wrappers: [{ wrapperId: codeId, type: "recovery-code", object: "obj-1" }],
    });
    const result = await run(
      ["device", "revoke-wrapper", "--profile", "relay", "--json"],
      {
        ...runtime,
        admin: service.admin,
        fetch: async () => Response.json({}),
      },
    );
    expect(result.exitCode).toBe(4);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "conflict",
      code: "state_conflict",
      exitCode: 4,
    });
    expect(String(diagnostic.detail)).toContain(
      "at least one recovery code wrapper",
    );
    expect(service.revokedWrappers()).toHaveLength(0);
  });

  test("an unlocked Device opens the Project epoch key from its Account Key Envelope", async () => {
    const amk = generateAccountMasterKey();
    const epochKey = crypto.getRandomValues(new Uint8Array(32));
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const fixture = await accountKeyFixture(bootstrap, {
      accountMasterKey: amk,
      projectEpochKey: epochKey,
    });
    const runtime = await setup({
      bootstrap,
      grantsReady: true,
      accountKeyEnvelope: fixture.envelopeObject as string,
    });
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...runtime, admin: service.admin },
    );
    expect(history.exitCode).toBe(0);
    // The Device opened the existing envelope instead of establishing a new
    // epoch key, so it published no envelope of its own.
    expect(
      service.publishedEnvelopes().filter((id) => id.startsWith("project:")),
    ).toHaveLength(0);
  });

  test("an unlocked Device without an envelope establishes the epoch key as an Account Key Envelope", async () => {
    const amk = generateAccountMasterKey();
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const runtime = await setup({ bootstrap, grantsReady: false });
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...runtime, admin: service.admin },
    );
    expect(history.exitCode).toBe(0);
    // No Device holds this epoch's key, so this unlocked Device mints a fresh
    // Project Epoch Key and wraps it by the Account Master Key.
    expect(
      service.publishedEnvelopes().filter((id) => id.startsWith("project:")),
    ).toHaveLength(1);
  });

  // Another Device of this account, such as an open dashboard, saves its key
  // between this session's boundary read and its own publish: the first
  // boundary carries no envelope, and the publish conflicts.
  const runAgainstSavedKey = async (
    savedKey: Uint8Array,
    grantKey?: Uint8Array,
  ) => {
    const amk = generateAccountMasterKey();
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const other = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.approver,
    });
    const fixture = await accountKeyFixture(other, {
      accountMasterKey: amk,
      projectEpochKey: savedKey,
    });
    const publicKey = bootstrap.keyMaterial.encryptionPublicKey;
    if (!publicKey) throw new Error("Device public key missing");
    const grant = grantKey
      ? await createProjectEpochGrantBootstrap({
          serverProfileId: profile.pin.serverProfileId,
          teamId: ids.team,
          projectId: ids.project,
          projectEpoch: 1,
          senderDeviceId: ids.device,
          recipientDeviceId: ids.device,
          recipientX25519PublicKey: bootstrap.x25519PublicKey,
          recipientEncryptionPublicKey: publicKey,
          signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
          plaintextKey: grantKey,
        })
      : undefined;
    const runtime = await setup({
      bootstrap,
      accountMasterKey: amk,
      grantsReady: grant !== undefined,
      ...(grant
        ? { epochGrant: Buffer.from(grant.canonicalBytes).toString("base64") }
        : {}),
      peerDevices: [
        {
          id: other.deviceId,
          encryptionPublicKey: bytesToHex(other.x25519PublicKey),
          signingPublicKey: bytesToHex(other.ed25519PublicKey),
          hasEpochGrant: false,
        } as never,
      ],
    });
    const service = accountKeyService(runtime.admin);
    let conflicts = 0;
    const requests: string[] = [];
    const admin: StrictJsonClient = {
      get: async (path, fields) => {
        const body = await service.admin.get(path, fields);
        return conflicts > 0 && path.startsWith("/api/v1/workspace/boundary")
          ? { ...body, accountKeyEnvelope: fixture.envelopeObject }
          : body;
      },
      post: async (path, body, fields, options) => {
        if (path === "/api/v1/account-keys/envelopes" && body.projectId) {
          conflicts += 1;
          throw new CliError("conflict", "conflict", {}, "state_conflict");
        }
        return service.admin.post(path, body, fields, options);
      },
    };
    const result = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        admin,
        fetch: async (input, init) => {
          requests.push(
            new URL(new Request(input as never, init).url).pathname,
          );
          return runtime.fetch(input, init);
        },
      },
    );
    expect(conflicts).toBe(1);
    const pins = await loadAccountTrustPins({
      profile,
      stateDirectory: runtime.stateDirectory,
    } as Parameters<typeof loadAccountTrustPins>[0]);
    return {
      result,
      requests,
      pinned: pins.projects?.[ids.project]?.keys["1"],
      commitment: await projectEpochKeyCommitment({
        serverProfileId: profile.pin.serverProfileId,
        projectId: ids.project,
        epoch: 1,
        key: savedKey,
      }),
    };
  };

  test("a Device minting an epoch key adopts the one another Device saved first", async () => {
    const { result, pinned, commitment } = await runAgainstSavedKey(
      crypto.getRandomValues(new Uint8Array(32)),
    );
    expect(result.exitCode).toBe(0);
    expect(pinned).toBe(commitment);
  });

  test("a Device holding the epoch key continues when another Device saved the same one", async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const { result, pinned, commitment } = await runAgainstSavedKey(key, key);
    expect(result.exitCode).toBe(0);
    expect(pinned).toBe(commitment);
  });

  test("a Device holding the epoch key never swaps it for a different saved one", async () => {
    const { result, pinned, requests } = await runAgainstSavedKey(
      crypto.getRandomValues(new Uint8Array(32)),
      crypto.getRandomValues(new Uint8Array(32)),
    );
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "account_key_envelope_conflict",
      detail: expect.stringContaining("different key"),
    });
    expect(pinned).toBeUndefined();
    // It stops before sharing either key with the peer Device.
    expect(requests).toEqual([]);
  });

  test("an unlocked Device with an older grant publishes its existing key for recovery", async () => {
    const amk = generateAccountMasterKey();
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const publicKey = bootstrap.keyMaterial.encryptionPublicKey;
    if (!publicKey) throw new Error("Device public key missing");
    const grant = await createProjectEpochGrantBootstrap({
      serverProfileId: profile.pin.serverProfileId,
      teamId: ids.team,
      projectId: ids.project,
      projectEpoch: 1,
      senderDeviceId: ids.device,
      recipientDeviceId: ids.device,
      recipientX25519PublicKey: bootstrap.x25519PublicKey,
      recipientEncryptionPublicKey: publicKey,
      signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
    });
    const runtime = await setup({
      bootstrap,
      grantsReady: true,
      epochGrant: Buffer.from(grant.canonicalBytes).toString("base64"),
    });
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      amk,
    );
    const service = accountKeyService(runtime.admin);
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...runtime, admin: service.admin },
    );
    expect(history.exitCode).toBe(0);
    expect(
      service.publishedEnvelopes().filter((id) => id.startsWith("project:")),
    ).toHaveLength(1);
  });
});

describe("peer grant provisioning during ordinary reads", () => {
  const peerDeviceId = "88888888-8888-4888-8888-888888888888";

  type TestPeer = Readonly<{
    readonly id: string;
    readonly encryptionPublicKey: string;
    readonly signingPublicKey: string;
    readonly hasEpochGrant: boolean;
  }>;

  // Keys go only to another Device of this account that its signed roster
  // lists (ADR 0015, ADR 0022), so this Device holds the account key and the
  // honest roster lists the peer.
  const setupWithAccount = (options: Parameters<typeof setup>[0] = {}) =>
    setup({ accountMasterKey: generateAccountMasterKey(), ...options });

  // Seals a known Project epoch key into the grant the service returns for
  // the presented Device, so the CLI exercises the reuse-and-wrap path.
  const sealEpochGrant = async (
    bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>,
    plaintextKey: Uint8Array,
  ): Promise<string> => {
    const publicKey = bootstrap.keyMaterial.encryptionPublicKey;
    if (!publicKey) throw new Error("Device encryption public key is missing");
    const grant = await createProjectEpochGrantBootstrap({
      serverProfileId: profile.pin.serverProfileId,
      teamId: ids.team,
      projectId: ids.project,
      projectEpoch: 1,
      senderDeviceId: ids.device,
      recipientDeviceId: ids.device,
      recipientX25519PublicKey: new Uint8Array(
        await crypto.subtle.exportKey("raw", publicKey),
      ),
      recipientEncryptionPublicKey: publicKey,
      signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
      plaintextKey,
    });
    return Buffer.from(grant.canonicalBytes).toString("base64");
  };

  const makePeer = async (hasEpochGrant: boolean): Promise<TestPeer> => {
    const peer = await generateEncryptionKeyPair();
    const signing = await generateSigningKeyPair();
    return {
      id: peerDeviceId,
      encryptionPublicKey: bytesToHex(
        new Uint8Array(await crypto.subtle.exportKey("raw", peer.publicKey)),
      ),
      signingPublicKey: bytesToHex(
        await rawSigningPublicKey(signing.publicKey),
      ),
      hasEpochGrant,
    };
  };

  // Records and scripts the Project grant bootstrap endpoint the CLI posts
  // to while provisioning peer Devices.
  const scriptGrantBootstrap = (
    runtime: Awaited<ReturnType<typeof setup>>,
    respond: () => Response,
  ) => {
    const calls: unknown[] = [];
    const fetcher: FetchFunction = async (input, init) => {
      const request = new Request(input as never, init);
      if (new URL(request.url).pathname.endsWith("/grants/bootstrap")) {
        calls.push(
          await request
            .clone()
            .json()
            .catch(() => null),
        );
        return respond();
      }
      return runtime.fetch(input, init);
    };
    return { fetch: fetcher, calls };
  };

  test("repeated reads never re-provision a peer that holds the epoch grant", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await makePeer(true);
    const runtime = await setupWithAccount({
      bootstrap,
      epochGrant: await sealEpochGrant(
        bootstrap,
        crypto.getRandomValues(new Uint8Array(32)),
      ),
      peerDevices: [peer],
    });
    const scripted = scriptGrantBootstrap(runtime, () => Response.json({}));
    for (let read = 0; read < 2; read += 1) {
      const history = await run(
        [
          "history",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--no-input",
          "--json",
        ],
        { ...runtime, fetch: scripted.fetch },
      );
      expect(history.exitCode).toBe(0);
      const body = JSON.parse(history.stdout) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.revisions).toEqual([]);
      expect(body).not.toHaveProperty("pendingActions");
    }
    const pull = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--stdout",
        "--no-input",
      ],
      { ...runtime, fetch: scripted.fetch },
    );
    expect(pull.exitCode).toBe(0);
    expect(pull.stdout).toBe("\n");
    // Three verified reads, zero grant writes: the confirmed peer grant is
    // reused instead of being re-published on every invocation.
    expect(scripted.calls).toHaveLength(0);
  });

  test("a pull shares more Variables than one Revision holds with your other Devices", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    // Without a Project key, every Value is sealed to this Device alone.
    const alone = await setup({ bootstrap });
    const input = `${alone.stateDirectory}/large.env`;
    const names = Array.from({ length: 130 }, (_, index) => `VAR_${index}`);
    await Bun.write(input, names.map((name) => `${name}=1\n`).join(""));
    const target = [
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--no-input",
    ];
    const pushed = await run(
      [
        "push",
        ...target,
        "--from",
        input,
        "--json",
        ...names.flatMap((name) => ["--classify", `${name}=shared`]),
      ],
      { ...alone, gitTrackingProbe: gitOutside },
    );
    expect(pushed.stderr).toBe("");
    const revisions: SyncPageWire["revisions"][number][] = [];
    let cursor: string | null = null;
    do {
      const response = await alone.fetch(
        `${profile.pin.origin}/api/v1/environments/${ids.environment}/sync`,
        {
          method: "POST",
          body: JSON.stringify({ pagination: cursor ? { cursor } : {} }),
        },
      );
      const page = decodeSyncPage(new Uint8Array(await response.arrayBuffer()));
      revisions.push(...page.revisions);
      cursor = page.nextCursor;
    } while (cursor);

    const runtime = await setupWithAccount({
      bootstrap,
      epochGrant: await sealEpochGrant(
        bootstrap,
        crypto.getRandomValues(new Uint8Array(32)),
      ),
      peerDevices: [await makePeer(true)],
      revisions,
    });
    let finalized = 0;
    const pull = () =>
      run(["pull", ...target, "--stdout"], {
        ...runtime,
        fetch: async (url, init) => {
          const request = new Request(url as never, init);
          if (new URL(request.url).pathname.endsWith("/finalize"))
            finalized += 1;
          return runtime.fetch(request);
        },
      });
    const shared = await pull();
    expect(shared.stderr).toBe("");
    expect(shared.stdout.trim().split("\n")).toHaveLength(130);
    expect(finalized).toBe(3);
    // Everything is readable with the Project key now, so nothing is resent.
    const again = await pull();
    expect(again.stderr).toBe("");
    expect(finalized).toBe(3);
  }, 60_000);

  test("a rejected peer provisioning leaves the verified read intact", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await makePeer(false);
    const runtime = await setupWithAccount({
      bootstrap,
      epochGrant: await sealEpochGrant(
        bootstrap,
        crypto.getRandomValues(new Uint8Array(32)),
      ),
      peerDevices: [peer],
    });
    // The service enforces the project-administration authority, so an
    // ordinary Member's repair attempt is rejected; on a live deployment the
    // read must still complete.
    const respond = () =>
      Response.json(createProblem("forbidden"), { status: 403 });
    const scripted = scriptGrantBootstrap(runtime, respond);
    const terminalInput = new PassThrough();
    terminalInput.end();
    const terminalOutput = new PassThrough();
    const rendered: string[] = [];
    terminalOutput.on("data", (chunk) => rendered.push(chunk.toString("utf8")));
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
      ],
      {
        ...runtime,
        fetch: scripted.fetch,
        terminal: { input: terminalInput, output: terminalOutput },
      },
    );
    expect(history.exitCode).toBe(0);
    // The original read result stands: the human history still renders the
    // (empty) verified Revisions, and the pending action is surfaced
    // truthfully on the terminal instead of aborting or hiding it.
    expect(history.stdout).toContain("Environment development");
    expect(history.stdout).toContain(
      "Nothing has been published to this environment yet",
    );
    // Notes wrap onto the rail; the words stay in order.
    expect(rendered.join("").replace(/\n│ +/g, " ")).toContain(
      `Your device ${peerDeviceId} doesn't have the project key yet`,
    );
    const scriptedJson = scriptGrantBootstrap(runtime, respond);
    const jsonHistory = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...runtime, fetch: scriptedJson.fetch },
    );
    expect(jsonHistory.exitCode).toBe(0);
    const body = JSON.parse(jsonHistory.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.revisions).toEqual([]);
    expect(body.pendingActions).toEqual([
      `Your device ${peerDeviceId} doesn't have the project key yet, and this device couldn't share it. On that device, run dotrelay device recover if it's locked, then dotrelay pull. If it still can't read the project, a team owner or admin can share the project keys with you from the Members view in the DotRelay web app ("Share project keys").`,
    ]);
    expect(scripted.calls).toHaveLength(1);
    expect(scriptedJson.calls).toHaveLength(1);
  });

  test("an authorized actor provisions a missing peer grant", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await makePeer(false);
    const runtime = await setupWithAccount({
      bootstrap,
      epochGrant: await sealEpochGrant(
        bootstrap,
        crypto.getRandomValues(new Uint8Array(32)),
      ),
      peerDevices: [peer],
    });
    const scripted = scriptGrantBootstrap(runtime, () =>
      Response.json(
        {
          grantObjectId: "99999999-9999-4999-8999-999999999999",
          idempotent: false,
        },
        { status: 201 },
      ),
    );
    const history = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...runtime, fetch: scripted.fetch },
    );
    expect(history.exitCode).toBe(0);
    const body = JSON.parse(history.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("pendingActions");
    expect(scripted.calls).toHaveLength(1);
    const call = scripted.calls[0] as Record<string, unknown>;
    expect(call.teamId).toBe(ids.team);
    expect(call.projectId).toBe(ids.project);
  });

  test("repeated reads after the peer is provisioned perform no grant writes", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await makePeer(false);
    const epochKey = crypto.getRandomValues(new Uint8Array(32));
    const first = await setupWithAccount({
      bootstrap,
      epochGrant: await sealEpochGrant(bootstrap, epochKey),
      peerDevices: [{ ...peer, hasEpochGrant: false }],
    });
    const firstScripted = scriptGrantBootstrap(first, () =>
      Response.json(
        {
          grantObjectId: "99999999-9999-4999-8999-999999999999",
          idempotent: false,
        },
        { status: 201 },
      ),
    );
    const initial = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...first, fetch: firstScripted.fetch },
    );
    expect(initial.exitCode).toBe(0);
    expect(firstScripted.calls).toHaveLength(1);
    // The service now reports the peer as holding the epoch grant; the next
    // read must reuse it and write nothing.
    const second = await setupWithAccount({
      bootstrap,
      epochGrant: await sealEpochGrant(bootstrap, epochKey),
      peerDevices: [{ ...peer, hasEpochGrant: true }],
    });
    const secondScripted = scriptGrantBootstrap(second, () =>
      Response.json({}),
    );
    const repeat = await run(
      [
        "history",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      { ...second, fetch: secondScripted.fetch },
    );
    expect(repeat.exitCode).toBe(0);
    const body = JSON.parse(repeat.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("pendingActions");
    expect(secondScripted.calls).toHaveLength(0);
  });
  test("pull does not mint a spurious key when a peer holds the epoch key", async () => {
    // The Device is enrolled but holds no Project epoch grant, while another
    // Device (or a CLI run) already holds the current key. Minting a fresh
    // random key here can never decrypt the existing content and would
    // permanently block a peer re-share, so pull must report the missing
    // grant instead of self-minting one.
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const peer = await makePeer(true);
    const runtime = await setup({
      bootstrap,
      peerDevices: [peer],
      grantsReady: false,
    });
    const scripted = scriptGrantBootstrap(runtime, () => Response.json({}));
    const pull = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        `${runDirectory}/output`,
        "--no-input",
        "--json",
      ],
      { ...runtime, fetch: scripted.fetch, gitTrackingProbe: gitOutside },
    );
    expect(pull.exitCode).toBe(0);
    const body = JSON.parse(pull.stdout) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.pendingActions).toEqual([
      missingProjectKeyNotice({
        ownDeviceHoldsKey: true,
        accountKeyUnlocked: false,
      }),
    ]);
    // A matching Environment reports "no changes"; the missing-grant
    // remediation must survive that output variant as well, so the
    // second, unchanged run is the one that pins the regression.
    const unchanged = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        `${runDirectory}/output`,
        "--no-input",
        "--json",
      ],
      { ...runtime, fetch: scripted.fetch, gitTrackingProbe: gitOutside },
    );
    expect(unchanged.exitCode).toBe(0);
    const unchangedBody = JSON.parse(unchanged.stdout) as Record<
      string,
      unknown
    >;
    expect(unchangedBody.ok).toBe(true);
    expect(unchangedBody.unchanged).toBe(true);
    expect(unchangedBody.pendingActions).toEqual([
      missingProjectKeyNotice({
        ownDeviceHoldsKey: true,
        accountKeyUnlocked: false,
      }),
    ]);
    // The read must not have minted or re-provisioned any Project epoch
    // grant: the peer already holds the key, so a grant write is both
    // pointless and destructive.
    expect(scripted.calls).toHaveLength(0);
  });
});

describe("pull after Project epoch rotations", () => {
  // Builds a Project that one author rotated twice: DATABASE_URL was sealed
  // at epoch 1, API_KEY at epoch 2 and LOG_LEVEL at epoch 3. Every rotation
  // published its Project Epoch Key Link (ADR 0014).
  const rotatedProject = async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const signingPrivateKey = bootstrap.keyMaterial.signingPrivateKey;
    if (!signingPrivateKey)
      throw new Error("Device signing private key is missing");
    const author = await generateSigningKeyPair();
    const authorDeviceId = "88888888-8888-4888-8888-888888888888";
    // The author is a teammate, not another Device of the pulling User.
    const authorUserId = "99999999-9999-4999-8999-999999999999";
    // The lanes are sealed to the epoch keys only, never to this Device.
    const elsewhere = await generateEncryptionKeyPair();
    const epochKeys = new Map<number, Uint8Array>([
      [1, crypto.getRandomValues(new Uint8Array(32))],
    ]);
    const revisions: SyncPageWire["revisions"][number][] = [];
    const links: string[] = [];
    const syncRevision = async (
      staged: readonly Readonly<{ objectId: string; bytes: Uint8Array }>[],
      revisionObjectId: string,
      id: string,
    ): Promise<SyncPageWire["revisions"][number]> => {
      const object = staged.find(
        (candidate) => candidate.objectId === revisionObjectId,
      );
      if (!object) throw new Error("revision object is missing");
      const parsed = parseProtocolObject(object.bytes);
      const parent = revisions.at(-1);
      return {
        id,
        digest: await sha384(object.bytes),
        parentId: parent?.id ?? ids.environment,
        parentHash: parent?.digest ?? new Uint8Array(48),
        mutation: parsed.get(35) as number,
        projectEpoch: BigInt(parsed.get(30) as number),
        authoredAtMs: BigInt(parsed.get(34) as number),
        rollbackTargetId: null,
        objects: await Promise.all(
          staged.map(async (candidate) =>
            Object.freeze({
              objectId: candidate.objectId,
              canonicalBytes: candidate.bytes,
              digest: await sha384(candidate.bytes),
            }),
          ),
        ),
      };
    };
    const publish = async (
      projectEpoch: number,
      variable: Readonly<{ id: string; name: string; value: string }>,
    ) => {
      const parent = revisions.at(-1);
      const published = await createPublicationArtifacts(
        [
          {
            ...variable,
            description: "",
            ownership: "SHARED_VALUE",
            required: true,
            hasDraftChange: true,
          },
        ],
        {
          serverProfileId: profile.pin.serverProfileId,
          teamId: ids.team,
          projectId: ids.project,
          environmentId: ids.environment,
          actorUserId: authorUserId,
          actorDeviceId: authorDeviceId,
          projectEpoch,
          expectedHeadId: parent?.id ?? null,
          expectedHeadHash: parent?.digest ?? null,
          valueRecipientPublicKey: elsewhere.publicKey,
          sharedValueSecret: epochKeys.get(projectEpoch)!,
          signingPrivateKey: author.privateKey,
          mutation: parent ? "MANIFEST_UPDATE" : "GENESIS",
        },
      );
      revisions.push(
        await syncRevision(
          published.stagedObjects,
          published.request.revision.protocolObjectId,
          published.request.revision.id,
        ),
      );
    };
    const rotate = async (expectedEpoch: number) => {
      const parent = revisions.at(-1)!;
      const rotation = await createEpochRotationArtifacts({
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        actorUserId: authorUserId,
        actorDeviceId: authorDeviceId,
        expectedEpoch,
        environments: [
          {
            environmentId: ids.environment,
            expectedHeadId: parent.id,
            expectedHeadHash: parent.digest,
          },
        ],
        signingPrivateKey: author.privateKey,
        previousEpochKey: epochKeys.get(expectedEpoch)!,
      });
      epochKeys.set(expectedEpoch + 1, rotation.newEpochKey);
      const transition = rotation.request.transitions[0]!;
      const link = rotation.stagedObjects.find(
        (object) =>
          object.objectId === rotation.request.keyLink.protocolObjectId,
      )!;
      links.push(Buffer.from(link.bytes).toString("base64"));
      revisions.push(
        await syncRevision(
          rotation.stagedObjects.filter(
            (object) =>
              object.objectId !== transition.protocolObjectId &&
              object.objectId !== link.objectId,
          ),
          transition.publication.revision.protocolObjectId,
          transition.newHeadId,
        ),
      );
    };
    await publish(1, {
      id: "77777777-7777-4777-8777-777777777771",
      name: "DATABASE_URL",
      value: "postgres://epoch-one",
    });
    await rotate(1);
    await publish(2, {
      id: "77777777-7777-4777-8777-777777777772",
      name: "API_KEY",
      value: "epoch-two-value",
    });
    await rotate(2);
    await publish(3, {
      id: "77777777-7777-4777-8777-777777777773",
      name: "LOG_LEVEL",
      value: "epoch-three",
    });
    const amk = generateAccountMasterKey();
    const epochEnvelope = async (projectEpoch: number) =>
      Buffer.from(
        encodeProtocolObject(
          (
            await createAccountKeyEnvelope({
              serverProfileId: profile.pin.serverProfileId,
              userId: uuidToBytes(ids.user),
              deviceId: uuidToBytes(ids.device),
              createdAtMs: Date.now(),
              accountMasterKey: amk,
              signingPrivateKey,
              kind: {
                type: "projectEpochKey",
                projectId: uuidToBytes(ids.project),
                projectEpoch,
                contentKey: epochKeys.get(projectEpoch)!,
              },
            })
          ).object,
        ),
      ).toString("base64");
    const authorKeyHex = bytesToHex(
      await rawSigningPublicKey(author.publicKey),
    );
    return {
      bootstrap,
      author,
      amk,
      revisions,
      links,
      epochEnvelope,
      epochKeys,
      authorUserId,
      authorDeviceId,
      authorKeyHex,
      // The author's own account has published a roster listing the
      // Device that signs every Revision (ADR 0015).
      authorRoster: await signedRosterB64(
        generateAccountMasterKey(),
        authorUserId,
        1,
        [
          {
            deviceId: authorDeviceId,
            encryptionPublicKey: new Uint8Array(32).fill(9),
            signingPublicKey: hexKey(authorKeyHex),
            addedAtMs: 0,
          },
        ],
      ),
    };
  };

  const pullWith = async (
    project: Awaited<ReturnType<typeof rotatedProject>>,
    options: Readonly<{
      readonly links: readonly string[];
      readonly listedEpochs: readonly number[];
      readonly signingTrustDevices?: readonly TestSigningTrustDevice[];
      /** Account Device rosters the service reports (ADR 0015). */
      readonly accountRosters?: Readonly<Record<string, string | null>>;
      /** Reuse an earlier run's state directory (pins persist there). */
      readonly runtime?: Awaited<ReturnType<typeof setup>>;
      readonly args?: readonly string[];
      readonly peerDevices?: Parameters<typeof setup>[0] extends infer O
        ? O extends { peerDevices?: infer P }
          ? P
          : never
        : never;
      readonly fetch?: FetchFunction;
    }>,
  ) => {
    const runtime =
      options.runtime ??
      (await setup({
        bootstrap: project.bootstrap,
        grantsReady: true,
        // A Member who joined after the rotations holds only the current key.
        accountKeyEnvelope: await project.epochEnvelope(3),
        signingTrustDevices: options.signingTrustDevices ?? [
          {
            deviceId: project.authorDeviceId,
            userId: project.authorUserId,
            signingPublicKey: project.authorKeyHex,
            deviceActiveFromMs: 0,
            deviceActiveUntilMs: null,
            memberSinceMs: 0,
            memberUntilMs: null,
          },
        ],
        revisions: project.revisions,
        ...(options.peerDevices ? { peerDevices: options.peerDevices } : {}),
      }));
    await runtime.deviceStorage.saveAccountKey(
      { pin: profile.pin, deviceId: uuidToBytes(ids.device) },
      project.amk,
    );
    const listed = await Promise.all(
      options.listedEpochs.map(async (projectEpoch) => ({
        envelopeType: "project-epoch-key",
        object: await project.epochEnvelope(projectEpoch),
        projectId: ids.project,
        projectEpoch: String(projectEpoch),
      })),
    );
    const service = accountKeyService(runtime.admin);
    const postedLinks: Record<string, unknown>[] = [];
    const postedRosters: Record<string, unknown>[] = [];
    const rosters: Record<string, string | null> = {
      [project.authorUserId]: project.authorRoster,
      ...(options.accountRosters ?? {}),
    };
    const result = await run(
      options.args
        ? [...options.args]
        : [
            "pull",
            "--profile",
            "relay",
            "--environment",
            ids.environment,
            "--stdout",
            "--no-input",
          ],
      {
        ...runtime,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        admin: {
          ...service.admin,
          post: async (path, body, fields, requestOptions) => {
            if (path === `/api/v1/projects/${ids.project}/epoch-key-links`) {
              postedLinks.push(body);
              return { objectId: body.objectId, idempotent: false };
            }
            if (path === "/api/v1/account-keys/rosters") {
              postedRosters.push(body);
              rosters[ids.user] = String(body.object);
              return { objectId: body.objectId, idempotent: false };
            }
            return service.admin.post(path, body, fields, requestOptions);
          },
          get: async (path, fields) => {
            if (path === "/api/v1/account-keys/envelopes")
              return { envelopes: listed };
            if (path === `/api/v1/teams/${ids.team}/memberships`)
              return {
                memberships: [ids.user, project.authorUserId].map((userId) => ({
                  membershipId: crypto.randomUUID(),
                  userId,
                  name: userId === ids.user ? "Me" : "Author",
                  image: null,
                  githubSubject: "1",
                  lifecycle: "ACTIVE",
                  accountRoster: rosters[userId] ?? null,
                })),
              };
            const body = await service.admin.get(path, fields);
            if (
              body === null ||
              typeof body !== "object" ||
              !("grantsReady" in body)
            )
              return body;
            const environment = body.environment as Record<string, unknown>;
            return {
              ...body,
              epochKeyLinks: options.links,
              accountRosters: rosters,
              environment: { ...environment, projectEpoch: "3" },
            };
          },
        },
      },
    );
    return { result, postedLinks, postedRosters, runtime };
  };

  test("a Member who joins after two rotations reads every Value through the key chain", async () => {
    const project = await rotatedProject();
    const { result, postedLinks } = await pullWith(project, {
      links: project.links,
      listedEpochs: [],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DATABASE_URL='postgres://epoch-one'");
    expect(result.stdout).toContain("API_KEY='epoch-two-value'");
    expect(result.stdout).toContain("LOG_LEVEL='epoch-three'");
    expect(postedLinks).toHaveLength(0);
  });

  test("refuses a key chain signed by a Device outside the trust set", async () => {
    const project = await rotatedProject();
    // Links that open, but carry a signature no trusted Device made.
    const stranger = await generateSigningKeyPair();
    const forged = await Promise.all(
      [1, 2].map(async (fromEpoch) =>
        Buffer.from(
          (
            await createProjectEpochKeyLink({
              serverProfileId: profile.pin.serverProfileId,
              teamId: ids.team,
              projectId: ids.project,
              fromEpoch,
              fromKey: project.epochKeys.get(fromEpoch)!,
              toKey: project.epochKeys.get(fromEpoch + 1)!,
              signingDeviceId: ids.approver,
              signingPrivateKey: stranger.privateKey,
            })
          ).canonicalBytes,
        ).toString("base64"),
      ),
    );
    const { result } = await pullWith(project, {
      links: forged,
      listedEpochs: [],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("postgres://epoch-one");
    expect(result.stdout).not.toContain("epoch-two-value");
  });

  test("without links or past-epoch envelopes, earlier Values stay unreadable", async () => {
    const project = await rotatedProject();
    const { result, postedLinks } = await pullWith(project, {
      links: [],
      listedEpochs: [],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("postgres://epoch-one");
    expect(postedLinks).toHaveLength(0);
  });

  test("backfills the missing links from past-epoch Account Key Envelopes", async () => {
    const project = await rotatedProject();
    const { result, postedLinks } = await pullWith(project, {
      links: [],
      listedEpochs: [1, 2],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DATABASE_URL='postgres://epoch-one'");
    expect(result.stdout).toContain("API_KEY='epoch-two-value'");
    expect(postedLinks).toHaveLength(2);
    const epochs = postedLinks.map((body) => {
      const link = parseProtocolObject(
        Buffer.from(String(body.object), "base64"),
      );
      expect(link.get(1)).toBe(23);
      return [link.get(62), link.get(63)];
    });
    expect(epochs).toEqual([
      [1, 2],
      [2, 3],
    ]);
  });
  describe("account Device roster trust (ADR 0015)", () => {
    // Reuses the rotated Project: the author is a teammate whose Device signs
    // every Revision, and this installation holds the AMK.
    const signedRoster = async (
      amk: Uint8Array,
      userId: string,
      version: number,
      devices: Parameters<typeof createAccountDeviceRoster>[0]["devices"],
    ) =>
      Buffer.from(
        (
          await createAccountDeviceRoster({
            serverProfileId: profile.pin.serverProfileId,
            userId,
            version,
            devices,
            signingKey: await deriveAccountSigningKey(amk, {
              serverProfileId: profile.pin.serverProfileId,
              userId,
            }),
          })
        ).canonicalBytes,
      ).toString("base64");

    const ownDevice = async (
      bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>,
    ) => ({
      deviceId: ids.device,
      encryptionPublicKey: new Uint8Array(
        await crypto.subtle.exportKey(
          "raw",
          bootstrap.keyMaterial.encryptionPublicKey!,
        ),
      ),
      signingPublicKey: new Uint8Array(
        await crypto.subtle.exportKey(
          "raw",
          bootstrap.keyMaterial.signingPublicKey!,
        ),
      ),
      addedAtMs: 1,
    });

    const authorDevice = (
      project: Awaited<ReturnType<typeof rotatedProject>>,
    ) => ({
      deviceId: project.authorDeviceId,
      encryptionPublicKey: new Uint8Array(32).fill(9),
      signingPublicKey: Buffer.from(project.authorKeyHex, "hex"),
      addedAtMs: 0,
    });

    test("publishes the account's first roster, signed by the AMK-derived key", async () => {
      const project = await rotatedProject();
      const { result, postedRosters } = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
      });
      expect(result.exitCode).toBe(0);
      expect(postedRosters).toHaveLength(1);
      const { identity } = await deriveAccountSigningKey(project.amk, {
        serverProfileId: profile.pin.serverProfileId,
        userId: ids.user,
      });
      const roster = await verifyAccountDeviceRoster(
        Buffer.from(String(postedRosters[0]?.object), "base64"),
        {
          serverProfileId: profile.pin.serverProfileId,
          userId: ids.user,
          identity,
        },
      );
      expect(roster.version).toBe(1);
      expect(roster.devices.map((device) => device.deviceId)).toContain(
        ids.device,
      );
    });

    test("refuses to share the Project key with a Device the service injected into the account", async () => {
      const project = await rotatedProject();
      const injected = await generateEncryptionKeyPair();
      const injectedSigning = await generateSigningKeyPair();
      const grantCalls: unknown[] = [];
      const runtime = await setup({
        bootstrap: project.bootstrap,
        grantsReady: true,
        accountKeyEnvelope: await project.epochEnvelope(3),
        signingTrustDevices: [
          {
            deviceId: project.authorDeviceId,
            userId: project.authorUserId,
            signingPublicKey: project.authorKeyHex,
            deviceActiveFromMs: 0,
            deviceActiveUntilMs: null,
            memberSinceMs: 0,
            memberUntilMs: null,
          },
        ],
        revisions: project.revisions,
        peerDevices: [
          {
            id: "abababab-abab-4bab-8bab-abababababab",
            encryptionPublicKey: bytesToHex(
              new Uint8Array(
                await crypto.subtle.exportKey("raw", injected.publicKey),
              ),
            ),
            signingPublicKey: bytesToHex(
              await rawSigningPublicKey(injectedSigning.publicKey),
            ),
            hasEpochGrant: false,
          } as never,
        ],
      });
      const { result, postedRosters } = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        runtime,
        // This account already has a roster that does not list the newcomer.
        accountRosters: {
          [ids.user]: await signedRoster(project.amk, ids.user, 1, [
            await ownDevice(project.bootstrap),
          ]),
        },
        fetch: async (input, init) => {
          const request = new Request(input as never, init);
          if (new URL(request.url).pathname.endsWith("/grants/bootstrap")) {
            grantCalls.push(request.url);
            return Response.json(
              { grantObjectId: crypto.randomUUID() },
              { status: 201 },
            );
          }
          return runtime.fetch(input, init);
        },
      });
      expect(result.exitCode).toBe(0);
      // No grant was sealed to the injected Device, and the roster was not
      // extended to include it.
      expect(grantCalls).toHaveLength(0);
      expect(postedRosters).toHaveLength(0);
    });

    test("refuses a teammate whose account key the service swapped, until it is re-trusted", async () => {
      const project = await rotatedProject();
      const teammateAmk = generateAccountMasterKey();
      const pinned = await signedRoster(teammateAmk, project.authorUserId, 1, [
        authorDevice(project),
      ]);
      const swapped = await signedRoster(
        generateAccountMasterKey(),
        project.authorUserId,
        2,
        [authorDevice(project)],
      );
      // First sight pins the genuine teammate identity.
      const first = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        accountRosters: { [project.authorUserId]: pinned },
      });
      expect(first.result.exitCode).toBe(0);
      const ownRoster = String(first.postedRosters[0]?.object);
      const rosters = {
        [ids.user]: ownRoster,
        [project.authorUserId]: swapped,
      };
      const refused = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        runtime: first.runtime,
        accountRosters: rosters,
      });
      expect(refused.result.exitCode).not.toBe(0);
      expect(refused.result.stdout).not.toContain("postgres://epoch-one");
      const members = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        runtime: first.runtime,
        accountRosters: rosters,
        args: [
          "team",
          "members",
          "--fingerprints",
          "--profile",
          "relay",
          "--no-input",
          "--json",
        ],
      });
      expect(members.result.exitCode).toBe(0);
      const listed = JSON.parse(members.result.stdout) as {
        members: Array<{
          userId: string;
          status: string;
          fingerprint?: string;
        }>;
      };
      const author = listed.members.find(
        (member) => member.userId === project.authorUserId,
      );
      expect(author?.status).toBe("identity-changed");
      expect(author?.fingerprint).toMatch(/^([0-9a-f]{8} ){4}[0-9a-f]{8}$/);
      const trustWith = (...flags: string[]) =>
        pullWith(project, {
          links: project.links,
          listedEpochs: [],
          runtime: first.runtime,
          accountRosters: rosters,
          args: [
            "team",
            "trust",
            project.authorUserId,
            "--profile",
            "relay",
            "--no-input",
            "--json",
            ...flags,
          ],
        });
      // Without a terminal --force never confirms an identity: only a
      // fingerprint the user compared does, and it must match.
      const forced = await trustWith("--force");
      expect(forced.result.exitCode).not.toBe(0);
      expect(JSON.parse(forced.result.stderr)).toMatchObject({
        code: "account_fingerprint_required",
      });
      const mismatched = await trustWith("--fingerprint", "0".repeat(40));
      expect(mismatched.result.exitCode).not.toBe(0);
      expect(JSON.parse(mismatched.result.stderr)).toMatchObject({
        code: "account_fingerprint_mismatch",
      });
      const stillRefused = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        runtime: first.runtime,
        accountRosters: rosters,
      });
      expect(stillRefused.result.exitCode).not.toBe(0);
      const trusted = await trustWith(
        "--fingerprint",
        author?.fingerprint ?? "",
      );
      expect(trusted.result.exitCode).toBe(0);
      const accepted = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        runtime: first.runtime,
        accountRosters: rosters,
      });
      expect(accepted.result.exitCode).toBe(0);
      expect(accepted.result.stdout).toContain(
        "DATABASE_URL='postgres://epoch-one'",
      );
      // A confirmed identity still answers to a fingerprint passed again.
      const again = await trustWith("--fingerprint", author?.fingerprint ?? "");
      expect(again.result.exitCode).toBe(0);
      expect(JSON.parse(again.result.stdout)).toMatchObject({
        message: expect.stringContaining("already confirmed"),
      });
      const stale = await trustWith("--fingerprint", "0".repeat(40));
      expect(stale.result.exitCode).not.toBe(0);
      expect(JSON.parse(stale.result.stderr)).toMatchObject({
        code: "account_fingerprint_mismatch",
      });
    });

    // A Member whose Device was sent a Project key by a teammate they haven't
    // confirmed.
    const invitedMember = async (
      grantEpoch: number,
      others: readonly Record<string, unknown>[] = [],
    ) => {
      const project = await rotatedProject();
      // Shared by the teammate for this Device; no envelope of their own yet.
      const grant = await createProjectEpochGrantBootstrap({
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        projectEpoch: grantEpoch,
        senderDeviceId: project.authorDeviceId,
        recipientDeviceId: ids.device,
        recipientX25519PublicKey: project.bootstrap.x25519PublicKey,
        recipientEncryptionPublicKey:
          project.bootstrap.keyMaterial.encryptionPublicKey!,
        signingPrivateKey: project.author.privateKey,
        plaintextKey: project.epochKeys.get(3)!,
      });
      const runtime = await setup({
        bootstrap: project.bootstrap,
        grantsReady: true,
        epochGrant: Buffer.from(grant.canonicalBytes).toString("base64"),
        signingTrustDevices: [
          {
            deviceId: project.authorDeviceId,
            userId: project.authorUserId,
            signingPublicKey: project.authorKeyHex,
            deviceActiveFromMs: 0,
            deviceActiveUntilMs: null,
            memberSinceMs: 0,
            memberUntilMs: null,
          },
          ...others,
        ] as never,
        revisions: project.revisions,
      });
      let accountRosters: Record<string, string> = {};
      // The teammate now has another account key; the Device stays the same.
      const changeAuthorIdentity = async () => {
        accountRosters = {
          ...accountRosters,
          [project.authorUserId]: await signedRoster(
            generateAccountMasterKey(),
            project.authorUserId,
            2,
            [authorDevice(project)],
          ),
        };
      };
      const as = async (...args: string[]) => {
        const { result, postedRosters } = await pullWith(project, {
          links: project.links,
          listedEpochs: [],
          runtime,
          accountRosters,
          ...(args.length > 0
            ? { args: [...args, "--profile", "relay", "--no-input", "--json"] }
            : {}),
        });
        for (const roster of postedRosters)
          accountRosters = {
            ...accountRosters,
            [ids.user]: String(roster.object),
          };
        return result;
      };
      const trust = (...flags: string[]) =>
        as("team", "trust", project.authorUserId, ...flags);
      const author = async () => {
        const members = await as("team", "members", "--fingerprints");
        expect(members.exitCode).toBe(0);
        return (
          JSON.parse(members.stdout) as {
            members: {
              userId: string;
              confirmed: boolean;
              fingerprint: string;
            }[];
          }
        ).members.find((member) => member.userId === project.authorUserId);
      };
      return { as, trust, author, changeAuthorIdentity };
    };

    test("a new Member can confirm the teammate whose Project key they were sent", async () => {
      const { as, trust, author: readAuthor } = await invitedMember(3);
      const refused = await as();
      expect(refused.exitCode).toBe(5);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("dotrelay team trust <user-id>");

      const author = await readAuthor();
      expect(author?.confirmed).toBe(false);

      // Nothing but a compared fingerprint confirms them.
      expect((await trust("--force")).stderr).toContain(
        "account_fingerprint_required",
      );
      expect((await trust("--fingerprint", "0".repeat(40))).stderr).toContain(
        "account_fingerprint_mismatch",
      );
      expect((await as()).exitCode).toBe(5);

      const trusted = await trust("--fingerprint", author?.fingerprint ?? "");
      expect(trusted.exitCode).toBe(0);
      const pulled = await as();
      expect(pulled.exitCode).toBe(0);
      expect(pulled.stdout).toContain("LOG_LEVEL='epoch-three'");
    });

    test("a teammate whose identity changed can be confirmed again", async () => {
      const { as, trust, author, changeAuthorIdentity } =
        await invitedMember(3);
      const before = (await author())?.fingerprint ?? "";
      expect((await trust("--fingerprint", before)).exitCode).toBe(0);
      expect((await as()).exitCode).toBe(0);
      await changeAuthorIdentity();

      const refused = await as();
      expect(refused.exitCode).toBe(5);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("dotrelay team trust <user-id>");
      const after = (await author())?.fingerprint ?? "";
      expect(after).not.toBe(before);
      // The fingerprint compared earlier doesn't confirm the new identity.
      expect((await trust("--fingerprint", before)).exitCode).not.toBe(0);
      expect((await as()).exitCode).toBe(5);

      expect((await trust("--fingerprint", after)).exitCode).toBe(0);
      expect((await as()).exitCode).toBe(0);
    });

    test("a confirmed teammate's grant for the wrong epoch isn't blamed on someone unconfirmed", async () => {
      const { as, trust, author } = await invitedMember(2, [
        {
          deviceId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
          userId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdce",
          signingPublicKey: "ab".repeat(32),
          deviceActiveFromMs: 0,
          deviceActiveUntilMs: null,
          memberSinceMs: 0,
          memberUntilMs: null,
        },
      ]);
      const fingerprint = (await author())?.fingerprint ?? "";
      expect((await trust("--fingerprint", fingerprint)).exitCode).toBe(0);

      const pulled = await as();
      expect(pulled.exitCode).not.toBe(0);
      expect(pulled.stderr).not.toContain("haven't confirmed");
      const members = await as("team", "members");
      expect(members.exitCode).not.toBe(0);
    });

    test("a teammate's injected Device cannot sign Revisions the client accepts", async () => {
      const project = await rotatedProject();
      // The teammate's roster lists a different Device; the service claims
      // the author Device belongs to them.
      const { result } = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        accountRosters: {
          [project.authorUserId]: await signedRoster(
            generateAccountMasterKey(),
            project.authorUserId,
            1,
            [
              {
                ...authorDevice(project),
                deviceId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
              },
            ],
          ),
        },
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain("postgres://epoch-one");
    });

    test("with wiped local state, trust comes back only through the AMK", async () => {
      const project = await rotatedProject();
      // A roster for this User that the service signed with another key: a
      // client that lost its pins still derives the real identity from the
      // AMK and refuses it.
      const { result } = await pullWith(project, {
        links: project.links,
        listedEpochs: [],
        accountRosters: {
          [ids.user]: await signedRoster(
            generateAccountMasterKey(),
            ids.user,
            7,
            [await ownDevice(project.bootstrap)],
          ),
        },
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("roster");
    });
  });
});

describe("pull against an unreadable Manifest", () => {
  // Seals a known Project epoch key into the grant the service returns for
  // the presented Device, so the CLI's held key differs from the key the
  // page's lanes were sealed with.
  const sealEpochGrant = async (
    bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>,
    plaintextKey: Uint8Array,
  ): Promise<string> => {
    const publicKey = bootstrap.keyMaterial.encryptionPublicKey;
    if (!publicKey) throw new Error("Device encryption public key is missing");
    const grant = await createProjectEpochGrantBootstrap({
      serverProfileId: profile.pin.serverProfileId,
      teamId: ids.team,
      projectId: ids.project,
      projectEpoch: 1,
      senderDeviceId: ids.device,
      recipientDeviceId: ids.device,
      recipientX25519PublicKey: new Uint8Array(
        await crypto.subtle.exportKey("raw", publicKey),
      ),
      recipientEncryptionPublicKey: publicKey,
      signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
      plaintextKey,
    });
    return Buffer.from(grant.canonicalBytes).toString("base64");
  };

  const revisionWireFor = async (
    artifacts: Awaited<ReturnType<typeof createPublicationArtifacts>>,
    parentId: string | null,
    parentHash: Uint8Array | null,
  ) => {
    const revisionObject = artifacts.stagedObjects.find(
      (object) =>
        object.objectId === artifacts.request.revision.protocolObjectId,
    );
    if (!revisionObject) throw new Error("revision object is missing");
    const parsedRevision = parseProtocolObject(revisionObject.bytes);
    const digest = await sha384(revisionObject.bytes);
    return {
      id: artifacts.request.revision.id,
      digest,
      parentId,
      parentHash,
      mutation: parsedRevision.get(35) as number,
      projectEpoch: 1n,
      authoredAtMs: BigInt(artifacts.request.revision.authoredAtMs),
      rollbackTargetId: null,
      objects: await Promise.all(
        artifacts.stagedObjects.map(async (object) => ({
          objectId: object.objectId,
          canonicalBytes: object.bytes,
          digest: await sha384(object.bytes),
        })),
      ),
    };
  };

  // Serves one scripted sync page for the next invocation, mirroring how a
  // later Revision reaches a Device that already verified earlier ones.
  const scriptSyncPage = (
    runtime: Awaited<ReturnType<typeof setup>>,
    page: Parameters<typeof encodeSyncPage>[0],
  ) => {
    const fetcher: FetchFunction = async (input, init) => {
      const request = new Request(input as never, init);
      if (new URL(request.url).pathname.endsWith("/sync"))
        return new Response(encodeSyncPage(page));
      return runtime.fetch(input, init);
    };
    return fetcher;
  };

  test("a wrong Project key grant fails the pull instead of exporting an empty Manifest", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const encryption = bootstrap.keyMaterial.encryptionPublicKey;
    if (!encryption) throw new Error("Device encryption public key is missing");
    // This Device signs its own history; its key needs no roster.
    const signing = {
      privateKey: bootstrap.keyMaterial.signingPrivateKey,
      publicKey: bootstrap.keyMaterial.signingPublicKey as CryptoKey,
    };
    const heldKey = crypto.getRandomValues(new Uint8Array(32));
    const laneKey = crypto.getRandomValues(new Uint8Array(32));
    const artifacts = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://example",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: ids.environment,
        expectedHeadHash: new Uint8Array(48),
        valueRecipientPublicKey: encryption,
        signingPrivateKey: signing.privateKey,
        sharedValueSecret: laneKey,
      },
    );
    const output = `${runDirectory}/output`;
    await Bun.write(output, "DATABASE_URL=postgres://local\n");
    const runtime = await setup({
      bootstrap,
      signingTrustKeys: [
        bytesToHex(await rawSigningPublicKey(signing.publicKey)),
      ],
      epochGrant: await sealEpochGrant(bootstrap, heldKey),
      revisions: [
        await revisionWireFor(artifacts, ids.environment, new Uint8Array(48)),
      ],
    });
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(result.exitCode).toBe(3);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "incomplete-export",
      code: "unreadable_manifest",
    });
    expect(String(diagnostic.detail)).toContain(
      "can't decrypt the environment with the project key it has",
    );
    expect(result.stdout).not.toContain("postgres://example");
    // The local file and the trusted head are preserved.
    expect(await Bun.file(output).text()).toBe(
      "DATABASE_URL=postgres://local\n",
    );
    expect(await Bun.file(`${output}.previous`).exists()).toBe(false);
    expect(
      await Bun.file(
        `${runtime.stateDirectory}/head-${ids.environment}.json`,
      ).exists(),
    ).toBe(false);
  });

  test("an unreadable newer Value is not exported as the verified older Value", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const encryption = bootstrap.keyMaterial.encryptionPublicKey;
    if (!encryption) throw new Error("Device encryption public key is missing");
    // This Device signs its own history; its key needs no roster.
    const signing = {
      privateKey: bootstrap.keyMaterial.signingPrivateKey,
      publicKey: bootstrap.keyMaterial.signingPublicKey as CryptoKey,
    };
    const heldKey = crypto.getRandomValues(new Uint8Array(32));
    const laneKey = crypto.getRandomValues(new Uint8Array(32));
    const first = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://old",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: ids.environment,
        expectedHeadHash: new Uint8Array(48),
        valueRecipientPublicKey: encryption,
        signingPrivateKey: signing.privateKey,
        sharedValueSecret: heldKey,
      },
    );
    const firstWire = await revisionWireFor(
      first,
      ids.environment,
      new Uint8Array(48),
    );
    const firstRevision = first.stagedObjects.find(
      (object) => object.objectId === first.request.revision.protocolObjectId,
    );
    if (!firstRevision) throw new Error("revision object is missing");
    // The newer Revision the Device cannot decrypt, sealed with a key it
    // does not hold, chained against the verified first Revision.
    const chained = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "DATABASE_URL",
          description: "Connection string",
          ownership: "SHARED_VALUE",
          value: "postgres://new",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: first.request.revision.id,
        expectedHeadHash: await sha384(firstRevision.bytes),
        valueRecipientPublicKey: encryption,
        signingPrivateKey: signing.privateKey,
        sharedValueSecret: laneKey,
        mutation: "MANIFEST_UPDATE",
      },
    );
    const secondWire = await revisionWireFor(
      chained,
      first.request.revision.id,
      firstWire.digest,
    );
    const output = `${runDirectory}/output`;
    // No local file yet: the first pull exports the verified older Value.
    const runtime = await setup({
      bootstrap,
      signingTrustKeys: [
        bytesToHex(await rawSigningPublicKey(signing.publicKey)),
      ],
      epochGrant: await sealEpochGrant(bootstrap, heldKey),
      revisions: [firstWire],
    });
    const ok = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(ok.exitCode).toBe(0);
    expect(await Bun.file(output).text()).toContain(
      "DATABASE_URL='postgres://old'",
    );
    const headAfterFirst = await Bun.file(
      `${runtime.stateDirectory}/head-${ids.environment}.json`,
    ).text();
    // The head Revision the Device cannot decrypt arrives next.
    const fetcher = scriptSyncPage(runtime, {
      environmentId: ids.environment,
      trustedRevisionId: ids.environment,
      trustedRevisionHash: new Uint8Array(48),
      currentHeadId: secondWire.id,
      currentHeadHash: secondWire.digest,
      projectEpoch: 1n,
      revisions: [firstWire, secondWire],
      nextCursor: null,
    });
    const blocked = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, fetch: fetcher, gitTrackingProbe: gitOutside },
    );
    expect(blocked.exitCode).toBe(3);
    const diagnostic = JSON.parse(blocked.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "incomplete-export",
      code: "unreadable_manifest",
    });
    // The file keeps the verified older Value and the trusted head does not
    // advance past the last Revision this Device could verify.
    expect(await Bun.file(output).text()).toContain(
      "DATABASE_URL='postgres://old'",
    );
    expect(await Bun.file(output).text()).not.toContain("postgres://new");
    expect(
      await Bun.file(
        `${runtime.stateDirectory}/head-${ids.environment}.json`,
      ).text(),
    ).toBe(headAfterFirst);
  });

  test("an unreadable own User-defined Value names the Device key repair", async () => {
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const encryption = bootstrap.keyMaterial.encryptionPublicKey;
    if (!encryption) throw new Error("Device encryption public key is missing");
    const stale = await generateEncryptionKeyPair();
    // This Device signs its own history; its key needs no roster.
    const signing = {
      privateKey: bootstrap.keyMaterial.signingPrivateKey,
      publicKey: bootstrap.keyMaterial.signingPublicKey as CryptoKey,
    };
    const artifacts = await createPublicationArtifacts(
      [
        {
          id: "77777777-7777-4777-8777-777777777777",
          name: "MY_TOKEN",
          description: "Owned by this User.",
          ownership: "USER_DEFINED_VALUE",
          value: "actor-secret",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        serverProfileId: profile.pin.serverProfileId,
        teamId: ids.team,
        projectId: ids.project,
        environmentId: ids.environment,
        actorUserId: ids.user,
        actorDeviceId: ids.device,
        projectEpoch: 1,
        expectedHeadId: ids.environment,
        expectedHeadHash: new Uint8Array(48),
        valueRecipientPublicKey: encryption,
        userDefinedValueRecipientPublicKey: stale.publicKey,
        signingPrivateKey: signing.privateKey,
      },
    );
    const runtime = await setup({
      bootstrap,
      signingTrustKeys: [
        bytesToHex(await rawSigningPublicKey(signing.publicKey)),
      ],
      revisions: [
        await revisionWireFor(artifacts, ids.environment, new Uint8Array(48)),
      ],
    });
    const result = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--no-input",
        "--json",
      ],
      runtime,
    );
    expect(result.exitCode).toBe(3);
    const diagnostic = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      ok: false,
      category: "incomplete-export",
      code: "unreadable_manifest",
    });
    expect(String(diagnostic.detail)).toContain("device enroll");
    expect(result.stdout).not.toContain("actor-secret");
  });
});

describe("pushes too large for one Revision", () => {
  const names = (count: number) =>
    Array.from({ length: count }, (_, index) => `VAR_${index}`);
  const dotenv = (
    count: number,
    changed: Readonly<Record<string, string>> = {},
  ) =>
    Object.entries({
      ...Object.fromEntries(
        names(count).map((name) => [name, `${name}-value`]),
      ),
      ...changed,
    })
      .map(([name, value]) => `${name}=${value}\n`)
      .join("");

  // The service answers a repeated finalize with the first one's result.
  const committed = new Map<string, Response>();

  // The service's own limit: 256 objects for each operation, the command
  // included.
  const withStagingQuota = (
    fetcher: FetchFunction,
    before: (
      step: "begin" | "finalize",
      finalized: number,
    ) => Promise<Response | "lose the reply" | undefined> = () =>
      Promise.resolve(undefined),
    // Objects an interrupted push left behind.
    leftover = 0,
  ) => {
    let staged = 0;
    let finalized = 0;
    let offline = false;
    const fetch: FetchFunction = async (input, init) => {
      const request = new Request(input as never, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/begin")) {
        await before("begin", finalized);
        staged = leftover + 1;
      }
      if (pathname.includes("/staging/")) {
        staged += 1;
        if (staged > 256)
          return Response.json(createProblem("payload_too_large"), {
            status: 413,
          });
      }
      if (pathname.endsWith("/finalize")) {
        if (offline) throw new TypeError("connection lost");
        const repeated = committed.get(pathname);
        if (repeated) return repeated.clone();
        const answer = await before("finalize", finalized);
        if (answer === "lose the reply") {
          offline = true;
          committed.set(pathname, await fetcher(request));
          throw new TypeError("connection lost");
        }
        if (answer) return answer;
        finalized += 1;
      }
      return fetcher(request);
    };
    return fetch;
  };

  const push = async (
    runtime: Awaited<ReturnType<typeof setup>>,
    source: string,
    fetch: FetchFunction,
    extra: readonly string[] = ["--json"],
    file = "large.env",
  ) => {
    const input = `${runtime.stateDirectory}/${file}`;
    await Bun.write(input, source);
    return run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        ...source
          .trim()
          .split("\n")
          .flatMap((line) => ["--classify", `${line.split("=")[0]}=shared`]),
        "--no-input",
        ...extra,
      ],
      { ...runtime, fetch, gitTrackingProbe: gitOutside },
    );
  };

  const published = async (runtime: Awaited<ReturnType<typeof setup>>) => {
    const exported = await run(
      [
        "export",
        "--format",
        "json",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
      ],
      runtime,
    );
    expect(exported.stderr).toBe("");
    return JSON.parse(exported.stdout) as Record<string, string>;
  };

  for (const { count, revisions } of [
    { count: 126, revisions: 1 },
    { count: 127, revisions: 3 },
    { count: 300, revisions: 5 },
  ])
    test(`publishes ${count} Variables in ${revisions === 1 ? "one Revision" : `${revisions} Revisions`}`, async () => {
      const runtime = await setup();
      const pushed = await push(
        runtime,
        dotenv(count),
        withStagingQuota(runtime.fetch),
      );
      expect(pushed.stderr).toBe("");
      const report = JSON.parse(pushed.stdout);
      expect(report).toMatchObject({ message: "Published", lanes: count * 2 });
      if (revisions === 1) expect(report.revisions).toBeUndefined();
      else {
        expect(report.revisions).toHaveLength(revisions);
        expect(report.revision).toBe(report.revisions.at(-1));
      }
      const values = await published(runtime);
      expect(Object.keys(values)).toHaveLength(count);
      expect(values[`VAR_${count - 1}`]).toBe(`VAR_${count - 1}-value`);
    }, 60_000);

  test("says what a split push is doing", async () => {
    const runtime = await setup();
    let written = "";
    const output = new Writable({
      write: (chunk, _encoding, done) => {
        written += String(chunk);
        done();
      },
    });
    const pushed = await push(
      {
        ...runtime,
        terminal: { input: new PassThrough(), output },
      } as never,
      dotenv(127),
      withStagingQuota(runtime.fetch),
      [],
    );
    expect(pushed.exitCode).toBe(0);
    const text = written.replace(/\s+/g, " ");
    expect(text).toContain("127 changes don't fit in one revision");
    expect(text).toContain("Published 62 of 127 changes");
    expect(text).toContain("Published 127 of 127 changes");
    expect(pushed.stdout).toContain("in 3 revisions");
  }, 60_000);

  test("a push interrupted after its first Revision finishes when run again", async () => {
    const runtime = await setup();
    const source = dotenv(127);
    const interrupted = await push(
      runtime,
      source,
      withStagingQuota(runtime.fetch, async (step, finalized) =>
        step === "finalize" && finalized === 1
          ? Response.json(createProblem("state_conflict"), { status: 409 })
          : undefined,
      ),
    );
    expect(interrupted.exitCode).not.toBe(0);
    const diagnostic = JSON.parse(interrupted.stderr);
    expect(diagnostic).toMatchObject({
      code: "state_conflict",
      changedCount: 62,
    });
    expect(diagnostic.detail).toContain(
      "62 of 127 changes are published and saved",
    );
    expect(diagnostic.detail).toContain("Run the same command again");
    expect(Object.keys(await published(runtime))).toHaveLength(62);

    const finished = await push(
      runtime,
      source,
      withStagingQuota(runtime.fetch),
    );
    expect(finished.stderr).toBe("");
    // Only the rest is sent, and it fits one Revision.
    const report = JSON.parse(finished.stdout);
    expect(report).toMatchObject({ message: "Published", lanes: 130 });
    expect(report.revisions).toBeUndefined();
    expect(Object.keys(await published(runtime))).toHaveLength(127);
  }, 60_000);

  for (const { lost, saved } of [
    { lost: 0, saved: "Not all of the 127 changes are published" },
    { lost: 1, saved: "62 of 127 changes are published and saved" },
  ])
    test(`a lost reply for Revision ${lost + 1} is not a success, and the next push publishes the rest`, async () => {
      const runtime = await setup();
      const interrupted = await push(
        runtime,
        dotenv(127),
        withStagingQuota(runtime.fetch, async (step, finalized) =>
          step === "finalize" && finalized === lost
            ? "lose the reply"
            : undefined,
        ),
      );
      expect(interrupted.exitCode).not.toBe(0);
      expect(interrupted.stdout).toBe("");
      const diagnostic = JSON.parse(interrupted.stderr);
      expect(diagnostic.code).toBe("publication_uncertain");
      expect(diagnostic.detail).toContain(saved);
      expect(diagnostic.detail).toContain("Run the same command again");

      const finished = await push(
        runtime,
        dotenv(127),
        withStagingQuota(runtime.fetch),
      );
      expect(finished.stderr).toBe("");
      // The lost Revision was saved, so only what follows it is sent.
      expect(JSON.parse(finished.stdout)).toMatchObject({
        message: "Published",
        lanes: (127 - 62 * (lost + 1)) * 2,
      });
      expect(Object.keys(await published(runtime))).toHaveLength(127);
      const unchanged = await push(
        runtime,
        dotenv(127),
        withStagingQuota(runtime.fetch),
      );
      expect(JSON.parse(unchanged.stdout).message).toContain("up to date");
    }, 60_000);

  test("says to try again first when another push fills the staging room", async () => {
    const runtime = await setup();
    const blocked = await push(
      runtime,
      dotenv(1),
      withStagingQuota(runtime.fetch, undefined, 255),
    );
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stdout).toBe("");
    const diagnostic = JSON.parse(blocked.stderr);
    expect(diagnostic.code).toBe("payload_too_large");
    // Two Devices pushing at once meet this too, and a retry then works.
    expect(diagnostic.detail).toContain("nothing was published");
    expect(diagnostic.detail).toContain(
      "It may be running right now on another device, so wait for it, then run the same command again. If that keeps failing",
    );
    expect(diagnostic.detail).toContain("within 24 hours");
  }, 60_000);

  test("a push cancels what a killed push of this Device left behind", async () => {
    const runtime = await setup();
    const uploads = `${runtime.stateDirectory}/uploads-${ids.device}`;
    const records: string[] = [];
    const first = await push(
      runtime,
      dotenv(1),
      withStagingQuota(runtime.fetch, async (step) => {
        if (step === "finalize") records.push(...(await readdir(uploads)));
        return undefined;
      }),
    );
    expect(first.stderr).toBe("");
    expect(records).toHaveLength(1);
    expect(await readdir(uploads)).toEqual([]);

    const gone = Bun.spawn(["true"]);
    await gone.exited;
    const killed = crypto.randomUUID();
    const running = crypto.randomUUID();
    for (const [operationId, pid] of [
      [killed, gone.pid],
      [running, process.pid],
    ] as const)
      await Bun.write(
        `${uploads}/${operationId}.json`,
        JSON.stringify({ host: hostname(), pid }),
      );
    const cancelled: string[] = [];
    // The killed push holds 255 objects until its upload is cancelled.
    const full = withStagingQuota(runtime.fetch, undefined, 255);
    const free = withStagingQuota(runtime.fetch);
    const second = await push(runtime, dotenv(2), async (input, init) => {
      const request = new Request(input as never, init);
      if (request.method !== "DELETE")
        return (cancelled.length > 0 ? free : full)(request);
      cancelled.push(new URL(request.url).pathname.split("/").at(-1) ?? "");
      return new Response(null, { status: 204 });
    });
    expect(second.stderr).toBe("");
    expect(JSON.parse(second.stdout).message).toBe("Published");
    // An upload another push is still using is left alone.
    expect(cancelled).toEqual([killed]);
    expect(await readdir(uploads)).toEqual([`${running}.json`]);
  }, 60_000);

  test("publishes in smaller Revisions when an interrupted push takes half the room", async () => {
    const runtime = await setup();
    let written = "";
    const output = new Writable({
      write: (chunk, _encoding, done) => {
        written += String(chunk);
        done();
      },
    });
    const pushed = await push(
      {
        ...runtime,
        terminal: { input: new PassThrough(), output },
      } as never,
      dotenv(126),
      withStagingQuota(runtime.fetch, undefined, 128),
      [],
    );
    expect(pushed.exitCode).toBe(0);
    expect(written.replace(/[\s│]+/g, " ")).toContain(
      "published in smaller revisions",
    );
    expect(pushed.stdout).toContain("in 3 revisions");
    expect(Object.keys(await published(runtime))).toHaveLength(126);
  }, 60_000);

  test("a teammate's Revision partway stops the rest and is kept", async () => {
    const runtime = await setup();
    const theirs = `${dotenv(62, { VAR_0: "theirs" })}TEAM=1\n`;
    const interrupted = await push(
      runtime,
      dotenv(127, { VAR_0: "mine" }),
      withStagingQuota(runtime.fetch, async (step, finalized) => {
        if (step !== "begin" || finalized !== 1) return undefined;
        const teammate = await push(
          runtime,
          theirs,
          runtime.fetch,
          ["--json", "--force"],
          "teammate.env",
        );
        expect(teammate.stderr).toBe("");
        return undefined;
      }),
    );
    const diagnostic = JSON.parse(interrupted.stderr);
    expect(diagnostic).toMatchObject({ code: "stale_head", changedCount: 62 });
    expect(diagnostic.detail).toContain(
      "62 of 127 changes are published and saved. Then someone else published",
    );
    // The same file again would undo the teammate's change, so it is refused.
    const conflicting = await push(
      runtime,
      dotenv(127, { VAR_0: "mine" }),
      withStagingQuota(runtime.fetch),
    );
    expect(JSON.parse(conflicting.stderr).category).toBe("conflict");
    const kept = await published(runtime);
    expect(kept.VAR_0).toBe("theirs");
    expect(Object.keys(kept)).toHaveLength(63);
    // With their change in the file, the rest goes out.
    const finished = await push(
      runtime,
      `${dotenv(127, { VAR_0: "theirs" })}TEAM=1\n`,
      withStagingQuota(runtime.fetch),
    );
    expect(finished.stderr).toBe("");
    const all = await published(runtime);
    expect(all).toMatchObject({ VAR_0: "theirs", TEAM: "1" });
    expect(Object.keys(all)).toHaveLength(128);
  }, 60_000);
});

describe("publication baseline reconciliation", () => {
  const apiToken = "77777777-7777-4777-8777-777777777777";
  const databaseUrl = "88888888-8888-4888-8888-888888888888";

  const sealEpochGrant = async (
    bootstrap: Awaited<ReturnType<typeof createDeviceBootstrap>>,
    plaintextKey: Uint8Array,
  ): Promise<string> => {
    const publicKey = bootstrap.keyMaterial.encryptionPublicKey;
    if (!publicKey) throw new Error("Device encryption public key is missing");
    const grant = await createProjectEpochGrantBootstrap({
      serverProfileId: profile.pin.serverProfileId,
      teamId: ids.team,
      projectId: ids.project,
      projectEpoch: 1,
      senderDeviceId: ids.device,
      recipientDeviceId: ids.device,
      recipientX25519PublicKey: new Uint8Array(
        await crypto.subtle.exportKey("raw", publicKey),
      ),
      recipientEncryptionPublicKey: publicKey,
      signingPrivateKey: bootstrap.keyMaterial.signingPrivateKey,
      plaintextKey,
    });
    return Buffer.from(grant.canonicalBytes).toString("base64");
  };

  const revisionWireFor = async (
    artifacts: Awaited<ReturnType<typeof createPublicationArtifacts>>,
    parentId: string | null,
    parentHash: Uint8Array | null,
  ) => {
    const revisionObject = artifacts.stagedObjects.find(
      (object) =>
        object.objectId === artifacts.request.revision.protocolObjectId,
    );
    if (!revisionObject) throw new Error("revision object is missing");
    const parsedRevision = parseProtocolObject(revisionObject.bytes);
    const digest = await sha384(revisionObject.bytes);
    return {
      id: artifacts.request.revision.id,
      digest,
      parentId,
      parentHash,
      mutation: parsedRevision.get(35) as number,
      projectEpoch: 1n,
      authoredAtMs: BigInt(artifacts.request.revision.authoredAtMs),
      rollbackTargetId: null,
      objects: await Promise.all(
        artifacts.stagedObjects.map(async (object) => ({
          objectId: object.objectId,
          canonicalBytes: object.bytes,
          digest: await sha384(object.bytes),
        })),
      ),
    };
  };

  const scriptSyncPage = (
    runtime: Awaited<ReturnType<typeof setup>>,
    page: Parameters<typeof encodeSyncPage>[0],
  ) => {
    const fetcher: FetchFunction = async (input, init) => {
      const request = new Request(input as never, init);
      if (new URL(request.url).pathname.endsWith("/sync"))
        return new Response(encodeSyncPage(page));
      return runtime.fetch(input, init);
    };
    return fetcher;
  };

  const seededRuntime = async (
    second: Readonly<{
      readonly name: string;
      readonly value: string | null;
      readonly id: string;
      readonly hasDraftChange: boolean;
      readonly tombstone?: boolean;
    }>[],
    /** Signs the last Revision as another Device of this account. */
    peer?: Awaited<ReturnType<typeof generateSigningKeyPair>>,
    /** Changes for a third Revision; this Device then signs the second. */
    third?: typeof second,
  ) => {
    const peerId = "bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc";
    const bootstrap = await createDeviceBootstrap({
      pin: profile.pin,
      userId: ids.user,
      deviceId: ids.device,
    });
    const encryption = bootstrap.keyMaterial.encryptionPublicKey;
    if (!encryption) throw new Error("Device encryption public key is missing");
    // This Device signs its own history; its key needs no roster.
    const signing = {
      privateKey: bootstrap.keyMaterial.signingPrivateKey,
      publicKey: bootstrap.keyMaterial.signingPublicKey as CryptoKey,
    };
    const heldKey = crypto.getRandomValues(new Uint8Array(32));
    const baseContext = {
      serverProfileId: profile.pin.serverProfileId,
      teamId: ids.team,
      projectId: ids.project,
      environmentId: ids.environment,
      actorUserId: ids.user,
      actorDeviceId: ids.device,
      projectEpoch: 1,
      valueRecipientPublicKey: encryption,
      signingPrivateKey: signing.privateKey,
      sharedValueSecret: heldKey,
    };
    const first = await createPublicationArtifacts(
      [
        {
          id: apiToken,
          name: "API_TOKEN",
          description: "",
          ownership: "SHARED_VALUE",
          value: "one",
          required: true,
          hasDraftChange: true,
        },
      ],
      {
        ...baseContext,
        expectedHeadId: ids.environment,
        expectedHeadHash: new Uint8Array(48),
      },
    );
    const firstWire = await revisionWireFor(
      first,
      ids.environment,
      new Uint8Array(48),
    );
    const chainedVariables = new Map<
      string,
      {
        id: string;
        name: string;
        description: string;
        ownership: "SHARED_VALUE";
        value: string | null;
        required: true;
        hasDraftChange: boolean;
        tombstone?: boolean;
      }
    >([
      [
        apiToken,
        {
          id: apiToken,
          name: "API_TOKEN",
          description: "",
          ownership: "SHARED_VALUE",
          value: "one",
          required: true,
          hasDraftChange: false,
        },
      ],
    ]);
    const chain = async (
      changes: typeof second,
      parent: Awaited<ReturnType<typeof revisionWireFor>>,
      signer: typeof peer,
    ) => {
      for (const [id, variable] of chainedVariables)
        chainedVariables.set(id, { ...variable, hasDraftChange: false });
      for (const variable of changes)
        chainedVariables.set(variable.id, {
          id: variable.id,
          name: variable.name,
          description: "",
          ownership: "SHARED_VALUE",
          value: variable.value,
          required: true,
          hasDraftChange: variable.hasDraftChange,
          ...(variable.tombstone ? { tombstone: true } : {}),
        });
      const chained = await createPublicationArtifacts(
        [...chainedVariables.values()],
        {
          ...baseContext,
          ...(signer
            ? { actorDeviceId: peerId, signingPrivateKey: signer.privateKey }
            : {}),
          expectedHeadId: parent.id,
          expectedHeadHash: parent.digest,
          mutation: "MANIFEST_UPDATE",
        },
      );
      return revisionWireFor(chained, parent.id, parent.digest);
    };
    const secondWire = await chain(second, firstWire, third ? undefined : peer);
    const thirdWire = third ? await chain(third, secondWire, peer) : null;
    const runtime = await setup({
      bootstrap,
      signingTrustKeys: [
        bytesToHex(await rawSigningPublicKey(signing.publicKey)),
      ],
      epochGrant: await sealEpochGrant(bootstrap, heldKey),
      revisions: [firstWire],
      ...(peer
        ? {
            accountMasterKey: generateAccountMasterKey(),
            signingTrustDevices: [
              {
                signingPublicKey: bytesToHex(
                  await rawSigningPublicKey(peer.publicKey),
                ),
                deviceId: peerId,
                userId: ids.user,
                deviceActiveFromMs: 0,
                deviceActiveUntilMs: null,
                memberSinceMs: 0,
                memberUntilMs: null,
              },
            ],
          }
        : {}),
    });
    return { runtime, firstWire, secondWire, thirdWire };
  };

  test("a pulled baseline keeps a teammate's addition when pushing an unrelated edit", async () => {
    const { runtime, firstWire, secondWire } = await seededRuntime([
      {
        id: databaseUrl,
        name: "DATABASE_URL",
        value: "postgres",
        hasDraftChange: true,
      },
    ]);
    const output = `${runtime.stateDirectory}/dotenv`;
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    const baseline = await Bun.file(
      `${runtime.stateDirectory}/baselines.json`,
    ).text();
    expect(baseline).toContain(firstWire.id);
    await Bun.write(output, 'API_TOKEN="two"\n');
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        output,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        gitTrackingProbe: gitOutside,
        fetch: scriptSyncPage(runtime, {
          environmentId: ids.environment,
          trustedRevisionId: ids.environment,
          trustedRevisionHash: new Uint8Array(48),
          currentHeadId: secondWire.id,
          currentHeadHash: secondWire.digest,
          projectEpoch: 1n,
          revisions: [firstWire, secondWire],
          nextCursor: null,
        }),
      },
    );
    expect(pushed.exitCode).toBe(0);
    expect(JSON.parse(pushed.stdout)).toMatchObject({
      ok: true,
      message: "Published",
    });
    expect(pushed.stderr).not.toContain("deletion_requires_approval");
  });

  test("a push after an unconfirmed one still publishes its own changes", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/dotenv`;
    const push = (offline: boolean) =>
      run(
        [
          "push",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--from",
          input,
          "--classify",
          "ADDED=shared",
          "--no-input",
          "--json",
        ],
        {
          ...runtime,
          gitTrackingProbe: gitOutside,
          fetch: async (target, init) => {
            const request = new Request(target as never, init);
            const { pathname } = new URL(request.url);
            if (pathname.endsWith("/finalize")) {
              if (offline) throw new TypeError("connection lost");
              finalized.push(await request.clone().text());
            }
            return runtime.fetch(request);
          },
        },
      );
    const finalized: string[] = [];
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    await Bun.write(input, "API_TOKEN=two\n");
    const lost = await push(true);
    expect(JSON.parse(lost.stderr).code).toBe("publication_uncertain");
    await Bun.write(input, "API_TOKEN=two\nADDED=1\n");
    const pushed = await push(false);
    expect(pushed.stderr).toBe("");
    // The earlier publication is settled first, then this one goes out.
    expect(JSON.parse(pushed.stdout)).toMatchObject({ message: "Published" });
    expect(new Set(finalized).size).toBe(2);
    const unchanged = await push(false);
    expect(JSON.parse(unchanged.stdout).message).toContain("up to date");
  });

  test("a push after an unconfirmed first part publishes the rest of the file", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/dotenv`;
    const lines = (count: number) =>
      Array.from({ length: count }, (_, index) => `PART_${index}=${index}\n`);
    const command = (...args: string[]) => [
      ...args,
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--no-input",
      "--json",
    ];
    const push = (offline: boolean) =>
      run(
        command(
          "push",
          "--from",
          input,
          ...lines(140).flatMap((_, index) => [
            "--classify",
            `PART_${index}=shared`,
          ]),
        ),
        {
          ...runtime,
          gitTrackingProbe: gitOutside,
          fetch: async (target, init) => {
            const request = new Request(target as never, init);
            const lost = new URL(request.url).pathname.endsWith("/finalize");
            if (offline && lost) throw new TypeError("connection lost");
            return runtime.fetch(request);
          },
        },
      );
    const pulled = await run(command("pull", "--output", input), {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(pulled.exitCode).toBe(0);
    const kept = await Bun.file(input).text();
    // The journal now holds the first 62 of the file's 140 additions.
    await Bun.write(input, [kept, ...lines(62)].join(""));
    expect(JSON.parse((await push(true)).stderr).code).toBe(
      "publication_uncertain",
    );
    await Bun.write(input, [kept, ...lines(140)].join(""));
    const pushed = await push(false);
    expect(pushed.stderr).toBe("");
    // 78 additions, each a definition and a Value.
    expect(JSON.parse(pushed.stdout)).toMatchObject({
      message: "Published",
      lanes: 156,
    });
  }, 60_000);

  test("a same-value conflict under --no-input leaves the file and baseline untouched", async () => {
    const { runtime, firstWire, secondWire } = await seededRuntime([
      {
        id: apiToken,
        name: "API_TOKEN",
        value: "three",
        hasDraftChange: true,
      },
    ]);
    const output = `${runtime.stateDirectory}/dotenv`;
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    await Bun.write(output, 'API_TOKEN="two"\n');
    const baselineBefore = await Bun.file(
      `${runtime.stateDirectory}/baselines.json`,
    ).text();
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        output,
        "--no-input",
        "--json",
      ],
      {
        ...runtime,
        gitTrackingProbe: gitOutside,
        fetch: scriptSyncPage(runtime, {
          environmentId: ids.environment,
          trustedRevisionId: ids.environment,
          trustedRevisionHash: new Uint8Array(48),
          currentHeadId: secondWire.id,
          currentHeadHash: secondWire.digest,
          projectEpoch: 1n,
          revisions: [firstWire, secondWire],
          nextCursor: null,
        }),
      },
    );
    expect(pushed.exitCode).toBe(4);
    expect(JSON.parse(pushed.stderr)).toMatchObject({
      ok: false,
      category: "conflict",
      code: "variable_conflict",
      variableNames: "API_TOKEN",
    });
    expect(await Bun.file(output).text()).toBe('API_TOKEN="two"\n');
    expect(
      await Bun.file(`${runtime.stateDirectory}/baselines.json`).text(),
    ).toBe(baselineBefore);
    expect(pushed.stderr).not.toContain("two");
    expect(pushed.stderr).not.toContain("three");
  });

  const token = (value: string | null) => ({
    id: apiToken,
    name: "API_TOKEN",
    value,
    hasDraftChange: true,
    ...(value === null ? { tombstone: true } : {}),
  });

  // Pushes a file from a baseline before the last Revisions. A first push
  // records an empty Environment as the baseline, so the names it added are
  // in no baseline when the file is pushed again; a pull records a Revision.
  const pushAgain = async (
    source: string,
    history: Readonly<{
      readonly second: string | null;
      readonly third?: string | null;
      readonly teammate: boolean;
    }>,
    baseline: "empty" | "first" | "head" = "empty",
    answers?: (question: string) => string,
  ) => {
    const { runtime, firstWire, secondWire, thirdWire } = await seededRuntime(
      [token(history.second)],
      history.teammate ? await generateSigningKeyPair() : undefined,
      history.third === undefined ? undefined : [token(history.third)],
    );
    const head = thirdWire ?? secondWire;
    const input = `${runtime.stateDirectory}/first.env`;
    const anchor = baseline === "first" ? firstWire : head;
    await writePublicationBaseline(runtime.stateDirectory, {
      environmentId: ids.environment,
      inputPath: input,
      revisionId: baseline === "empty" ? ids.environment : anchor.id,
      headHash:
        baseline === "empty" ? "0".repeat(96) : bytesToHex(anchor.digest),
    });
    await Bun.write(input, source);
    let finalized = 0;
    const scripted = scriptSyncPage(runtime, {
      environmentId: ids.environment,
      trustedRevisionId: ids.environment,
      trustedRevisionHash: new Uint8Array(48),
      currentHeadId: head.id,
      currentHeadHash: head.digest,
      projectEpoch: 1n,
      revisions: [firstWire, secondWire, ...(thirdWire ? [thirdWire] : [])],
      nextCursor: null,
    });
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--classify",
        "API_TOKEN=shared",
        "--classify",
        "ADDED=shared",
        ...(answers ? [] : ["--no-input"]),
        "--json",
      ],
      {
        ...runtime,
        gitTrackingProbe: gitOutside,
        ...(answers
          ? { prompt: async (question: string) => answers(question) }
          : {}),
        fetch: async (target, init) => {
          const request = new Request(target as never, init);
          if (new URL(request.url).pathname.endsWith("/finalize"))
            finalized += 1;
          return scripted(target, init);
        },
      },
    );
    return { pushed, finalized };
  };

  for (const { made, history, baseline } of [
    { made: "a deletion", history: { second: null }, baseline: "empty" },
    {
      made: "a change back to the pulled Value",
      history: { second: "mine", third: "one" },
      baseline: "first",
    },
  ] as const)
    test(`pushing a file again doesn't undo ${made} made elsewhere`, async () => {
      const { pushed, finalized } = await pushAgain(
        "API_TOKEN=mine\nADDED=1\n",
        { ...history, teammate: true },
        baseline,
      );
      expect(finalized).toBe(0);
      const diagnostic = JSON.parse(pushed.stderr);
      expect(diagnostic.code).toBe("variable_conflict");
      expect(String(diagnostic.detail)).toContain("API_TOKEN");
    });

  for (const { choice, lanes } of [
    { choice: "local", lanes: 4 },
    { choice: "remote", lanes: 2 },
  ])
    test(`keeping the ${choice} side of a deletion made elsewhere publishes that choice`, async () => {
      const { pushed, finalized } = await pushAgain(
        "API_TOKEN=mine\nADDED=1\n",
        { second: null, teammate: true },
        "empty",
        (question) => (question.includes("API_TOKEN") ? choice : "y"),
      );
      expect(finalized).toBe(1);
      // ADDED is new either way; API_TOKEN comes back only when asked for.
      expect(JSON.parse(pushed.stdout)).toMatchObject({ lanes });
    });

  for (const { name, history } of [
    { name: "restores a Value", history: { second: "mine", third: "one" } },
    { name: "adds a deleted name", history: { second: "mine", third: null } },
  ] as const)
    test(`a file pulled after a teammate's change ${name} on purpose`, async () => {
      const { pushed, finalized } = await pushAgain(
        "API_TOKEN=mine\n",
        { ...history, teammate: true },
        "head",
      );
      expect(pushed.stderr).toBe("");
      expect(finalized).toBe(1);
    });

  for (const baseline of ["empty", "first"] as const)
    test(`pushing an unchanged file again has nothing to publish (${baseline} baseline)`, async () => {
      const { pushed, finalized } = await pushAgain(
        "API_TOKEN=mine\n",
        { second: "mine", teammate: false },
        baseline,
      );
      expect(pushed.stderr).toBe("");
      expect(JSON.parse(pushed.stdout).message).toContain("up to date");
      expect(finalized).toBe(0);
    });

  test("pushing a file again doesn't undo a change made elsewhere since the first push", async () => {
    const { pushed, finalized } = await pushAgain("API_TOKEN=one\nADDED=1\n", {
      second: "newer",
      teammate: true,
    });
    expect(finalized).toBe(0);
    const diagnostic = JSON.parse(pushed.stderr);
    expect(diagnostic.category).toBe("conflict");
    expect(String(diagnostic.detail)).toContain("API_TOKEN");
  });

  test("pushing a file again publishes this Device's own later edit", async () => {
    const { pushed, finalized } = await pushAgain("API_TOKEN=edited\n", {
      second: "newer",
      teammate: false,
    });
    expect(pushed.stderr).toBe("");
    expect(finalized).toBe(1);
  });

  test("a push after an unconfirmed one still publishes its own changes", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/dotenv`;
    const push = (offline: boolean) =>
      run(
        [
          "push",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--from",
          input,
          "--classify",
          "ADDED=shared",
          "--no-input",
          "--json",
        ],
        {
          ...runtime,
          gitTrackingProbe: gitOutside,
          fetch: async (target, init) => {
            const request = new Request(target as never, init);
            const { pathname } = new URL(request.url);
            if (pathname.endsWith("/finalize")) {
              if (offline) throw new TypeError("connection lost");
              finalized.push(await request.clone().text());
            }
            return runtime.fetch(request);
          },
        },
      );
    const finalized: string[] = [];
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    await Bun.write(input, "API_TOKEN=two\n");
    const lost = await push(true);
    expect(JSON.parse(lost.stderr).code).toBe("publication_uncertain");
    await Bun.write(input, "API_TOKEN=two\nADDED=1\n");
    const pushed = await push(false);
    expect(pushed.stderr).toBe("");
    // The earlier publication is settled first, then this one goes out.
    expect(JSON.parse(pushed.stdout)).toMatchObject({ message: "Published" });
    expect(new Set(finalized).size).toBe(2);
    const unchanged = await push(false);
    expect(JSON.parse(unchanged.stdout).message).toContain("up to date");
  });

  // A later Revision the sync never serves; only the first one is live.
  const unrelatedLater = [
    {
      id: databaseUrl,
      name: "DATABASE_URL",
      value: "postgres",
      hasDraftChange: true,
    },
  ];

  const pullThenPush = async (
    second: Parameters<typeof seededRuntime>[0],
    edited: string,
    extra: readonly string[] = [],
  ) => {
    const { runtime, firstWire, secondWire } = await seededRuntime(second);
    const output = `${runtime.stateDirectory}/dotenv`;
    const pulled = await run(
      [
        "pull",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--output",
        output,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pulled.exitCode).toBe(0);
    await Bun.write(output, edited);
    let finalized = 0;
    const scripted = scriptSyncPage(runtime, {
      environmentId: ids.environment,
      trustedRevisionId: ids.environment,
      trustedRevisionHash: new Uint8Array(48),
      currentHeadId: secondWire.id,
      currentHeadHash: secondWire.digest,
      projectEpoch: 1n,
      revisions: [firstWire, secondWire],
      nextCursor: null,
    });
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        output,
        "--no-input",
        "--json",
        ...extra,
      ],
      {
        ...runtime,
        gitTrackingProbe: gitOutside,
        fetch: async (input, init) => {
          const request = new Request(input as never, init);
          if (new URL(request.url).pathname.endsWith("/finalize"))
            finalized += 1;
          return scripted(input, init);
        },
      },
    );
    return { pushed, output, finalized: () => finalized };
  };

  test("an unchanged local line does not resurrect a teammate's deletion", async () => {
    const { pushed, finalized } = await pullThenPush(
      [
        {
          id: apiToken,
          name: "API_TOKEN",
          value: null,
          tombstone: true,
          hasDraftChange: true,
        },
      ],
      "API_TOKEN='one'\n",
    );
    expect(pushed.exitCode).toBe(0);
    expect(JSON.parse(pushed.stdout)).toMatchObject({
      ok: true,
      message: "up to date, nothing to publish",
    });
    expect(finalized()).toBe(0);
  });

  test("an edited local line meeting a teammate's deletion is a conflict", async () => {
    const { pushed, output, finalized } = await pullThenPush(
      [
        {
          id: apiToken,
          name: "API_TOKEN",
          value: null,
          tombstone: true,
          hasDraftChange: true,
        },
      ],
      "API_TOKEN='edited'\n",
    );
    expect(pushed.exitCode).toBe(4);
    expect(JSON.parse(pushed.stderr)).toMatchObject({
      code: "variable_conflict",
      variableNames: "API_TOKEN",
    });
    expect(finalized()).toBe(0);
    expect(await Bun.file(output).text()).toBe("API_TOKEN='edited'\n");
  });

  test("a stale local line does not overwrite a Variable a teammate re-added", async () => {
    const { pushed, finalized } = await pullThenPush(
      [
        {
          id: apiToken,
          name: "API_TOKEN",
          value: null,
          tombstone: true,
          hasDraftChange: true,
        },
        {
          id: databaseUrl,
          name: "API_TOKEN",
          value: "new",
          hasDraftChange: true,
        },
      ],
      "API_TOKEN='one'\n",
    );
    expect(pushed.exitCode).toBe(0);
    expect(JSON.parse(pushed.stdout)).toMatchObject({
      message: "up to date, nothing to publish",
    });
    expect(finalized()).toBe(0);
  });

  test("an edited local line meeting a re-added Variable is a conflict", async () => {
    const { pushed, finalized } = await pullThenPush(
      [
        {
          id: apiToken,
          name: "API_TOKEN",
          value: null,
          tombstone: true,
          hasDraftChange: true,
        },
        {
          id: databaseUrl,
          name: "API_TOKEN",
          value: "new",
          hasDraftChange: true,
        },
      ],
      "API_TOKEN='mine'\n",
    );
    expect(pushed.exitCode).toBe(4);
    expect(JSON.parse(pushed.stderr)).toMatchObject({
      code: "variable_conflict",
    });
    expect(finalized()).toBe(0);
  });

  test("a push with no recorded baseline will not replace existing Values under --no-input", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/fresh.env`;
    await Bun.write(input, "API_TOKEN=stale\n");
    const pushArguments = [
      "push",
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--from",
      input,
      "--no-input",
      "--json",
    ];
    const refused = await run(pushArguments, {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(refused.exitCode).toBe(4);
    const diagnostic = JSON.parse(refused.stderr);
    expect(diagnostic).toMatchObject({
      category: "conflict",
      code: "baseline_unverifiable",
      changedCount: 1,
    });
    expect(String(diagnostic.detail)).toContain("dotrelay pull");
    expect(String(diagnostic.detail)).toContain("--force");
    expect(refused.stderr).not.toContain("stale");
    // A re-run is still refused: the persisted fallback anchor does not
    // pass for a pulled baseline.
    const again = await run(pushArguments, {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(again.exitCode).toBe(4);
    const forced = await run([...pushArguments, "--force"], {
      ...runtime,
      gitTrackingProbe: gitOutside,
    });
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({
      message: "Published",
      warnings: [expect.stringContaining("dotrelay pull first")],
    });
  });

  test("a push with no recorded baseline shows a notice before the review", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/fresh.env`;
    await Bun.write(input, "API_TOKEN=one\n");
    const terminalOutput = new PassThrough();
    const rendered: string[] = [];
    terminalOutput.on("data", (chunk) => {
      rendered.push(chunk.toString("utf8"));
    });
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
      ],
      {
        ...runtime,
        gitTrackingProbe: gitOutside,
        terminal: { input: new PassThrough(), output: terminalOutput },
      },
    );
    expect(pushed.exitCode).toBe(0);
    expect(rendered.join("")).toContain(
      "This machine has no record of pulling",
    );
    expect(rendered.join("")).toContain("dotrelay pull first");
  });

  test("a first push to an empty environment has no stale-file notice", async () => {
    const runtime = await setup();
    const contextPath = `${runtime.stateDirectory}/context.json`;
    await Bun.write(
      contextPath,
      JSON.stringify({
        serverProfileId: profile.pin.serverProfileId,
        projectId: ids.project,
      }),
    );
    const input = `${runtime.stateDirectory}/first.env`;
    await Bun.write(input, "DATABASE_URL=postgres://secret\n");
    const terminalOutput = new PassThrough();
    const rendered: string[] = [];
    terminalOutput.on("data", (chunk) => {
      rendered.push(chunk.toString("utf8"));
    });
    const result = await run(
      [
        "init",
        "development",
        "--profile",
        "relay",
        "--from",
        input,
        "--classify",
        "DATABASE_URL=shared",
        "--no-input",
      ],
      {
        ...runtime,
        worktreeConfig: contextPath,
        terminal: { input: new PassThrough(), output: terminalOutput },
      },
    );
    expect(result.exitCode).toBe(0);
    // Nothing on the server could be newer than the file.
    expect(rendered.join("")).not.toContain("no record of pulling");
    // The closing line says how much was published.
    expect(result.stdout).toContain("Published 1 change");
  });

  test("push warns when the dotenv file is tracked by Git", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/tracked.env`;
    await Bun.write(input, "API_TOKEN=one\n");
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitTracked },
    );
    expect(pushed.exitCode).toBe(0);
    expect(JSON.parse(pushed.stdout).warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${input} is tracked by Git`),
      ]),
    );
  });

  test("push names a missing input file and how to point at another", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/missing.env`;
    const pushed = await run(
      [
        "push",
        "--profile",
        "relay",
        "--environment",
        ids.environment,
        "--from",
        input,
        "--no-input",
        "--json",
      ],
      { ...runtime, gitTrackingProbe: gitOutside },
    );
    expect(pushed.exitCode).not.toBe(0);
    const diagnostic = JSON.parse(pushed.stderr);
    expect(diagnostic.code).toBe("input_read_failed");
    expect(String(diagnostic.detail)).toContain(input);
    expect(String(diagnostic.detail)).toContain("--from");
  });

  test("push refuses a file that isn't UTF-8 instead of guessing at Values", async () => {
    const { runtime } = await seededRuntime(unrelatedLater);
    const input = `${runtime.stateDirectory}/encoded.env`;
    for (const [bytes, encoding] of [
      // What PowerShell 5.1 writes for `"A=1" > .env`.
      [
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from("A=1\r\n", "utf16le"),
        ]),
        "UTF-16",
      ],
      [Buffer.from("PASSWORD=caf\xe9!\n", "latin1"), "UTF-8"],
    ] as const) {
      await Bun.write(input, bytes);
      const pushed = await run(
        [
          "push",
          "--profile",
          "relay",
          "--environment",
          ids.environment,
          "--from",
          input,
          "--no-input",
          "--force",
          "--json",
        ],
        { ...runtime, gitTrackingProbe: gitOutside },
      );
      expect(pushed.exitCode).not.toBe(0);
      const diagnostic = JSON.parse(pushed.stderr);
      expect(diagnostic.code).toBe("input_not_utf8");
      expect(String(diagnostic.detail)).toContain(input);
      expect(String(diagnostic.detail)).toContain(encoding);
      expect(pushed.stderr).not.toContain("caf");
    }
  });

  test("pull --force keeps unpushed local edits unless --discard-local is given", async () => {
    const { runtime, firstWire, secondWire } = await seededRuntime([
      {
        id: apiToken,
        name: "API_TOKEN",
        value: "three",
        hasDraftChange: true,
      },
    ]);
    const output = `${runtime.stateDirectory}/dotenv`;
    const pullArguments = [
      "pull",
      "--profile",
      "relay",
      "--environment",
      ids.environment,
      "--output",
      output,
      "--no-input",
      "--json",
    ];
    expect(
      (await run(pullArguments, { ...runtime, gitTrackingProbe: gitOutside }))
        .exitCode,
    ).toBe(0);
    const later = {
      ...runtime,
      gitTrackingProbe: gitOutside,
      fetch: scriptSyncPage(runtime, {
        environmentId: ids.environment,
        trustedRevisionId: ids.environment,
        trustedRevisionHash: new Uint8Array(48),
        currentHeadId: secondWire.id,
        currentHeadHash: secondWire.digest,
        projectEpoch: 1n,
        revisions: [firstWire, secondWire],
        nextCursor: null,
      }),
    };
    // A stale copy of the pulled Value is caught up without ceremony.
    const caughtUp = await run([...pullArguments, "--force"], later);
    expect(caughtUp.exitCode).toBe(0);
    expect(await Bun.file(output).text()).toBe("API_TOKEN='three'\n");
    // An edit no Revision ever held is not.
    await Bun.write(output, "API_TOKEN=mine\n");
    const refused = await run([...pullArguments, "--force"], later);
    expect(refused.exitCode).toBe(4);
    expect(JSON.parse(refused.stderr)).toMatchObject({
      code: "output_conflict",
      variableNames: "API_TOKEN",
    });
    expect(refused.stderr).not.toContain("mine");
    expect(await Bun.file(output).text()).toBe("API_TOKEN=mine\n");
    const discarded = await run(
      [...pullArguments, "--force", "--discard-local"],
      later,
    );
    expect(discarded.exitCode).toBe(0);
    expect(await Bun.file(output).text()).toBe("API_TOKEN='three'\n");
    expect(await Bun.file(`${output}.previous`).text()).toBe(
      "API_TOKEN=mine\n",
    );
  });
});
