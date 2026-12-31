import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  canonicalEncode,
  type CborValue,
  encodeProtocolObject,
  encodeSyncPage,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  parseProtocolObject,
  protocolObjectFromFields,
  uuidToBytes,
} from "@dotrelay/contracts";
import {
  createPublicationArtifacts,
  type PublicationVariable,
} from "@dotrelay/client";
import { Client } from "pg";
import type {
  DatabaseClient,
  OperationInput,
  ProtocolObjectInput,
  RevisionPublicationInput,
} from "..";
import {
  AccountDeletedError,
  AccountDeletionConfirmationError,
  AccountLifecycleRepository,
  AdministrationDisclosureRepository,
  AdministrationRepository,
  COMMAND_STAGE_OBJECT_ID,
  createDatabaseClient,
  DeviceRepository,
  EnvironmentRepository,
  GenesisExistsError,
  GrantRepository,
  InvitationNotPendingError,
  loadTeamMembershipWindows,
  MAX_PENDING_INVITATIONS_PER_TEAM,
  MembershipAdministrationRepository,
  MembershipNotActiveError,
  MembershipRepository,
  OperationConflictError,
  OwnerTransferRequiredError,
  PendingInvitationLimitError,
  ProjectRotationObligationRepository,
  RetentionRepository,
  RevisionAuthoredAtError,
  OperationRepository,
  ProjectRepository,
  ProtocolObjectRepository,
  mutationToWire,
  PublicationRepository,
  SecurityRequestLogRepository,
  StagedObjectRepository,
  StagingQuotaExceededError,
  StaleHeadError,
  SyncRepository,
  sha384Digest,
  resolveDotRelayUser,
  TEAM_PURGE_AFTER_MS,
  TeamDeletionConfirmationError,
  TeamLifecycleRepository,
} from "..";

const integrationDescribe = process.env.DATABASE_URL ? describe : describe.skip;
const INTEGRATION_HOOK_TIMEOUT_MS = 30_000;
const sourceDatabaseUrl = process.env.DATABASE_URL;
const testDatabaseName = `dotrelay_repository_${crypto
  .randomUUID()
  .replaceAll("-", "")}`;
const testDatabaseUrl = sourceDatabaseUrl
  ? new URL(sourceDatabaseUrl)
  : undefined;
if (testDatabaseUrl) {
  testDatabaseUrl.pathname = `/${testDatabaseName}`;
}
const adminDatabaseUrl = sourceDatabaseUrl
  ? new URL(sourceDatabaseUrl)
  : undefined;
if (adminDatabaseUrl) {
  adminDatabaseUrl.pathname = "/postgres";
}
let database: DatabaseClient;
const textEncoder = new TextEncoder();
let protocolSequence = 1;
const databasePackage = fileURLToPath(new URL("../..", import.meta.url));
const quoteIdentifier = (value: string): string =>
  `"${value.replaceAll('"', '""')}"`;

const runMigrations = async () => {
  if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
  const subprocess = Bun.spawn(
    ["bun", "x", "prisma", "migrate", "deploy", "--config", "prisma.config.ts"],
    {
      cwd: databasePackage,
      env: { ...process.env, DATABASE_URL: testDatabaseUrl.toString() },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`migration failed: ${stdout}\n${stderr}`);
};

const createOperationInput = async <Kind extends OperationInput["kind"]>(
  actorUserId: string,
  label: string,
  kind: Kind = "ADMINISTRATION" as Kind,
) => {
  const commandBytes = textEncoder.encode(label);
  return {
    id: crypto.randomUUID(),
    actorUserId,
    kind,
    commandBytes,
    commandDigest: await sha384Digest(commandBytes),
  } as const;
};

const createProtocolObjectInput = async (
  kind: number,
  projectId: string,
  environmentId: string,
): Promise<ProtocolObjectInput> => {
  const sequence = protocolSequence++;
  const canonicalBytes = new Uint8Array([
    0xa1,
    0x00,
    ...(sequence < 24
      ? [sequence]
      : sequence < 256
        ? [0x18, sequence]
        : [0x19, sequence >> 8, sequence & 0xff]),
  ]);
  return {
    id: crypto.randomUUID(),
    suite: "dotrelay-e2ee-v3-classical-webcrypto",
    formatVersion: 3,
    kind,
    canonicalBytes,
    digest: await sha384Digest(canonicalBytes),
    projectId,
    environmentId,
  };
};

// Encodes a registry-valid signed protocol object: field 3 carries the
// canonical unsigned body and field 4 a 64-byte signature placeholder, the
// same envelope shape the client signs (the server never re-verifies the
// Ed25519 signature on the write path).
const signedProtocolBytes = (
  kind: number,
  fields: ReadonlyMap<number, CborValue>,
): Uint8Array => {
  const body = protocolObjectFromFields(kind, fields);
  const signed = new Map<number, CborValue>(fields);
  signed.set(3, canonicalEncode(body));
  signed.set(4, new Uint8Array(64));
  return encodeProtocolObject(protocolObjectFromFields(kind, signed));
};

// Re-encodes a signed revision with a few fields replaced (keeping the
// registry-valid envelope), so tests can publish a revision that commits to
// a manifest different from the one the client paired with it.
const rebuiltRevisionBytes = (
  baseBytes: Uint8Array,
  overrides: ReadonlyMap<number, CborValue>,
): Uint8Array => {
  const fields = new Map<number, CborValue>();
  for (const [field, value] of parseProtocolObject(baseBytes)) {
    if (field === 0 || field === 1 || field === 2 || field === 3 || field === 4)
      continue;
    fields.set(field, value);
  }
  for (const [field, value] of overrides) fields.set(field, value);
  return signedProtocolBytes(16, fields);
};

const manifestBindingVariable = (name: string): PublicationVariable =>
  Object.freeze({
    id: crypto.randomUUID(),
    name,
    description: "manifest binding fixture variable",
    ownership: "SHARED_VALUE",
    value: `value-for-${name}`,
    required: true,
    hasDraftChange: true,
  });

// Maps real client publication artifact sets onto a persistence input, the
// same way the API maps staged objects for the finalize route. The revision
// comes from baseArtifacts; the descriptor and lanes/commitments may be
// sourced from different artifact sets, which is exactly the mismatch the
// write path must now reject. Every input begins its own operation and
// stages exactly the objects the publication will promote.
const publicationFromArtifacts = async (
  baseArtifacts: Awaited<ReturnType<typeof createPublicationArtifacts>>,
  input: {
    readonly actorUserId: string;
    readonly actorDeviceId: string;
    readonly projectId: string;
    readonly environmentId: string;
    readonly revisionBytes?: Uint8Array;
    readonly descriptorSource?: Awaited<
      ReturnType<typeof createPublicationArtifacts>
    >;
    readonly lanesSource?: Awaited<
      ReturnType<typeof createPublicationArtifacts>
    >;
  },
): Promise<RevisionPublicationInput> => {
  const request = baseArtifacts.request;
  const descriptorArtifacts = input.descriptorSource ?? baseArtifacts;
  const lanesArtifacts = input.lanesSource ?? baseArtifacts;
  const revisionBytes = input.revisionBytes ?? baseArtifacts.commandBytes;
  const descriptorStaged = descriptorArtifacts.stagedObjects.find(
    (object) =>
      object.objectId ===
      descriptorArtifacts.request.descriptor.protocolObjectId,
  );
  if (!descriptorStaged) throw new Error("descriptor object is not staged");
  const laneBytesById = new Map<string, Uint8Array>();
  for (const object of lanesArtifacts.stagedObjects)
    laneBytesById.set(object.objectId, object.bytes);
  const buildObject = async (
    objectId: string,
    kind: number,
    bytes: Uint8Array,
  ): Promise<ProtocolObjectInput> => ({
    id: objectId,
    suite: "dotrelay-e2ee-v3-classical-webcrypto",
    formatVersion: 3,
    kind,
    canonicalBytes: bytes,
    digest: await sha384Digest(bytes),
    projectId: input.projectId,
    environmentId: input.environmentId,
  });
  const laneRequests = lanesArtifacts.request.lanes;
  const revisionObject = await buildObject(
    request.revision.protocolObjectId,
    16,
    revisionBytes,
  );
  const descriptorObject = await buildObject(
    descriptorArtifacts.request.descriptor.protocolObjectId,
    15,
    descriptorStaged.bytes,
  );
  const lanes = await Promise.all(
    laneRequests.map(async (lane) => {
      const bytes = laneBytesById.get(lane.protocolObjectId);
      if (!bytes)
        throw new Error(`staged lane object ${lane.protocolObjectId} missing`);
      return {
        lane: {
          id: lane.id,
          protocolObjectId: lane.protocolObjectId,
          projectId: input.projectId,
          environmentId: input.environmentId,
          scope: lane.scope,
          ...(lane.ownerUserId ? { ownerUserId: lane.ownerUserId } : {}),
          ...(lane.originalProviderUserId
            ? { originalProviderUserId: lane.originalProviderUserId }
            : {}),
          projectEpoch: BigInt(lane.projectEpoch),
          ...(lane.valueGeneration !== undefined
            ? { valueGeneration: BigInt(lane.valueGeneration) }
            : {}),
          plaintextLength: lane.plaintextLength,
          ciphertextLength: lane.ciphertextLength,
          ciphertextHash: lane.ciphertextHash,
        },
        protocolObject: await buildObject(lane.protocolObjectId, 13, bytes),
      };
    }),
  );
  const operationKind =
    request.revision.mutation === "ROLLBACK"
      ? ("ROLLBACK" as const)
      : ("REVISION_PUBLICATION" as const);
  // Operations are unique per (actor, command digest), so each scenario
  // carries a distinct nonce-prefixed command around the same revision
  // bytes, the way separate client operations would.
  const commandNonce = uuidToBytes(crypto.randomUUID());
  const commandBytes = new Uint8Array(
    commandNonce.length + revisionBytes.length,
  );
  commandBytes.set(commandNonce);
  commandBytes.set(revisionBytes, commandNonce.length);
  const operation = {
    id: crypto.randomUUID(),
    actorUserId: input.actorUserId,
    actorDeviceId: input.actorDeviceId,
    kind: operationKind,
    commandBytes,
    commandDigest: await sha384Digest(commandBytes),
  };
  await new OperationRepository().begin(database, operation);
  const staging = new StagedObjectRepository();
  for (const object of [
    { objectId: revisionObject.id, bytes: revisionObject.canonicalBytes },
    {
      objectId: descriptorObject.id,
      bytes: descriptorObject.canonicalBytes,
    },
    ...lanes.map(({ protocolObject }) => ({
      objectId: protocolObject.id,
      bytes: protocolObject.canonicalBytes,
    })),
  ]) {
    const createdAt = new Date();
    await staging.put(database, {
      operationId: operation.id,
      objectId: object.objectId,
      actorDeviceId: input.actorDeviceId,
      canonicalBytes: object.bytes,
      digest: await sha384Digest(object.bytes),
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 60_000),
    });
  }
  return {
    operation,
    environmentId: input.environmentId,
    expectedHeadId: request.expectedHeadId,
    revision: {
      id: request.revision.id,
      protocolObjectId: request.revision.protocolObjectId,
      ...(request.revision.parentHash
        ? { parentHash: request.revision.parentHash }
        : {}),
      projectEpoch: BigInt(request.revision.projectEpoch),
      mutation: request.revision.mutation,
      authoredAtMs: BigInt(request.revision.authoredAtMs),
      ...(request.revision.rollbackTargetId
        ? { rollbackTargetId: request.revision.rollbackTargetId }
        : {}),
    },
    revisionObject,
    descriptor: {
      protocolObject: descriptorObject,
      schemaVersion: descriptorArtifacts.request.descriptor.schemaVersion,
      descriptorHash: descriptorArtifacts.request.descriptor.descriptorHash,
      laneCount: descriptorArtifacts.request.descriptor.laneCount,
    },
    lanes,
    commitments: lanesArtifacts.request.commitments.map((commitment) => ({
      ordinal: commitment.ordinal,
      laneObjectId: commitment.laneObjectId,
      objectHash: commitment.objectHash,
      projectEpoch: BigInt(commitment.projectEpoch),
      scope: commitment.scope,
      ...(commitment.valueGeneration !== undefined
        ? { valueGeneration: BigInt(commitment.valueGeneration) }
        : {}),
      ...(commitment.ownerUserId
        ? { ownerUserId: commitment.ownerUserId }
        : {}),
      ...(commitment.originalProviderUserId
        ? { originalProviderUserId: commitment.originalProviderUserId }
        : {}),
      ciphertextLength: commitment.ciphertextLength,
    })),
    audit: {
      kind:
        request.revision.mutation === "ROLLBACK"
          ? ("ROLLBACK_PUBLISHED" as const)
          : ("REVISION_PUBLISHED" as const),
      entityKind: "ENVIRONMENT",
      entityId: input.environmentId,
    },
  };
};

const preparePublication = async (input: {
  readonly actorUserId: string;
  readonly actorDeviceId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly expectedHeadId: string | null;
  readonly parentHash?: Uint8Array;
  readonly mutation: "GENESIS" | "MANIFEST_UPDATE" | "ROLLBACK";
  readonly rollbackTargetId?: string;
  readonly label: string;
  readonly authoredAtMs?: number;
}): Promise<RevisionPublicationInput> => {
  const operationKind =
    input.mutation === "ROLLBACK" ? "ROLLBACK" : "REVISION_PUBLICATION";
  const operation = {
    ...(await createOperationInput(
      input.actorUserId,
      input.label,
      operationKind,
    )),
    actorDeviceId: input.actorDeviceId,
  };
  const revisionId = crypto.randomUUID();
  const profileId = crypto.randomUUID();
  const teamId = crypto.randomUUID();
  const authoredAtMs = input.authoredAtMs ?? Date.now();
  const descriptorBytes = signedProtocolBytes(
    15,
    new Map<number, CborValue>([
      [8, uuidToBytes(profileId)],
      [11, uuidToBytes(teamId)],
      [13, uuidToBytes(input.projectId)],
      [14, uuidToBytes(input.environmentId)],
      [16, uuidToBytes(revisionId)],
      [30, 1],
      [50, 1],
      [53, []],
    ]),
  );
  const descriptorDigest = await sha384Digest(descriptorBytes);
  const revisionFields = new Map<number, CborValue>([
    [8, uuidToBytes(profileId)],
    [11, uuidToBytes(teamId)],
    [13, uuidToBytes(input.projectId)],
    [14, uuidToBytes(input.environmentId)],
    [16, uuidToBytes(revisionId)],
    [17, uuidToBytes(crypto.randomUUID())],
    [
      19,
      input.expectedHeadId
        ? uuidToBytes(input.expectedHeadId)
        : uuidToBytes(input.environmentId),
    ],
    [20, input.parentHash ?? new Uint8Array(48)],
    [22, uuidToBytes(input.actorUserId)],
    [23, uuidToBytes(input.actorDeviceId)],
    [30, 1],
    [34, authoredAtMs],
    [
      35,
      input.mutation === "GENESIS" ? 1 : input.mutation === "ROLLBACK" ? 3 : 2,
    ],
    [50, 1],
    [51, descriptorBytes],
    [52, descriptorDigest],
    [53, []],
    [54, []],
  ]);
  if (input.mutation === "ROLLBACK") {
    revisionFields.set(
      21,
      uuidToBytes(input.rollbackTargetId ?? input.environmentId),
    );
    revisionFields.set(68, [uuidToBytes(crypto.randomUUID())]);
  }
  const revisionBytes = signedProtocolBytes(16, revisionFields);
  const revisionObject: ProtocolObjectInput = {
    id: crypto.randomUUID(),
    suite: "dotrelay-e2ee-v3-classical-webcrypto",
    formatVersion: 3,
    kind: 16,
    canonicalBytes: revisionBytes,
    digest: await sha384Digest(revisionBytes),
    projectId: input.projectId,
    environmentId: input.environmentId,
  };
  const descriptorObject: ProtocolObjectInput = {
    id: crypto.randomUUID(),
    suite: "dotrelay-e2ee-v3-classical-webcrypto",
    formatVersion: 3,
    kind: 15,
    canonicalBytes: descriptorBytes,
    digest: descriptorDigest,
    projectId: input.projectId,
    environmentId: input.environmentId,
  };
  const operations = new OperationRepository();
  const staging = new StagedObjectRepository();
  await operations.begin(database, operation);
  for (const protocolObject of [revisionObject, descriptorObject]) {
    const createdAt = new Date();
    await staging.put(database, {
      operationId: operation.id,
      objectId: protocolObject.id,
      actorDeviceId: input.actorDeviceId,
      canonicalBytes: protocolObject.canonicalBytes,
      digest: protocolObject.digest,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 60_000),
    });
  }
  return {
    operation,
    environmentId: input.environmentId,
    expectedHeadId: input.expectedHeadId,
    revision: {
      id: revisionId,
      protocolObjectId: revisionObject.id,
      ...(input.parentHash ? { parentHash: input.parentHash } : {}),
      projectEpoch: 1n,
      mutation: input.mutation,
      authoredAtMs: BigInt(authoredAtMs),
      ...(input.rollbackTargetId
        ? { rollbackTargetId: input.rollbackTargetId }
        : {}),
    },
    revisionObject,
    descriptor: {
      protocolObject: descriptorObject,
      schemaVersion: 1,
      descriptorHash: descriptorObject.digest,
      laneCount: 0,
    },
    lanes: [],
    commitments: [],
    audit: {
      kind:
        input.mutation === "ROLLBACK"
          ? "ROLLBACK_PUBLISHED"
          : "REVISION_PUBLISHED",
      entityKind: "ENVIRONMENT",
      entityId: input.environmentId,
    },
  };
};

const createAuthorizedDeviceFixture = async () => {
  const x25519PublicKey = crypto.getRandomValues(new Uint8Array(32));
  const keyId = new Uint8Array(await sha384Digest(x25519PublicKey));
  const serverProfile = await database.serverProfile.create({
    data: {
      id: crypto.randomUUID(),
      origin: `https://${crypto.randomUUID()}.example.test`,
    },
  });
  const user = await database.user.create({
    data: {
      serverProfileId: serverProfile.id,
      authSubject: `auth:${crypto.randomUUID()}`,
      githubSubject: `github:${crypto.randomUUID()}`,
    },
  });
  const device = await database.device.create({
    data: {
      id: crypto.randomUUID(),
      userId: user.id,
      lifecycle: "ACTIVE",
      identityGeneration: 1n,
      keyId,
      x25519PublicKey,
      ed25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
      activatedAt: new Date(),
    },
  });
  return { device, serverProfile, user };
};

const createUserAndDevice = async (serverProfileId: string) => {
  const x25519PublicKey = crypto.getRandomValues(new Uint8Array(32));
  const user = await database.user.create({
    data: {
      serverProfileId,
      authSubject: `auth:${crypto.randomUUID()}`,
      githubSubject: `github:${crypto.randomUUID()}`,
    },
  });
  const device = await database.device.create({
    data: {
      id: crypto.randomUUID(),
      userId: user.id,
      lifecycle: "ACTIVE",
      identityGeneration: 1n,
      keyId: new Uint8Array(await sha384Digest(x25519PublicKey)),
      x25519PublicKey,
      ed25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
      activatedAt: new Date(),
    },
  });
  return { device, user };
};

const createProjectFixture = async (label: string) => {
  const { device, serverProfile, user } = await createAuthorizedDeviceFixture();
  const teamId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  await new AdministrationRepository().createTeamWithOwner(database, {
    teamId,
    serverProfileId: serverProfile.id,
    ownerUserId: user.id,
    name: label,
    operation: {
      ...(await createOperationInput(user.id, `${label}-team`)),
      actorDeviceId: device.id,
    },
  });
  await new ProjectRepository().create(database, {
    teamId,
    projectId,
    githubRepositoryId: BigInt(Date.now()),
    operation: {
      ...(await createOperationInput(user.id, `${label}-project`)),
      actorDeviceId: device.id,
    },
  });
  return { device, projectId, teamId, user };
};

integrationDescribe("PostgreSQL persistence integration", () => {
  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("DATABASE_URL is required");
    if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
    database = createDatabaseClient(testDatabaseUrl.toString());
    const admin = new Client({ connectionString: adminDatabaseUrl.toString() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdentifier(testDatabaseName)}`);
    } finally {
      await admin.end();
    }
    await runMigrations();
    await database.$executeRawUnsafe(
      "GRANT dotrelay_security_response TO CURRENT_USER",
    );
  }, INTEGRATION_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await database.$disconnect();
    if (!adminDatabaseUrl) return;
    const admin = new Client({ connectionString: adminDatabaseUrl.toString() });
    await admin.connect();
    try {
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [testDatabaseName],
      );
      await admin.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(testDatabaseName)}`,
      );
    } finally {
      await admin.end();
    }
  }, INTEGRATION_HOOK_TIMEOUT_MS);

  test("labels a new Project's first Environment and rejects an invalid label", async () => {
    const { device, teamId, user } = await createProjectFixture("labelled");
    const create = async (environmentLabel: string, repository: bigint) =>
      new ProjectRepository().create(database, {
        teamId,
        githubRepositoryId: repository,
        environmentLabel,
        operation: {
          ...(await createOperationInput(
            user.id,
            `labelled-${environmentLabel}-${repository}`,
          )),
          actorDeviceId: device.id,
        },
      });
    const repository = BigInt(Date.now()) + 7n;
    const created = await create("production", repository);
    expect("environment" in created && created.environment.label).toBe(
      "production",
    );
    // An existing Project keeps its Environments.
    const again = await create("staging", repository);
    expect("environment" in again && again.environment.label).toBe(
      "production",
    );
    await expect(create("not a label", repository + 1n)).rejects.toThrow(
      "Environment label is invalid",
    );
  });

  test("handles concurrent operation retries and rejects conflicting bytes", async () => {
    const { device, user } = await createAuthorizedDeviceFixture();
    const repository = new OperationRepository();
    const input = await createOperationInput(user.id, "concurrent-operation");

    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => repository.begin(database, input)),
    );

    expect(attempts.every(({ operation }) => operation.id === input.id)).toBe(
      true,
    );
    expect(
      await database.operation.count({ where: { actorUserId: user.id } }),
    ).toBe(1);

    await database.operation.update({
      where: { id: input.id },
      data: { status: "COMMITTED", committedAt: new Date() },
    });
    expect((await repository.begin(database, input)).idempotent).toBe(true);

    const conflictingBytes = textEncoder.encode("different-command");
    await expect(
      repository.begin(database, {
        ...input,
        commandBytes: conflictingBytes,
        commandDigest: await sha384Digest(conflictingBytes),
      }),
    ).rejects.toBeInstanceOf(OperationConflictError);
    await expect(
      repository.begin(database, { ...input, id: crypto.randomUUID() }),
    ).rejects.toBeInstanceOf(OperationConflictError);

    const staging = new StagedObjectRepository();
    const stagedOperation = await createOperationInput(
      user.id,
      "concurrent-staging",
    );
    await repository.begin(database, {
      ...stagedOperation,
      actorDeviceId: device.id,
    });
    const canonicalBytes = new Uint8Array([0xa0]);
    const stagedInput = {
      operationId: stagedOperation.id,
      objectId: crypto.randomUUID(),
      actorDeviceId: device.id,
      canonicalBytes,
      digest: await sha384Digest(canonicalBytes),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    };
    const stagedAttempts = await Promise.all(
      Array.from({ length: 8 }, () => staging.put(database, stagedInput)),
    );
    expect(
      stagedAttempts.every(({ objectId }) => objectId === stagedInput.objectId),
    ).toBe(true);
    expect(
      await database.stagedObject.count({
        where: { operationId: stagedOperation.id },
      }),
    ).toBe(1);
  });

  test("serializes staging quotas across concurrent operations and Devices of one User", async () => {
    const { device, user } = await createAuthorizedDeviceFixture();
    const peerKey = crypto.getRandomValues(new Uint8Array(32));
    const peer = await database.device.create({
      data: {
        id: crypto.randomUUID(),
        userId: user.id,
        lifecycle: "ACTIVE",
        identityGeneration: 1n,
        keyId: new Uint8Array(await sha384Digest(peerKey)),
        x25519PublicKey: peerKey,
        ed25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
        activatedAt: new Date(),
      },
    });
    const operations = new OperationRepository();
    const staging = new StagedObjectRepository();
    const inputs = await Promise.all(
      Array.from({ length: 4 }, async (_, index) => {
        const actorDeviceId = index % 2 === 0 ? device.id : peer.id;
        const operation = {
          ...(await createOperationInput(user.id, `quota-${index}`)),
          actorDeviceId,
        };
        await operations.begin(database, operation);
        const canonicalBytes = new Uint8Array([0xa0]);
        const createdAt = new Date();
        return {
          operationId: operation.id,
          objectId: crypto.randomUUID(),
          actorDeviceId,
          canonicalBytes,
          digest: await sha384Digest(canonicalBytes),
          createdAt,
          expiresAt: new Date(createdAt.getTime() + 60000),
          limits: { stagingObjects: 2, stagingBytes: 2 },
        };
      }),
    );
    const outcomes = await Promise.allSettled(
      inputs.map((input) => staging.put(database, input)),
    );
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(2);
    for (const outcome of outcomes)
      if (outcome.status === "rejected")
        expect(outcome.reason).toBeInstanceOf(StagingQuotaExceededError);
    const accepted =
      inputs[outcomes.findIndex((outcome) => outcome.status === "fulfilled")];
    if (!accepted) throw new Error("no staged object accepted");
    // A retry at the limit consumes no extra quota.
    await expect(staging.put(database, accepted)).resolves.toMatchObject({
      objectId: accepted.objectId,
    });
    expect(
      await database.stagedObject.count({
        where: { actorDevice: { userId: user.id } },
      }),
    ).toBe(2);
  });

  test("a finished operation's command stops counting, its unused objects do not", async () => {
    const { device, user } = await createAuthorizedDeviceFixture();
    const operations = new OperationRepository();
    const staging = new StagedObjectRepository();
    const begin = async (label: string) => {
      const operation = {
        ...(await createOperationInput(user.id, label)),
        actorDeviceId: device.id,
      };
      await operations.begin(database, operation);
      return operation.id;
    };
    const put = async (operationId: string, objectId: string) => {
      const canonicalBytes = new Uint8Array([0xa0]);
      const createdAt = new Date();
      return staging.put(database, {
        operationId,
        objectId,
        actorDeviceId: device.id,
        canonicalBytes,
        digest: await sha384Digest(canonicalBytes),
        createdAt,
        expiresAt: new Date(createdAt.getTime() + 60_000),
        limits: { stagingObjects: 2, stagingBytes: 2 },
      });
    };
    const finished = await begin("quota-finished");
    await put(finished, COMMAND_STAGE_OBJECT_ID);
    await put(finished, crypto.randomUUID());
    // An unfinished operation's command still counts.
    const next = await begin("quota-next");
    await expect(put(next, COMMAND_STAGE_OBJECT_ID)).rejects.toBeInstanceOf(
      StagingQuotaExceededError,
    );
    await database.operation.update({
      where: { id: finished },
      data: { status: "COMMITTED", committedAt: new Date() },
    });
    await put(next, COMMAND_STAGE_OBJECT_ID);
    // The object the finished operation never used holds the other place.
    await expect(put(next, crypto.randomUUID())).rejects.toBeInstanceOf(
      StagingQuotaExceededError,
    );
  });

  test("records operation cancellation as an unsampled Audit Fact", async () => {
    const { device, user } = await createAuthorizedDeviceFixture();
    const operation = {
      ...(await createOperationInput(user.id, "cancelled-operation")),
      actorDeviceId: device.id,
    };
    const operations = new OperationRepository();
    await operations.begin(database, operation);

    const cancelled = await operations.cancel(database, {
      operationId: operation.id,
      actorUserId: user.id,
      actorDeviceId: device.id,
    });

    expect(cancelled.operation.status).toBe("CANCELLED");
    expect(
      await database.auditEvent.count({
        where: { operationId: operation.id, kind: "OPERATION_CANCELLED" },
      }),
    ).toBe(1);
  });

  test("keeps Team administration atomic, auditable, and restore-safe", async () => {
    const { device, projectId, teamId, user } = await createProjectFixture(
      "persistence-integration",
    );
    const administration = new AdministrationRepository();
    await administration.archiveProject(database, {
      projectId,
      operation: {
        ...(await createOperationInput(user.id, "archive-project")),
        actorDeviceId: device.id,
      },
    });
    await administration.restoreProject(database, {
      projectId,
      operation: {
        ...(await createOperationInput(user.id, "restore-project")),
        actorDeviceId: device.id,
      },
    });

    expect(
      await database.project.findUnique({ where: { id: projectId } }),
    ).toMatchObject({ lifecycle: "ACTIVE", archivedAt: null });
    expect(
      await database.auditEvent.count({
        where: { entityId: { in: [teamId, projectId] } },
      }),
    ).toBe(4);
    await expect(
      database.$transaction(async (transaction) =>
        transaction.membership.updateMany({
          where: { teamId, userId: user.id },
          data: { role: "MEMBER" },
        }),
      ),
    ).rejects.toThrow("a Team must retain one active owner");
    expect(
      await database.membership.findFirst({
        where: { teamId, userId: user.id },
      }),
    ).toMatchObject({ role: "OWNER", lifecycle: "ACTIVE" });

    const rolledBackEndpoint = "/health";
    const rollbackRequestedAt = new Date();
    await expect(
      database.$transaction(async (transaction) => {
        await transaction.securityRequestLog.create({
          data: {
            ipAddress: "192.0.2.1",
            endpointTemplate: rolledBackEndpoint,
            httpStatus: 200,
            transferBytes: 0n,
            requestedAt: rollbackRequestedAt,
            expiresAt: new Date(rollbackRequestedAt.getTime() + 60_000),
          },
        });
        throw new Error("force rollback");
      }),
    ).rejects.toThrow("force rollback");
    expect(
      await database.$transaction(async (transaction) => {
        await transaction.$executeRaw`SELECT set_config('dotrelay.security_request_log_access', 'security-response', true)`;
        return transaction.securityRequestLog.count({
          where: {
            endpointTemplate: rolledBackEndpoint,
            requestedAt: rollbackRequestedAt,
          },
        });
      }),
    ).toBe(0);
  });

  test("enforces role policy and seven-day single-use GitHub identity invitations", async () => {
    const {
      device,
      serverProfile,
      user: owner,
    } = await createAuthorizedDeviceFixture();
    const teamId = crypto.randomUUID();
    const administration = new AdministrationRepository();
    const memberships = new MembershipAdministrationRepository();
    await administration.createTeamWithOwner(database, {
      teamId,
      serverProfileId: serverProfile.id,
      ownerUserId: owner.id,
      name: "administration-policy",
      operation: {
        ...(await createOperationInput(owner.id, "policy-team")),
        actorDeviceId: device.id,
      },
    });
    const admin = await createUserAndDevice(serverProfile.id);
    const member = await createUserAndDevice(serverProfile.id);
    const invited = await createUserAndDevice(serverProfile.id);
    const mismatch = await createUserAndDevice(serverProfile.id);
    const activatedAt = new Date();
    const [adminMembership, memberMembership] = await Promise.all([
      database.membership.create({
        data: {
          teamId,
          userId: admin.user.id,
          role: "ADMIN",
          lifecycle: "ACTIVE",
          activatedAt,
        },
      }),
      database.membership.create({
        data: {
          teamId,
          userId: member.user.id,
          role: "MEMBER",
          lifecycle: "ACTIVE",
          activatedAt,
        },
      }),
    ]);

    const invitedAt = new Date("2026-08-28T12:00:00.000Z");
    const invitation = await memberships.invite(database, {
      teamId,
      providerSubject: invited.user.githubSubject,
      now: invitedAt,
      operation: {
        ...(await createOperationInput(admin.user.id, "admin-invitation")),
        actorDeviceId: admin.device.id,
      },
    });
    if (!("invitation" in invitation))
      throw new Error("invitation creation was unexpectedly idempotent");
    expect(invitation.invitation.expiresAt.toISOString()).toBe(
      "2026-09-04T12:00:00.000Z",
    );
    await expect(
      memberships.invite(database, {
        teamId,
        providerSubject: crypto.randomUUID(),
        operation: {
          ...(await createOperationInput(member.user.id, "member-invitation")),
          actorDeviceId: member.device.id,
        },
      }),
    ).rejects.toThrow("insufficient_role");
    await expect(
      memberships.accept(database, {
        invitationId: invitation.invitation.id,
        userId: mismatch.user.id,
        operation: await createOperationInput(
          mismatch.user.id,
          "mismatched-acceptance",
          "INVITATION",
        ),
        now: invitedAt,
      }),
    ).rejects.toThrow("addressed to another User");
    const accepted = await memberships.accept(database, {
      invitationId: invitation.invitation.id,
      userId: invited.user.id,
      operation: {
        ...(await createOperationInput(
          invited.user.id,
          "accepted-invitation",
          "INVITATION",
        )),
        actorDeviceId: invited.device.id,
      },
      now: invitedAt,
    });
    if (!("membership" in accepted))
      throw new Error("invitation acceptance was unexpectedly idempotent");
    expect(accepted.membership).toMatchObject({
      lifecycle: "PENDING_KEY_GRANT",
      role: "MEMBER",
    });
    await expect(
      memberships.accept(database, {
        invitationId: invitation.invitation.id,
        userId: invited.user.id,
        operation: await createOperationInput(
          invited.user.id,
          "replayed-invitation",
          "INVITATION",
        ),
      }),
    ).rejects.toThrow("expired or already used");

    const expiring = await memberships.invite(database, {
      teamId,
      providerSubject: mismatch.user.githubSubject,
      now: invitedAt,
      operation: {
        ...(await createOperationInput(owner.id, "expiring-invitation")),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in expiring))
      throw new Error("invitation creation was unexpectedly idempotent");
    await expect(
      memberships.accept(database, {
        invitationId: expiring.invitation.id,
        userId: mismatch.user.id,
        now: expiring.invitation.expiresAt,
        operation: await createOperationInput(
          mismatch.user.id,
          "expired-invitation",
          "INVITATION",
        ),
      }),
    ).rejects.toThrow("expired or already used");

    await expect(
      memberships.changeRole(database, {
        teamId,
        membershipId: memberMembership.id,
        role: "ADMIN",
        operation: {
          ...(await createOperationInput(admin.user.id, "admin-promotion")),
          actorDeviceId: admin.device.id,
        },
      }),
    ).rejects.toThrow("insufficient_role");
    await memberships.changeRole(database, {
      teamId,
      membershipId: memberMembership.id,
      role: "ADMIN",
      operation: {
        ...(await createOperationInput(owner.id, "owner-promotion")),
        actorDeviceId: device.id,
      },
    });
    await expect(
      memberships.remove(database, {
        teamId,
        membershipId: (
          await database.membership.findUniqueOrThrow({
            where: { teamId_userId: { teamId, userId: owner.id } },
          })
        ).id,
        operation: {
          ...(await createOperationInput(owner.id, "remove-last-owner")),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toThrow("a Team must retain one active owner");
    expect(adminMembership.role).toBe("ADMIN");
  });

  test("revives a removed membership via re-acceptance, re-activates it, and rejects an existing member", async () => {
    const {
      device,
      projectId,
      teamId,
      user: owner,
    } = await createProjectFixture("rejoin-activation");
    const team = await database.team.findUniqueOrThrow({
      where: { id: teamId },
    });
    const environment = await database.environment.findFirstOrThrow({
      where: { projectId, lifecycle: "ACTIVE" },
    });
    const memberships = new MembershipAdministrationRepository();
    const grants = new GrantRepository();
    const activations = new MembershipRepository();
    const staging = new StagedObjectRepository();
    const invitee = await createUserAndDevice(team.serverProfileId);
    const invitedAt = new Date("2026-08-28T12:00:00.000Z");
    const invitation = await memberships.invite(database, {
      teamId,
      providerSubject: invitee.user.githubSubject,
      now: invitedAt,
      operation: {
        ...(await createOperationInput(owner.id, "rejoin-invitation")),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in invitation))
      throw new Error("invitation creation was unexpectedly idempotent");
    const accepted = await memberships.accept(database, {
      invitationId: invitation.invitation.id,
      userId: invitee.user.id,
      operation: {
        ...(await createOperationInput(
          invitee.user.id,
          "rejoin-acceptance",
          "INVITATION",
        )),
        actorDeviceId: invitee.device.id,
      },
      now: invitedAt,
    });
    if (!("membership" in accepted))
      throw new Error("invitation acceptance was unexpectedly idempotent");
    expect(accepted.membership).toMatchObject({
      lifecycle: "PENDING_KEY_GRANT",
      role: "MEMBER",
    });
    const provisionGrant = async (label: string, membershipId: string) => {
      const grantObject = await createProtocolObjectInput(
        7,
        projectId,
        environment.id,
      );
      const grantOperation = {
        ...(await createOperationInput(owner.id, label)),
        actorDeviceId: device.id,
      };
      await new OperationRepository().begin(database, grantOperation);
      const stagedAt = new Date();
      await staging.put(database, {
        operationId: grantOperation.id,
        objectId: grantObject.id,
        actorDeviceId: device.id,
        canonicalBytes: grantObject.canonicalBytes,
        digest: grantObject.digest,
        createdAt: stagedAt,
        expiresAt: new Date(stagedAt.getTime() + 60_000),
      });
      await grants.create(database, {
        operation: grantOperation,
        grant: {
          protocolObject: grantObject,
          projectId,
          teamId,
          membershipId,
          senderDeviceId: device.id,
          recipientDeviceId: invitee.device.id,
          ownerUserId: invitee.user.id,
          keyKind: "PROJECT_EPOCH",
          grantKind: "CURRENT_PROJECT_EPOCH",
          projectEpoch: 1n,
          plaintextLength: 32,
          ciphertextLength: 48,
          ciphertextHash: new Uint8Array(48),
          recipientDeviceIds: [invitee.device.id],
        },
      });
    };
    const activateMembership = async (
      label: string,
      requiredGrantCount: number,
    ) => {
      const activationObject = await createProtocolObjectInput(
        6,
        projectId,
        environment.id,
      );
      const activateOperation = {
        ...(await createOperationInput(owner.id, label)),
        actorDeviceId: device.id,
      };
      await new OperationRepository().begin(database, activateOperation);
      const stagedAt = new Date();
      await staging.put(database, {
        operationId: activateOperation.id,
        objectId: activationObject.id,
        actorDeviceId: device.id,
        canonicalBytes: activationObject.canonicalBytes,
        digest: activationObject.digest,
        createdAt: stagedAt,
        expiresAt: new Date(stagedAt.getTime() + 60_000),
      });
      const result = await activations.activate(database, {
        operation: activateOperation,
        teamId,
        membershipId: accepted.membership.id,
        requiredGrantCount,
        activationObject,
      });
      if (!("membership" in result))
        throw new Error("activation was unexpectedly idempotent");
      return { result, activationObject };
    };

    await provisionGrant("rejoin-grant", accepted.membership.id);
    const { result: activated, activationObject: firstActivationObject } =
      await activateMembership("rejoin-activation", 1);
    expect(activated.membership.lifecycle).toBe("ACTIVE");
    expect(
      await database.membershipActivationObject.findMany({
        where: { membershipId: accepted.membership.id },
      }),
    ).toHaveLength(1);
    expect(
      await database.membershipActivationObject.findFirst({
        where: { membershipId: accepted.membership.id },
      }),
    ).toMatchObject({ protocolObjectId: firstActivationObject.id });

    const activeInvitation = await memberships.invite(database, {
      teamId,
      providerSubject: invitee.user.githubSubject,
      now: invitedAt,
      operation: {
        ...(await createOperationInput(owner.id, "rejoin-active-invitation")),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in activeInvitation))
      throw new Error("invitation creation was unexpectedly idempotent");
    await expect(
      memberships.accept(database, {
        invitationId: activeInvitation.invitation.id,
        userId: invitee.user.id,
        operation: await createOperationInput(
          invitee.user.id,
          "rejoin-active-acceptance",
          "INVITATION",
        ),
        now: invitedAt,
      }),
    ).rejects.toThrow("already a member");

    const removed = await memberships.remove(database, {
      teamId,
      membershipId: accepted.membership.id,
      operation: {
        ...(await createOperationInput(owner.id, "rejoin-removal")),
        actorDeviceId: device.id,
      },
    });
    if (!("membership" in removed))
      throw new Error("membership removal was unexpectedly idempotent");
    const rejoinedAt = new Date("2026-09-01T12:00:00.000Z");
    const reinvitation = await memberships.invite(database, {
      teamId,
      providerSubject: invitee.user.githubSubject,
      now: rejoinedAt,
      operation: {
        ...(await createOperationInput(owner.id, "rejoin-second-invitation")),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in reinvitation))
      throw new Error("invitation creation was unexpectedly idempotent");
    const rejoined = await memberships.accept(database, {
      invitationId: reinvitation.invitation.id,
      userId: invitee.user.id,
      operation: {
        ...(await createOperationInput(
          invitee.user.id,
          "rejoin-second-acceptance",
          "INVITATION",
        )),
        actorDeviceId: invitee.device.id,
      },
      now: rejoinedAt,
    });
    if (!("membership" in rejoined))
      throw new Error("rejoined acceptance was unexpectedly idempotent");
    expect(rejoined.membership).toMatchObject({
      id: accepted.membership.id,
      teamId,
      userId: invitee.user.id,
      lifecycle: "PENDING_KEY_GRANT",
      role: "MEMBER",
      invitationId: reinvitation.invitation.id,
      activatedAt: null,
      removedAt: null,
    });
    // The first period survives the revival (ADR 0017), so Revisions the
    // invitee signed during it stay verifiable.
    const firstActivatedAt = activated.membership.activatedAt;
    const firstRemovedAt = removed.membership.removedAt;
    if (!firstActivatedAt || !firstRemovedAt)
      throw new Error("the first period was not recorded on the row");
    expect(
      await database.membershipPeriod.findMany({
        where: { membershipId: accepted.membership.id },
        select: { activatedAt: true, removedAt: true },
      }),
    ).toEqual([{ activatedAt: firstActivatedAt, removedAt: firstRemovedAt }]);
    // Removing the active Member owed the Project a rotation.
    expect(
      await new ProjectRotationObligationRepository().outstanding(
        database,
        projectId,
      ),
    ).toMatchObject({ membershipRemovals: 1, deviceRevocations: 0 });
    await expect(
      (async () =>
        database.$executeRaw`DELETE FROM "membership_periods" WHERE "membershipId" = ${accepted.membership.id}::uuid`)(),
    ).rejects.toThrow("immutable");

    await provisionGrant("rejoin-second-grant", rejoined.membership.id);
    const { result: reactivated, activationObject: secondActivationObject } =
      await activateMembership("rejoin-second-activation", 2);
    expect(reactivated.membership).toMatchObject({
      id: rejoined.membership.id,
      lifecycle: "ACTIVE",
    });
    const activationHistory =
      await database.membershipActivationObject.findMany({
        where: { membershipId: rejoined.membership.id },
      });
    expect(activationHistory).toHaveLength(2);
    expect(activationHistory.map((row) => row.protocolObjectId)).toEqual(
      expect.arrayContaining([
        firstActivationObject.id,
        secondActivationObject.id,
      ]),
    );
    expect(
      await database.membership.count({
        where: { teamId, userId: invitee.user.id },
      }),
    ).toBe(1);
    const windows = (await loadTeamMembershipWindows(database, teamId)).get(
      invitee.user.id,
    );
    expect(windows?.periods).toEqual([
      { activatedAt: firstActivatedAt, removedAt: firstRemovedAt },
      {
        activatedAt: reactivated.membership.activatedAt as Date,
        removedAt: null,
      },
    ]);
  });

  test("bounds a Revision's authored-at instant by its Device, Membership, parent, and clock", async () => {
    const { device, projectId, user } =
      await createProjectFixture("authored-at-bounds");
    const environment = await database.environment.findFirstOrThrow({
      where: { projectId, lifecycle: "ACTIVE" },
    });
    const publications = new PublicationRepository();
    const membership = await database.membership.findFirstOrThrow({
      where: { userId: user.id },
    });
    const activationMs = Math.max(
      (device.activatedAt as Date).getTime(),
      (membership.activatedAt as Date).getTime(),
    );
    const slowClock = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId: environment.id,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "authored-at-slow",
      authoredAtMs: activationMs - 60_000,
    });
    const slowError = await publications
      .publishRevision(database, slowClock)
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(slowError).toBeInstanceOf(RevisionAuthoredAtError);
    expect((slowError as RevisionAuthoredAtError).verdict).toBe(
      "before_not_before",
    );
    const fastClock = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId: environment.id,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "authored-at-fast",
      authoredAtMs: Date.now() + 11 * 60 * 1_000,
    });
    await expect(
      publications.publishRevision(database, fastClock),
    ).rejects.toMatchObject({ verdict: "after_clock_skew" });
    // A rejected attempt leaves the head untouched.
    expect(
      (
        await database.environment.findUniqueOrThrow({
          where: { id: environment.id },
        })
      ).currentHeadId,
    ).toBeNull();

    const genesisAuthoredAtMs = Date.now() + 5 * 60 * 1_000;
    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId: environment.id,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "authored-at-genesis",
      authoredAtMs: genesisAuthoredAtMs,
    });
    const published = await publications.publishRevision(database, genesis);
    if (!("revision" in published) || !published.revision)
      throw new Error("genesis publication was not recorded");
    // A child authored before its parent would fail every client's
    // parent-order check.
    const beforeParent = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId: environment.id,
      expectedHeadId: genesis.revision.id,
      parentHash: genesis.revisionObject.digest,
      mutation: "MANIFEST_UPDATE",
      label: "authored-at-before-parent",
      authoredAtMs: genesisAuthoredAtMs - 1,
    });
    await expect(
      publications.publishRevision(database, beforeParent),
    ).rejects.toMatchObject({
      verdict: "before_not_before",
      notBeforeMs: BigInt(genesisAuthoredAtMs),
    });
    const atParent = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId: environment.id,
      expectedHeadId: genesis.revision.id,
      parentHash: genesis.revisionObject.digest,
      mutation: "MANIFEST_UPDATE",
      label: "authored-at-at-parent",
      authoredAtMs: genesisAuthoredAtMs,
    });
    await publications.publishRevision(database, atParent);
  });

  test("revokes, declines, and caps pending Membership Invitations", async () => {
    const {
      device,
      teamId,
      user: owner,
    } = await createProjectFixture("invitation-lifecycle");
    const team = await database.team.findUniqueOrThrow({
      where: { id: teamId },
    });
    const memberships = new MembershipAdministrationRepository();
    const invitee = await createUserAndDevice(team.serverProfileId);
    const bystander = await createUserAndDevice(team.serverProfileId);
    const invite = async (label: string, providerSubject: string) => {
      const result = await memberships.invite(database, {
        teamId,
        providerSubject,
        operation: {
          ...(await createOperationInput(owner.id, label)),
          actorDeviceId: device.id,
        },
      });
      if (!("invitation" in result))
        throw new Error("invitation creation was unexpectedly idempotent");
      return result.invitation;
    };

    const revocable = await invite(
      "invitation-revocable",
      invitee.user.githubSubject,
    );
    const revokeOperation = {
      ...(await createOperationInput(owner.id, "invitation-revoke")),
      actorDeviceId: device.id,
    };
    // A plain member cannot revoke.
    await expect(
      memberships.revokeInvitation(database, {
        teamId,
        invitationId: revocable.id,
        operation: {
          ...(await createOperationInput(
            invitee.user.id,
            "invitation-revoke-outsider",
          )),
          actorDeviceId: invitee.device.id,
        },
      }),
    ).rejects.toThrow("not authorized");
    const revoked = await memberships.revokeInvitation(database, {
      teamId,
      invitationId: revocable.id,
      operation: revokeOperation,
    });
    if (!("invitation" in revoked))
      throw new Error("revocation was unexpectedly idempotent");
    expect(revoked.invitation.revokedAt).toBeInstanceOf(Date);
    expect(
      (
        await memberships.revokeInvitation(database, {
          teamId,
          invitationId: revocable.id,
          operation: revokeOperation,
        })
      ).operation.id,
    ).toBe(revokeOperation.id);
    expect(
      await database.auditEvent.count({
        where: { entityId: revocable.id, kind: "INVITATION_REVOKED" },
      }),
    ).toBe(1);
    await expect(
      memberships.accept(database, {
        invitationId: revocable.id,
        userId: invitee.user.id,
        operation: await createOperationInput(
          invitee.user.id,
          "invitation-accept-revoked",
          "INVITATION",
        ),
      }),
    ).rejects.toBeInstanceOf(InvitationNotPendingError);

    const declinable = await invite(
      "invitation-declinable",
      invitee.user.githubSubject,
    );
    // Only the addressed User can decline; anyone else sees no invitation.
    await expect(
      memberships.declineInvitation(database, {
        invitationId: declinable.id,
        userId: bystander.user.id,
        operation: await createOperationInput(
          bystander.user.id,
          "invitation-decline-bystander",
          "INVITATION",
        ),
      }),
    ).rejects.toThrow("not found");
    const declined = await memberships.declineInvitation(database, {
      invitationId: declinable.id,
      userId: invitee.user.id,
      operation: await createOperationInput(
        invitee.user.id,
        "invitation-decline",
        "INVITATION",
      ),
    });
    if (!("invitation" in declined))
      throw new Error("decline was unexpectedly idempotent");
    expect(declined.invitation.declinedAt).toBeInstanceOf(Date);
    expect(
      await database.auditEvent.count({
        where: { entityId: declinable.id, kind: "INVITATION_DECLINED" },
      }),
    ).toBe(1);
    await expect(
      memberships.revokeInvitation(database, {
        teamId,
        invitationId: declinable.id,
        operation: {
          ...(await createOperationInput(
            owner.id,
            "invitation-revoke-declined",
          )),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toBeInstanceOf(InvitationNotPendingError);
    await expect(
      (async () =>
        database.membershipInvitation.update({
          where: { id: declinable.id },
          data: { revokedAt: new Date() },
        }))(),
    ).rejects.toThrow("single_outcome");

    // Revoked and declined invitations no longer count against the cap.
    for (let index = 0; index < MAX_PENDING_INVITATIONS_PER_TEAM; index += 1)
      await invite(`invitation-cap-${index}`, `${1_000_000 + index}`);
    await expect(
      invite("invitation-cap-overflow", "9999999"),
    ).rejects.toBeInstanceOf(PendingInvitationLimitError);
  });

  test("records rotation obligations for a revoked Device and clears them on rotation", async () => {
    const { device, projectId, user } = await createProjectFixture(
      "rotation-obligations",
    );
    const obligations = new ProjectRotationObligationRepository();
    expect(await obligations.outstanding(database, projectId)).toBeNull();
    const spare = await database.device.create({
      data: {
        id: crypto.randomUUID(),
        userId: user.id,
        lifecycle: "ACTIVE",
        identityGeneration: 1n,
        keyId: crypto.getRandomValues(new Uint8Array(48)),
        x25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
        ed25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
        activatedAt: new Date(),
      },
    });
    await new DeviceRepository().revoke(database, {
      deviceId: spare.id,
      operation: {
        ...(await createOperationInput(user.id, "obligation-revoke")),
        actorDeviceId: device.id,
      },
    });
    const outstanding = await obligations.outstanding(database, projectId);
    expect(outstanding).toMatchObject({
      sinceEpoch: 1n,
      membershipRemovals: 0,
      deviceRevocations: 1,
    });
    await database.$transaction((transaction) =>
      obligations.clearForRotation(transaction, {
        projectId,
        newEpoch: 2n,
        now: new Date(),
      }),
    );
    expect(await obligations.outstanding(database, projectId)).toBeNull();
    expect(
      await database.projectRotationObligation.findFirstOrThrow({
        where: { projectId },
      }),
    ).toMatchObject({ clearedByEpoch: 2n, deviceId: spare.id });
  });

  test("expires short-lived auth, enrollment, and invitation rows and keeps history", async () => {
    const { device, teamId, user } =
      await createProjectFixture("retention-cleanup");
    const now = new Date();
    const past = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 60 * 60_000);
    const authUser = await database.authUser.create({
      data: {
        id: crypto.randomUUID(),
        name: "Retention",
        email: `${crypto.randomUUID()}@example.test`,
      },
    });
    const session = (id: string, expiresAt: Date, createdAt: Date) =>
      database.authSession.create({
        data: {
          id,
          token: crypto.randomUUID(),
          userId: authUser.id,
          expiresAt,
          createdAt,
        },
      });
    const expiredSession = await session(crypto.randomUUID(), past, past);
    const agedSession = await session(
      crypto.randomUUID(),
      future,
      new Date(now.getTime() - 91 * 24 * 60 * 60_000),
    );
    const liveSession = await session(crypto.randomUUID(), future, now);
    await database.authDeviceCode.createMany({
      data: [
        {
          id: "retention-expired-code",
          deviceCode: crypto.randomUUID(),
          userCode: crypto.randomUUID().slice(0, 8),
          expiresAt: past,
          status: "pending",
        },
        {
          id: "retention-live-code",
          deviceCode: crypto.randomUUID(),
          userCode: crypto.randomUUID().slice(0, 8),
          expiresAt: future,
          status: "pending",
        },
      ],
    });
    await database.authVerification.createMany({
      data: [
        {
          id: "retention-expired-verification",
          identifier: "state",
          value: "x",
          expiresAt: past,
        },
        {
          id: "retention-live-verification",
          identifier: "state",
          value: "y",
          expiresAt: future,
        },
      ],
    });
    const enrollmentOperation = await createOperationInput(
      user.id,
      "retention-enrollment",
    );
    await new OperationRepository().begin(database, {
      ...enrollmentOperation,
      actorDeviceId: device.id,
    });
    const pendingDevice = await database.device.create({
      data: {
        id: crypto.randomUUID(),
        userId: user.id,
        lifecycle: "PENDING",
        identityGeneration: 1n,
        keyId: crypto.getRandomValues(new Uint8Array(48)),
        x25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
        ed25519PublicKey: crypto.getRandomValues(new Uint8Array(32)),
      },
    });
    const enrollment = await database.deviceEnrollment.create({
      data: {
        operationId: enrollmentOperation.id,
        userId: user.id,
        initiatorDeviceId: pendingDevice.id,
        transcriptHash: new Uint8Array(48),
        challengeHash: new Uint8Array(48),
        createdAt: new Date(past.getTime() - 60_000),
        expiresAt: past,
      },
    });
    const expiredInvitation = await database.membershipInvitation.create({
      data: {
        teamId,
        providerSubject: "4242",
        createdAt: new Date(past.getTime() - 7 * 24 * 60 * 60_000),
        expiresAt: past,
      },
    });
    const liveInvitation = await database.membershipInvitation.create({
      data: {
        teamId,
        providerSubject: "4343",
        createdAt: now,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60_000),
      },
    });

    const retention = new RetentionRepository();
    expect(
      (
        await retention.expireAuthSessions(database, now, {
          maxSessionAgeMs: 90 * 24 * 60 * 60_000,
        })
      ).count,
    ).toBeGreaterThanOrEqual(2);
    expect(
      (await retention.expireAuthDeviceCodes(database, now)).count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (await retention.expireAuthVerifications(database, now)).count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (await retention.expireDeviceEnrollments(database, now)).count,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (await retention.expireInvitations(database, now)).count,
    ).toBeGreaterThanOrEqual(1);

    const remainingSessions = await database.authSession.findMany({
      where: { userId: authUser.id },
      select: { id: true },
    });
    expect(remainingSessions.map((row) => row.id)).toEqual([liveSession.id]);
    expect(
      [expiredSession.id, agedSession.id].every(
        (id) => !remainingSessions.some((row) => row.id === id),
      ),
    ).toBe(true);
    expect(
      await database.authDeviceCode.findMany({
        where: { id: { startsWith: "retention-" } },
        select: { id: true },
      }),
    ).toEqual([{ id: "retention-live-code" }]);
    expect(
      await database.authVerification.findMany({
        where: { id: { startsWith: "retention-" } },
        select: { id: true },
      }),
    ).toEqual([{ id: "retention-live-verification" }]);
    expect(
      await database.deviceEnrollment.findUnique({
        where: { id: enrollment.id },
      }),
    ).toBeNull();
    // The enrollment's Operation and the PENDING Device stay: they are
    // referenced by history.
    expect(
      await database.operation.findUnique({
        where: { id: enrollmentOperation.id },
      }),
    ).not.toBeNull();
    expect(
      await database.device.findUnique({ where: { id: pendingDevice.id } }),
    ).not.toBeNull();
    expect(
      await database.membershipInvitation.findUnique({
        where: { id: expiredInvitation.id },
      }),
    ).toBeNull();
    expect(
      await database.membershipInvitation.findUnique({
        where: { id: liveInvitation.id },
      }),
    ).not.toBeNull();
  });

  test("serializes concurrent revivals of one removed membership on the Team row", async () => {
    const {
      device,
      serverProfile,
      user: owner,
    } = await createAuthorizedDeviceFixture();
    const teamId = crypto.randomUUID();
    const administration = new AdministrationRepository();
    const memberships = new MembershipAdministrationRepository();
    await administration.createTeamWithOwner(database, {
      teamId,
      serverProfileId: serverProfile.id,
      ownerUserId: owner.id,
      name: "concurrent-revival",
      operation: {
        ...(await createOperationInput(owner.id, "concurrent-revival-team")),
        actorDeviceId: device.id,
      },
    });
    const invitee = await createUserAndDevice(serverProfile.id);
    const invitedAt = new Date("2026-08-28T12:00:00.000Z");
    const seedInvitation = await memberships.invite(database, {
      teamId,
      providerSubject: invitee.user.githubSubject,
      now: invitedAt,
      operation: {
        ...(await createOperationInput(
          owner.id,
          "concurrent-revival-invitation",
        )),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in seedInvitation))
      throw new Error("invitation creation was unexpectedly idempotent");
    const seeded = await memberships.accept(database, {
      invitationId: seedInvitation.invitation.id,
      userId: invitee.user.id,
      operation: {
        ...(await createOperationInput(
          invitee.user.id,
          "concurrent-revival-acceptance",
          "INVITATION",
        )),
        actorDeviceId: invitee.device.id,
      },
      now: invitedAt,
    });
    if (!("membership" in seeded))
      throw new Error("invitation acceptance was unexpectedly idempotent");
    await database.membership.update({
      where: { id: seeded.membership.id },
      data: { lifecycle: "ACTIVE", activatedAt: invitedAt },
    });
    const removed = await memberships.remove(database, {
      teamId,
      membershipId: seeded.membership.id,
      operation: {
        ...(await createOperationInput(owner.id, "concurrent-revival-removal")),
        actorDeviceId: device.id,
      },
    });
    if (!("membership" in removed))
      throw new Error("membership removal was unexpectedly idempotent");
    const concurrentInvitations = await Promise.all(
      [1, 2].map(async (index) =>
        memberships.invite(database, {
          teamId,
          providerSubject: invitee.user.githubSubject,
          now: invitedAt,
          operation: {
            ...(await createOperationInput(
              owner.id,
              `concurrent-revival-invitation-${index}`,
            )),
            actorDeviceId: device.id,
          },
        }),
      ),
    );
    const [firstConcurrent, secondConcurrent] = concurrentInvitations;
    if (!firstConcurrent || !secondConcurrent)
      throw new Error("expected two concurrent invitations");
    if (
      !("invitation" in firstConcurrent) ||
      !("invitation" in secondConcurrent)
    )
      throw new Error("invitation creation was unexpectedly idempotent");
    const race = async (invitationId: string, label: string) => {
      try {
        const result = await memberships.accept(database, {
          invitationId,
          userId: invitee.user.id,
          operation: {
            ...(await createOperationInput(
              invitee.user.id,
              label,
              "INVITATION",
            )),
            actorDeviceId: invitee.device.id,
          },
          now: invitedAt,
        });
        return "membership" in result
          ? {
              outcome: "revived" as const,
              membershipId: result.membership.id,
              invitationId: result.membership.invitationId,
            }
          : ({ outcome: "idempotent" } as const);
      } catch (error) {
        return {
          outcome: "rejected" as const,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    };
    const results = await Promise.all([
      race(
        firstConcurrent.invitation.id,
        "concurrent-revival-first-acceptance",
      ),
      race(
        secondConcurrent.invitation.id,
        "concurrent-revival-second-acceptance",
      ),
    ]);
    expect(
      results.filter((result) => result.outcome === "revived"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.outcome === "rejected"),
    ).toHaveLength(1);
    expect(
      (
        results.find((result) => result.outcome === "rejected") as {
          message: string;
        }
      ).message,
    ).toBe("User is already a member of the Team");
    const revived = await database.membership.findUniqueOrThrow({
      where: { teamId_userId: { teamId, userId: invitee.user.id } },
    });
    const winner = results.find((result) => result.outcome === "revived") as {
      membershipId: string;
      invitationId: string;
    };
    expect(revived.id).toBe(winner.membershipId);
    expect(revived.invitationId).toBe(winner.invitationId);
    expect(revived.lifecycle).toBe("PENDING_KEY_GRANT");
    expect(
      await database.membershipInvitation.count({
        where: {
          id: {
            in: [firstConcurrent.invitation.id, secondConcurrent.invitation.id],
          },
          acceptedAt: { not: null },
        },
      }),
    ).toBe(1);
  });

  test("preserves Project identity and safely discloses Environment metadata and lanes", async () => {
    const {
      device,
      projectId,
      teamId,
      user: owner,
    } = await createProjectFixture("administration-disclosure");
    const team = await database.team.findUniqueOrThrow({
      where: { id: teamId },
    });
    const admin = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: admin.user.id,
        role: "ADMIN",
        lifecycle: "ACTIVE",
        activatedAt: new Date(),
      },
    });
    const member = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: member.user.id,
        role: "MEMBER",
        lifecycle: "ACTIVE",
        activatedAt: new Date(),
      },
    });
    const project = await database.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const projects = new ProjectRepository();
    const administration = new AdministrationRepository();
    await expect(
      projects.create(database, {
        teamId,
        githubRepositoryId: 0n,
        operation: {
          ...(await createOperationInput(owner.id, "invalid-project-id")),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toThrow("must be positive");
    const duplicate = await projects.create(database, {
      teamId,
      githubRepositoryId: project.githubRepositoryId,
      operation: {
        ...(await createOperationInput(owner.id, "duplicate-project")),
        actorDeviceId: device.id,
      },
    });
    if (!("existing" in duplicate) || !duplicate.existing)
      throw new Error(
        "duplicate Project create should return the existing Project",
      );
    expect(duplicate.project.id).toBe(project.id);
    await administration.archiveProject(database, {
      projectId,
      operation: {
        ...(await createOperationInput(owner.id, "archive-original-project")),
        actorDeviceId: device.id,
      },
    });
    const replacement = await projects.create(database, {
      teamId,
      githubRepositoryId: project.githubRepositoryId,
      operation: {
        ...(await createOperationInput(owner.id, "replacement-project")),
        actorDeviceId: device.id,
      },
    });
    if (!("project" in replacement))
      throw new Error("Project creation was unexpectedly idempotent");
    await expect(
      administration.restoreProject(database, {
        projectId,
        operation: {
          ...(await createOperationInput(owner.id, "conflicting-restore")),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toThrow();
    await administration.archiveProject(database, {
      projectId: replacement.project.id,
      operation: {
        ...(await createOperationInput(owner.id, "archive-replacement")),
        actorDeviceId: device.id,
      },
    });
    await administration.restoreProject(database, {
      projectId,
      operation: {
        ...(await createOperationInput(owner.id, "restore-original")),
        actorDeviceId: device.id,
      },
    });
    await expect(
      Promise.resolve(
        database.project.update({
          where: { id: projectId },
          data: { githubRepositoryId: project.githubRepositoryId + 1n },
        }),
      ),
    ).rejects.toThrow("identities are immutable");
    await expect(
      Promise.resolve(
        database.project.update({
          where: { id: projectId },
          data: { teamId: crypto.randomUUID() },
        }),
      ),
    ).rejects.toThrow("identities are immutable");

    const environmentId = crypto.randomUUID();
    const memberEnvironmentId = crypto.randomUUID();
    const memberGenesis = await preparePublication({
      actorUserId: member.user.id,
      actorDeviceId: member.device.id,
      projectId,
      environmentId: memberEnvironmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "member-environment-genesis",
    });
    await expect(
      new EnvironmentRepository().createWithGenesis(database, {
        environmentId: memberEnvironmentId,
        projectId,
        createdByUserId: member.user.id,
        publication: memberGenesis,
      }),
    ).rejects.toThrow("insufficient_role");
    expect(
      await database.environment.findUnique({
        where: { id: memberEnvironmentId },
      }),
    ).toBeNull();
    await database.environment.create({
      data: {
        id: environmentId,
        projectId,
        createdByUserId: owner.id,
        label: "disclosure",
      },
    });
    const createLane = async (
      scope: "SHARED_VALUE" | "USER_DEFINED_VALUE",
      ownerUserId?: string,
    ) => {
      if (scope === "USER_DEFINED_VALUE" && !ownerUserId)
        throw new Error("User-defined Value test lane needs an owner");
      const protocolObject = await new ProtocolObjectRepository().create(
        database,
        await createProtocolObjectInput(11, projectId, environmentId),
      );
      return database.laneObject.create({
        data: {
          id: crypto.randomUUID(),
          protocolObjectId: protocolObject.id,
          projectId,
          environmentId,
          scope,
          ...(scope === "USER_DEFINED_VALUE"
            ? { ownerUserId: ownerUserId as string, valueGeneration: 1n }
            : { originalProviderUserId: owner.id }),
          projectEpoch: 1n,
          plaintextLength: 1,
          ciphertextLength: 17,
          ciphertextHash: crypto.getRandomValues(new Uint8Array(48)),
        },
      });
    };
    const shared = await createLane("SHARED_VALUE");
    const ownersValue = await createLane("USER_DEFINED_VALUE", owner.id);
    const adminsValue = await createLane("USER_DEFINED_VALUE", admin.user.id);
    const disclosure = new AdministrationDisclosureRepository();
    const visible = await disclosure.listEnvironmentLanes(database, {
      actorUserId: admin.user.id,
      actorDeviceId: admin.device.id,
      environmentId,
    });
    expect(visible.map(({ id }) => id).sort()).toEqual(
      [shared.id, adminsValue.id].sort(),
    );
    expect(visible.some(({ id }) => id === ownersValue.id)).toBe(false);
    const metadata = await disclosure.getEnvironmentMetadata(database, {
      actorUserId: admin.user.id,
      actorDeviceId: admin.device.id,
      environmentId,
    });
    expect(metadata).toEqual({
      id: environmentId,
      projectId,
      label: "disclosure",
      lifecycle: "ACTIVE",
      currentHeadId: null,
    });
    expect(Object.hasOwn(metadata, "name")).toBe(false);
    const admittedButPending = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: admittedButPending.user.id,
        lifecycle: "PENDING_KEY_GRANT",
      },
    });
    await expect(
      disclosure.getEnvironmentMetadata(database, {
        actorUserId: admittedButPending.user.id,
        actorDeviceId: admittedButPending.device.id,
        environmentId,
      }),
    ).rejects.toThrow("Environment not found");
    const removed = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: removed.user.id,
        lifecycle: "REMOVED",
        removedAt: new Date(),
      },
    });
    await expect(
      disclosure.getEnvironmentMetadata(database, {
        actorUserId: removed.user.id,
        actorDeviceId: removed.device.id,
        environmentId,
      }),
    ).rejects.toThrow("Environment not found");
    await expect(
      disclosure.getEnvironmentMetadata(database, {
        actorUserId: admittedButPending.user.id,
        actorDeviceId: admittedButPending.device.id,
        environmentId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("Environment not found");
    await administration.archiveEnvironment(database, {
      environmentId,
      operation: {
        ...(await createOperationInput(admin.user.id, "archive-environment")),
        actorDeviceId: admin.device.id,
      },
    });
    await expect(
      disclosure.listEnvironmentLanes(database, {
        actorUserId: admin.user.id,
        actorDeviceId: admin.device.id,
        environmentId,
      }),
    ).rejects.toThrow("resource_not_active");
    await administration.restoreEnvironment(database, {
      environmentId,
      operation: {
        ...(await createOperationInput(admin.user.id, "restore-environment")),
        actorDeviceId: admin.device.id,
      },
    });
  });

  test("rejects accepting an invitation after its team is archived", async () => {
    const {
      device,
      serverProfile,
      user: owner,
    } = await createAuthorizedDeviceFixture();
    const teamId = crypto.randomUUID();
    const administration = new AdministrationRepository();
    const memberships = new MembershipAdministrationRepository();
    await administration.createTeamWithOwner(database, {
      teamId,
      serverProfileId: serverProfile.id,
      ownerUserId: owner.id,
      name: "archived-invitation",
      operation: {
        ...(await createOperationInput(owner.id, "archived-invitation-team")),
        actorDeviceId: device.id,
      },
    });
    const invited = await createUserAndDevice(serverProfile.id);
    const invitedAt = new Date();
    const invitation = await memberships.invite(database, {
      teamId,
      providerSubject: invited.user.githubSubject,
      now: invitedAt,
      operation: {
        ...(await createOperationInput(owner.id, "owner-invitation")),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in invitation))
      throw new Error("invitation creation was unexpectedly idempotent");

    await database.team.update({
      where: { id: teamId },
      data: { lifecycle: "ARCHIVED", archivedAt: new Date() },
    });

    await expect(
      memberships.accept(database, {
        invitationId: invitation.invitation.id,
        userId: invited.user.id,
        operation: {
          ...(await createOperationInput(
            invited.user.id,
            "accept-after-archival",
            "INVITATION",
          )),
          actorDeviceId: invited.device.id,
        },
        now: invitedAt,
      }),
    ).rejects.toThrow("Team is not active");

    expect(
      await database.membership.count({
        where: { teamId, userId: invited.user.id },
      }),
    ).toBe(0);
    expect(
      await database.membershipInvitation.findUnique({
        where: { id: invitation.invitation.id },
        select: { acceptedAt: true, acceptedByUserId: true },
      }),
    ).toMatchObject({ acceptedAt: null, acceptedByUserId: null });

    await expect(
      memberships.invite(database, {
        teamId,
        providerSubject: invited.user.githubSubject,
        operation: {
          ...(await createOperationInput(owner.id, "invite-archived-team")),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toThrow("Team is not active");
  });

  test("preserves Project identity and safely discloses Environment metadata and lanes", async () => {
    const {
      device,
      projectId,
      teamId,
      user: owner,
    } = await createProjectFixture("administration-disclosure");
    const team = await database.team.findUniqueOrThrow({
      where: { id: teamId },
    });
    const admin = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: admin.user.id,
        role: "ADMIN",
        lifecycle: "ACTIVE",
        activatedAt: new Date(),
      },
    });
    const member = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: member.user.id,
        role: "MEMBER",
        lifecycle: "ACTIVE",
        activatedAt: new Date(),
      },
    });
    const project = await database.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const projects = new ProjectRepository();
    const administration = new AdministrationRepository();
    await expect(
      projects.create(database, {
        teamId,
        githubRepositoryId: 0n,
        operation: {
          ...(await createOperationInput(owner.id, "invalid-project-id")),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toThrow("must be positive");
    const duplicate = await projects.create(database, {
      teamId,
      githubRepositoryId: project.githubRepositoryId,
      operation: {
        ...(await createOperationInput(owner.id, "duplicate-project")),
        actorDeviceId: device.id,
      },
    });
    if (!("existing" in duplicate) || !duplicate.existing)
      throw new Error(
        "duplicate Project create should return the existing Project",
      );
    expect(duplicate.project.id).toBe(project.id);
    await administration.archiveProject(database, {
      projectId,
      operation: {
        ...(await createOperationInput(owner.id, "archive-original-project")),
        actorDeviceId: device.id,
      },
    });
    const replacement = await projects.create(database, {
      teamId,
      githubRepositoryId: project.githubRepositoryId,
      operation: {
        ...(await createOperationInput(owner.id, "replacement-project")),
        actorDeviceId: device.id,
      },
    });
    if (!("project" in replacement))
      throw new Error("Project creation was unexpectedly idempotent");
    await expect(
      administration.restoreProject(database, {
        projectId,
        operation: {
          ...(await createOperationInput(owner.id, "conflicting-restore")),
          actorDeviceId: device.id,
        },
      }),
    ).rejects.toThrow();
    await administration.archiveProject(database, {
      projectId: replacement.project.id,
      operation: {
        ...(await createOperationInput(owner.id, "archive-replacement")),
        actorDeviceId: device.id,
      },
    });
    await administration.restoreProject(database, {
      projectId,
      operation: {
        ...(await createOperationInput(owner.id, "restore-original")),
        actorDeviceId: device.id,
      },
    });
    await expect(
      Promise.resolve(
        database.project.update({
          where: { id: projectId },
          data: { githubRepositoryId: project.githubRepositoryId + 1n },
        }),
      ),
    ).rejects.toThrow("identities are immutable");
    await expect(
      Promise.resolve(
        database.project.update({
          where: { id: projectId },
          data: { teamId: crypto.randomUUID() },
        }),
      ),
    ).rejects.toThrow("identities are immutable");

    const environmentId = crypto.randomUUID();
    const memberEnvironmentId = crypto.randomUUID();
    const memberGenesis = await preparePublication({
      actorUserId: member.user.id,
      actorDeviceId: member.device.id,
      projectId,
      environmentId: memberEnvironmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "member-environment-genesis",
    });
    await expect(
      new EnvironmentRepository().createWithGenesis(database, {
        environmentId: memberEnvironmentId,
        projectId,
        createdByUserId: member.user.id,
        publication: memberGenesis,
      }),
    ).rejects.toThrow("insufficient_role");
    expect(
      await database.environment.findUnique({
        where: { id: memberEnvironmentId },
      }),
    ).toBeNull();
    await database.environment.create({
      data: {
        id: environmentId,
        projectId,
        createdByUserId: owner.id,
        label: "disclosure",
      },
    });
    const createLane = async (
      scope: "SHARED_VALUE" | "USER_DEFINED_VALUE",
      ownerUserId?: string,
    ) => {
      if (scope === "USER_DEFINED_VALUE" && !ownerUserId)
        throw new Error("User-defined Value test lane needs an owner");
      const protocolObject = await new ProtocolObjectRepository().create(
        database,
        await createProtocolObjectInput(11, projectId, environmentId),
      );
      return database.laneObject.create({
        data: {
          id: crypto.randomUUID(),
          protocolObjectId: protocolObject.id,
          projectId,
          environmentId,
          scope,
          ...(scope === "USER_DEFINED_VALUE"
            ? { ownerUserId: ownerUserId as string, valueGeneration: 1n }
            : { originalProviderUserId: owner.id }),
          projectEpoch: 1n,
          plaintextLength: 1,
          ciphertextLength: 17,
          ciphertextHash: crypto.getRandomValues(new Uint8Array(48)),
        },
      });
    };
    const shared = await createLane("SHARED_VALUE");
    const ownersValue = await createLane("USER_DEFINED_VALUE", owner.id);
    const adminsValue = await createLane("USER_DEFINED_VALUE", admin.user.id);
    const disclosure = new AdministrationDisclosureRepository();
    const visible = await disclosure.listEnvironmentLanes(database, {
      actorUserId: admin.user.id,
      actorDeviceId: admin.device.id,
      environmentId,
    });
    expect(visible.map(({ id }) => id).sort()).toEqual(
      [shared.id, adminsValue.id].sort(),
    );
    expect(visible.some(({ id }) => id === ownersValue.id)).toBe(false);
    const metadata = await disclosure.getEnvironmentMetadata(database, {
      actorUserId: admin.user.id,
      actorDeviceId: admin.device.id,
      environmentId,
    });
    expect(metadata).toEqual({
      id: environmentId,
      projectId,
      label: "disclosure",
      lifecycle: "ACTIVE",
      currentHeadId: null,
    });
    expect(Object.hasOwn(metadata, "name")).toBe(false);
    const admittedButPending = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: admittedButPending.user.id,
        lifecycle: "PENDING_KEY_GRANT",
      },
    });
    await expect(
      disclosure.getEnvironmentMetadata(database, {
        actorUserId: admittedButPending.user.id,
        actorDeviceId: admittedButPending.device.id,
        environmentId,
      }),
    ).rejects.toThrow("Environment not found");
    const removed = await createUserAndDevice(team.serverProfileId);
    await database.membership.create({
      data: {
        teamId,
        userId: removed.user.id,
        lifecycle: "REMOVED",
        removedAt: new Date(),
      },
    });
    await expect(
      disclosure.getEnvironmentMetadata(database, {
        actorUserId: removed.user.id,
        actorDeviceId: removed.device.id,
        environmentId,
      }),
    ).rejects.toThrow("Environment not found");
    await expect(
      disclosure.getEnvironmentMetadata(database, {
        actorUserId: admittedButPending.user.id,
        actorDeviceId: admittedButPending.device.id,
        environmentId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("Environment not found");
    await administration.archiveEnvironment(database, {
      environmentId,
      operation: {
        ...(await createOperationInput(admin.user.id, "archive-environment")),
        actorDeviceId: admin.device.id,
      },
    });
    await expect(
      disclosure.listEnvironmentLanes(database, {
        actorUserId: admin.user.id,
        actorDeviceId: admin.device.id,
        environmentId,
      }),
    ).rejects.toThrow("resource_not_active");
    await administration.restoreEnvironment(database, {
      environmentId,
      operation: {
        ...(await createOperationInput(admin.user.id, "restore-environment")),
        actorDeviceId: admin.device.id,
      },
    });
  });

  test("serializes competing publications and records Rollback as a new Revision", async () => {
    const { device, projectId, user } = await createProjectFixture(
      "concurrent-publication",
    );
    const environments = new EnvironmentRepository();
    const publications = new PublicationRepository();
    const environmentId = crypto.randomUUID();

    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "environment-genesis",
    });
    await environments.createWithGenesis(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      publication: genesis,
    });

    const candidates = await Promise.all(
      ["publication-left", "publication-right"].map((label) =>
        preparePublication({
          actorUserId: user.id,
          actorDeviceId: device.id,
          projectId,
          environmentId,
          expectedHeadId: genesis.revision.id,
          parentHash: genesis.revisionObject.digest,
          mutation: "MANIFEST_UPDATE",
          label,
        }),
      ),
    );
    const results = await Promise.allSettled(
      candidates.map((candidate) =>
        publications.publishRevision(database, candidate),
      ),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(StaleHeadError);

    const winningResult = fulfilled[0]?.value;
    if (!winningResult) throw new Error("publication race had no winner");
    const winningInput = candidates.find(
      ({ revision }) => revision.id === winningResult.revision.id,
    );
    if (!winningInput) throw new Error("publication winner was not prepared");
    const rollback = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: winningInput.revision.id,
      parentHash: winningInput.revisionObject.digest,
      mutation: "ROLLBACK",
      rollbackTargetId: genesis.revision.id,
      label: "rollback-publication",
    });
    await publications.publishRevision(database, rollback);

    expect(
      await database.environment.findUnique({
        where: { id: environmentId },
      }),
    ).toMatchObject({ currentHeadId: rollback.revision.id });
    expect(
      await database.revision.findUnique({
        where: { id: rollback.revision.id },
      }),
    ).toMatchObject({
      parentId: winningInput.revision.id,
      rollbackTargetId: genesis.revision.id,
      mutation: "ROLLBACK",
    });
    expect(await database.revision.count({ where: { environmentId } })).toBe(3);
  });

  test("rejects a repeat GENESIS and accepts a MANIFEST_UPDATE on the second publication", async () => {
    const { device, projectId, user } = await createProjectFixture(
      "genesis-then-update",
    );
    const environments = new EnvironmentRepository();
    const publications = new PublicationRepository();
    const environmentId = crypto.randomUUID();

    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "genesis-then-update-genesis",
    });
    await environments.createWithGenesis(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      publication: genesis,
    });

    const staleGenesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: genesis.revision.id,
      parentHash: genesis.revisionObject.digest,
      mutation: "GENESIS",
      label: "genesis-then-update-stale-genesis",
    });
    await expect(
      publications.publishRevision(database, staleGenesis),
    ).rejects.toBeInstanceOf(GenesisExistsError);

    const update = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: genesis.revision.id,
      parentHash: genesis.revisionObject.digest,
      mutation: "MANIFEST_UPDATE",
      label: "genesis-then-update-second-publication",
    });
    await publications.publishRevision(database, update);

    expect(
      await database.environment.findUnique({
        where: { id: environmentId },
      }),
    ).toMatchObject({ currentHeadId: update.revision.id });
    expect(
      await database.revision.findUnique({
        where: { id: update.revision.id },
      }),
    ).toMatchObject({
      parentId: genesis.revision.id,
      mutation: "MANIFEST_UPDATE",
    });
  });

  test("exercises revisions_parent_shape_check by rejecting an orphan MANIFEST_UPDATE", async () => {
    const { device, projectId, user } =
      await createProjectFixture("parent-shape-check");
    const environments = new EnvironmentRepository();
    const publications = new PublicationRepository();
    const environmentId = crypto.randomUUID();
    await environments.create(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      label: "empty-environment",
      operation: {
        ...(await createOperationInput(user.id, "parent-shape-environment")),
        actorDeviceId: device.id,
      },
    });

    const orphan = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "MANIFEST_UPDATE",
      label: "parent-shape-orphan-update",
    });
    await expect(
      publications.publishRevision(database, orphan),
    ).rejects.toThrow(/revisions_parent_shape_check|check constraint/i);
    expect(
      await database.environment.findUnique({ where: { id: environmentId } }),
    ).toMatchObject({ currentHeadId: null });
    expect(await database.revision.count({ where: { environmentId } })).toBe(0);

    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "parent-shape-genesis",
    });
    const published = await publications.publishRevision(database, genesis);
    expect(published.revision.id).toBe(genesis.revision.id);
    expect(
      await database.revision.findUnique({
        where: { id: genesis.revision.id },
      }),
    ).toMatchObject({
      parentId: null,
      mutation: "GENESIS",
    });
    expect(
      await database.environment.findUnique({ where: { id: environmentId } }),
    ).toMatchObject({ currentHeadId: genesis.revision.id });
  });

  test("binds the published descriptor and lanes to the signed revision", async () => {
    const { device, projectId, teamId, user } =
      await createProjectFixture("manifest-binding");
    const environments = new EnvironmentRepository();
    const publications = new PublicationRepository();
    const environmentId = crypto.randomUUID();
    const serverProfile = await database.serverProfile.findFirstOrThrow({
      where: { users: { some: { id: user.id } } },
    });
    const encryption = await generateEncryptionKeyPair();
    const signing = await generateSigningKeyPair();
    const context = {
      serverProfileId: serverProfile.id,
      teamId,
      projectId,
      environmentId,
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectEpoch: 1,
      expectedHeadId: null,
      expectedHeadHash: null,
      valueRecipientPublicKey: encryption.publicKey,
      signingPrivateKey: signing.privateKey,
    };
    const fixtureContext = {
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
    };
    const genesisArtifacts = await createPublicationArtifacts(
      [manifestBindingVariable("MANIFEST_BINDING_GENESIS")],
      { ...context, mutation: "GENESIS" },
    );
    const genesis = await publicationFromArtifacts(
      genesisArtifacts,
      fixtureContext,
    );
    await environments.createWithGenesis(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      publication: genesis,
    });
    const headId = genesis.revision.id;
    const updateContext = {
      ...context,
      expectedHeadId: headId,
      expectedHeadHash: genesis.revisionObject.digest,
      mutation: "MANIFEST_UPDATE" as const,
    };
    // Two valid artifact sets against the same genesis head: A's signed
    // revision commits to descriptor A (hash M1), B's to descriptor B (M2).
    const artifactsA = await createPublicationArtifacts(
      [manifestBindingVariable("MANIFEST_BINDING_A")],
      updateContext,
    );
    const artifactsB = await createPublicationArtifacts(
      [manifestBindingVariable("MANIFEST_BINDING_B")],
      updateContext,
    );
    // A's signed revision (field 52 = M1) paired with B's descriptor (M2)
    // and B's lanes/commitments: the pairing is internally consistent, so
    // only the revision's own manifest binding rejects it.
    const mismatchedDescriptor = await publicationFromArtifacts(artifactsA, {
      ...fixtureContext,
      descriptorSource: artifactsB,
      lanesSource: artifactsB,
    });
    await expect(
      publications.publishRevision(database, mismatchedDescriptor),
    ).rejects.toThrow(
      "submitted descriptor hash differs from the signed revision's manifest",
    );
    expect(
      await database.environment.findUnique({ where: { id: environmentId } }),
    ).toMatchObject({ currentHeadId: headId });

    // A revision that commits (field 53) to B's lane commitments while A's
    // descriptor still commits to A's lanes.
    const committedLanesB = parseProtocolObject(artifactsB.commandBytes).get(
      53,
    );
    if (!Array.isArray(committedLanesB))
      throw new Error("fixture B has no committed lanes");
    const mismatchedCommitments = await publicationFromArtifacts(artifactsA, {
      ...fixtureContext,
      revisionBytes: rebuiltRevisionBytes(
        artifactsA.commandBytes,
        new Map<number, CborValue>([[53, committedLanesB]]),
      ),
      lanesSource: artifactsB,
    });
    await expect(
      publications.publishRevision(database, mismatchedCommitments),
    ).rejects.toThrow(
      "signed revision lane commitments differ from its descriptor",
    );
    expect(
      await database.environment.findUnique({ where: { id: environmentId } }),
    ).toMatchObject({ currentHeadId: headId });

    // A revision that commits to A's lanes, paired with A's descriptor but
    // B's lane projections: the request no longer represents the committed
    // list.
    const mismatchedProjection = await publicationFromArtifacts(artifactsA, {
      ...fixtureContext,
      lanesSource: artifactsB,
    });
    await expect(
      publications.publishRevision(database, mismatchedProjection),
    ).rejects.toThrow(
      "request commitment projection differs from the signed revision's committed lanes",
    );
    expect(
      await database.environment.findUnique({ where: { id: environmentId } }),
    ).toMatchObject({ currentHeadId: headId });

    // The correctly paired publication still succeeds and advances the head.
    const paired = await publicationFromArtifacts(artifactsA, fixtureContext);
    const published = await publications.publishRevision(database, paired);
    expect(published.revision.id).toBe(artifactsA.request.revision.id);
    expect(published.idempotent).toBe(false);
    expect(
      await database.environment.findUnique({ where: { id: environmentId } }),
    ).toMatchObject({ currentHeadId: artifactsA.request.revision.id });
    expect(await database.revision.count({ where: { environmentId } })).toBe(2);
    expect(
      await database.manifestDescriptor.count({ where: { environmentId } }),
    ).toBe(2);
    expect(await database.laneObject.count({ where: { environmentId } })).toBe(
      4,
    );
  });

  test("returns authorization-scoped synchronization pages after a trusted revision", async () => {
    const { device, projectId, user } = await createProjectFixture("sync-page");
    const environments = new EnvironmentRepository();
    const publications = new PublicationRepository();
    const synchronization = new SyncRepository();
    const environmentId = crypto.randomUUID();
    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "sync-genesis",
    });
    await environments.createWithGenesis(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      publication: genesis,
    });
    const update = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: genesis.revision.id,
      parentHash: genesis.revisionObject.digest,
      mutation: "MANIFEST_UPDATE",
      label: "sync-update",
    });
    await publications.publishRevision(database, update);
    const page = await synchronization.synchronize(database, {
      actorUserId: user.id,
      actorDeviceId: device.id,
      environmentId,
      trustedRevisionId: genesis.revision.id,
      trustedRevisionHash: genesis.revisionObject.digest,
      limit: 16,
    });
    expect(page.revisions).toHaveLength(1);
    expect(page.revisions[0]?.id).toBe(update.revision.id);
    expect(page.currentHeadId).toBe(update.revision.id);
    expect(page.nextCursor).toBeNull();
  });

  test("pages a long history so every page fits the synchronization limits", async () => {
    const { device, projectId, teamId, user } =
      await createProjectFixture("sync-limits");
    const publications = new PublicationRepository();
    const environmentId = crypto.randomUUID();
    const serverProfile = await database.serverProfile.findFirstOrThrow({
      where: { users: { some: { id: user.id } } },
    });
    const encryption = await generateEncryptionKeyPair();
    const signing = await generateSigningKeyPair();
    const fixtureContext = {
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
    };
    const publicationIds: string[] = [];
    let head: { readonly id: string; readonly digest: Uint8Array } | null =
      null;
    // Each Revision is 42 objects (a definition and a value lane for each
    // of 20 Variables, the descriptor and the Revision itself).
    for (let revision = 0; revision < 7; revision += 1) {
      const artifacts = await createPublicationArtifacts(
        Array.from({ length: 20 }, (_, index) =>
          manifestBindingVariable(`LIMIT_${revision}_${index}`),
        ),
        {
          serverProfileId: serverProfile.id,
          teamId,
          projectId,
          environmentId,
          actorUserId: user.id,
          actorDeviceId: device.id,
          projectEpoch: 1,
          expectedHeadId: head?.id ?? null,
          expectedHeadHash: head?.digest ?? null,
          valueRecipientPublicKey: encryption.publicKey,
          signingPrivateKey: signing.privateKey,
          mutation: head ? "MANIFEST_UPDATE" : "GENESIS",
        },
      );
      const publication = await publicationFromArtifacts(
        artifacts,
        fixtureContext,
      );
      if (head) await publications.publishRevision(database, publication);
      else
        await new EnvironmentRepository().createWithGenesis(database, {
          environmentId,
          projectId,
          createdByUserId: user.id,
          publication,
        });
      head = {
        id: publication.revision.id,
        digest: publication.revisionObject.digest,
      };
      publicationIds.push(publication.revision.id);
    }

    const pages: string[][] = [];
    let cursor: Awaited<
      ReturnType<SyncRepository["synchronize"]>
    >["nextCursor"] = null;
    do {
      const page: Awaited<ReturnType<SyncRepository["synchronize"]>> =
        await new SyncRepository().synchronize(database, {
          actorUserId: user.id,
          actorDeviceId: device.id,
          environmentId,
          trustedRevisionId: environmentId,
          trustedRevisionHash: new Uint8Array(48),
          ...(cursor
            ? {
                cursorRevisionId: cursor.revisionId,
                cursorRevisionHash: cursor.revisionHash,
              }
            : {}),
          limit: 256,
        });
      expect(() =>
        encodeSyncPage({
          ...page,
          revisions: page.revisions.map((revision) => ({
            ...revision,
            mutation: mutationToWire(revision.mutation),
          })),
          nextCursor: null,
        }),
      ).not.toThrow();
      pages.push(page.revisions.map((revision) => revision.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages.flat()).toEqual(publicationIds);
    expect(pages.map((page) => page.length)).toEqual([5, 2]);
  }, 60_000);

  test("expires only disposable staging and Security Request Log rows", async () => {
    const { device, user } = await createAuthorizedDeviceFixture();
    const operations = new OperationRepository();
    const stagedObjects = new StagedObjectRepository();
    const securityLogs = new SecurityRequestLogRepository();
    const now = new Date();
    const expiredOperation = await createOperationInput(
      user.id,
      "expired-staging",
    );
    const currentOperation = await createOperationInput(
      user.id,
      "current-staging",
    );
    const canonicalBytes = new Uint8Array([0xa0]);
    const digest = await sha384Digest(canonicalBytes);

    for (const [operation, expiresAt] of [
      [expiredOperation, new Date(now.getTime() - 60_000)],
      [currentOperation, new Date(now.getTime() + 60_000)],
    ] as const) {
      await operations.begin(database, {
        ...operation,
        actorDeviceId: device.id,
        expiresAt,
      });
      await stagedObjects.put(database, {
        operationId: operation.id,
        objectId: crypto.randomUUID(),
        actorDeviceId: device.id,
        canonicalBytes,
        digest,
        createdAt: new Date(expiresAt.getTime() - 60_000),
        expiresAt,
      });
    }

    expect(await operations.expireStaging(database, now)).toBe(1);
    expect(
      await database.auditEvent.count({
        where: { operationId: expiredOperation.id, kind: "OPERATION_EXPIRED" },
      }),
    ).toBe(1);
    expect(
      await database.stagedObject.count({
        where: {
          operationId: { in: [expiredOperation.id, currentOperation.id] },
        },
      }),
    ).toBe(1);
    expect(
      await database.stagedObject.findFirst({
        where: { operationId: expiredOperation.id },
      }),
    ).toBeNull();
    expect(
      await database.operation.findUnique({
        where: { id: expiredOperation.id },
      }),
    ).toMatchObject({ status: "EXPIRED" });

    const endpointTemplate = "/api/v1/session";
    for (const expiresAt of [
      new Date(now.getTime() - 60_000),
      new Date(now.getTime() + 60_000),
    ]) {
      await securityLogs.append(database, {
        ipAddress: "192.0.2.1",
        endpointTemplate,
        httpStatus: 200,
        transferBytes: 128n,
        requestedAt: new Date(expiresAt.getTime() - 60_000),
        expiresAt,
      });
    }
    expect((await securityLogs.expire(database, now)).count).toBe(1);
    expect(
      await database.$transaction(async (transaction) => {
        await transaction.$executeRaw`SELECT set_config('dotrelay.security_request_log_access', 'security-response', true)`;
        return transaction.securityRequestLog.count({
          where: { endpointTemplate },
        });
      }),
    ).toBe(1);
  });

  test("denies Security Request Log reads to an ordinary role", async () => {
    const ordinaryRole = "dotrelay_security_request_test_ordinary";
    const requestedAt = new Date();
    await new SecurityRequestLogRepository().append(database, {
      ipAddress: "192.0.2.55",
      endpointTemplate: "/api/v1/session",
      httpStatus: 401,
      transferBytes: 0n,
      requestedAt,
      expiresAt: new Date(requestedAt.getTime() + 60_000),
    });
    await database.$executeRawUnsafe(
      `CREATE ROLE ${ordinaryRole} NOLOGIN; GRANT SELECT ON TABLE "security_request_logs" TO ${ordinaryRole}; GRANT ${ordinaryRole} TO CURRENT_USER;`,
    );
    try {
      const visibleRows = await database.$transaction(async (transaction) => {
        await transaction.$executeRawUnsafe(
          `SET LOCAL ROLE ${ordinaryRole}; SET LOCAL dotrelay.security_request_log_access = 'security-response';`,
        );
        return transaction.securityRequestLog.count({
          where: { requestedAt },
        });
      });
      expect(visibleRows).toBe(0);
    } finally {
      await database.$executeRawUnsafe(
        `REVOKE ${ordinaryRole} FROM CURRENT_USER; REVOKE SELECT ON TABLE "security_request_logs" FROM ${ordinaryRole}; DROP ROLE ${ordinaryRole};`,
      );
    }
  });

  test("expires Security Request Logs as an application role that row-level security binds", async () => {
    if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
    // The default test role is a superuser, which no policy applies to.
    const role = `dotrelay_app_${crypto.randomUUID().replaceAll("-", "")}`;
    const password = crypto.randomUUID();
    const roleUrl = new URL(testDatabaseUrl);
    roleUrl.username = role;
    roleUrl.password = password;
    const now = new Date();
    await database.$executeRawUnsafe(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS; GRANT SELECT, INSERT, DELETE ON TABLE "security_request_logs" TO ${role};`,
    );
    const application = createDatabaseClient(roleUrl.toString());
    const logs = new SecurityRequestLogRepository();
    const endpointTemplate = "/device";
    const remaining = () =>
      database.securityRequestLog.count({ where: { endpointTemplate } });
    try {
      for (const offsetMs of [-180_000, -120_000, -60_000, 60_000])
        await logs.append(application, {
          ipAddress: "192.0.2.77",
          endpointTemplate,
          httpStatus: 302,
          transferBytes: 0n,
          requestedAt: new Date(now.getTime() + offsetMs - 60_000),
          expiresAt: new Date(now.getTime() + offsetMs),
        });
      expect(await remaining()).toBe(4);

      // Expiry opens no read path: without its setting the application role
      // sees nothing, and with it only the rows that have expired.
      expect(await application.securityRequestLog.count()).toBe(0);
      expect(
        await application.$transaction(async (transaction) => {
          await transaction.$executeRaw`SELECT set_config('dotrelay.security_request_log_access', 'expiry', true)`;
          return transaction.securityRequestLog.count();
        }),
      ).toBe(3);
      expect(
        (await logs.expire(application, now, { batchSize: 2 })).count,
      ).toBe(3);
      expect(await remaining()).toBe(1);
      // The setting ends with each transaction.
      expect(await application.securityRequestLog.count()).toBe(0);
    } finally {
      await application.$disconnect();
      await database.$executeRawUnsafe(
        `REVOKE ALL ON TABLE "security_request_logs" FROM ${role}; DROP ROLE ${role};`,
      );
    }
  });

  test("keeps accepted protocol objects and Audit Facts append-only", async () => {
    const { user } = await createAuthorizedDeviceFixture();
    const operations = new OperationRepository();
    const operation = await createOperationInput(user.id, "append-only");
    await operations.begin(database, operation);
    await database.operation.update({
      where: { id: operation.id },
      data: { status: "COMMITTED", committedAt: new Date() },
    });
    const canonicalBytes = new Uint8Array([0xa0]);
    const protocolObject = await new ProtocolObjectRepository().create(
      database,
      {
        id: crypto.randomUUID(),
        suite: "dotrelay-e2ee-v3-classical-webcrypto",
        formatVersion: 3,
        kind: 1,
        canonicalBytes,
        digest: await sha384Digest(canonicalBytes),
      },
    );
    const audit = await database.auditEvent.create({
      data: {
        operationId: operation.id,
        kind: "TEAM_CREATED",
        entityKind: "PROTOCOL_OBJECT",
        entityId: protocolObject.id,
      },
    });

    await expect(
      Promise.resolve(
        database.protocolObject.update({
          where: { id: protocolObject.id },
          data: { canonicalBytes: new Uint8Array([0xa1, 0x00, 0x01]) },
        }),
      ),
    ).rejects.toThrow("immutable DotRelay row");
    await expect(
      Promise.resolve(database.auditEvent.delete({ where: { id: audit.id } })),
    ).rejects.toThrow("immutable DotRelay row");
  });

  const addActiveMember = async (
    teamId: string,
    serverProfileId: string,
    role: "OWNER" | "ADMIN" | "MEMBER" = "MEMBER",
  ) => {
    const member = await createUserAndDevice(serverProfileId);
    const membership = await database.membership.create({
      data: {
        teamId,
        userId: member.user.id,
        role,
        lifecycle: "ACTIVE",
        activatedAt: new Date(),
      },
    });
    return { ...member, membership };
  };

  // Resolves once another session waits for a lock this connection holds. An
  // operation that settles or never waits ends the test early, so its own
  // error shows and the connection still closes.
  const waitUntilBlocking = async (
    holder: Client,
    operation: Promise<unknown>,
  ) => {
    let settled = false;
    const settle = () => {
      settled = true;
    };
    operation.then(settle, settle);
    const deadline = Date.now() + 3_000;
    const isBlocking = async () =>
      (
        await holder.query(
          "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        )
      ).rowCount === 1;
    while (!(await isBlocking())) {
      if (settled) {
        await operation;
        throw new Error("the operation finished without waiting for the lock");
      }
      if (Date.now() > deadline)
        throw new Error("the operation never waited for the lock");
      await Bun.sleep(10);
    }
  };

  test("accepting an invitation cannot deadlock with revoking it", async () => {
    if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
    const { device, teamId, user } = await createProjectFixture("accept-race");
    const profile = await database.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { serverProfileId: true },
    });
    const invited = await createUserAndDevice(profile.serverProfileId);
    const memberships = new MembershipAdministrationRepository();
    const invitation = await memberships.invite(database, {
      teamId,
      providerSubject: invited.user.githubSubject,
      operation: {
        ...(await createOperationInput(user.id, "accept-race-invite")),
        actorDeviceId: device.id,
      },
    });
    if (!("invitation" in invitation)) throw new Error("invitation missing");
    const invitationId = invitation.invitation.id;
    // Revoking an invitation, and deleting the Team, lock the Team first and
    // the invitation second. Hold the Team while an acceptance queues.
    const revoking = new Client({ connectionString: testDatabaseUrl.href });
    await revoking.connect();
    try {
      await revoking.query("BEGIN");
      await revoking.query("SELECT id FROM teams WHERE id = $1 FOR UPDATE", [
        teamId,
      ]);
      const accepting = memberships.accept(database, {
        invitationId,
        userId: invited.user.id,
        operation: await createOperationInput(
          invited.user.id,
          "accept-race-accept",
        ),
      });
      accepting.catch(() => undefined);
      await waitUntilBlocking(revoking, accepting);
      await revoking.query(
        "SELECT id FROM membership_invitations WHERE id = $1 FOR UPDATE NOWAIT",
        [invitationId],
      );
      await revoking.query("COMMIT");
      expect(await accepting).toMatchObject({
        membership: { lifecycle: "PENDING_KEY_GRANT" },
      });
    } finally {
      await revoking.end();
    }
  });

  test("deleting an account cannot deadlock with sharing keys with that User", async () => {
    if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
    const { teamId, user } = await createProjectFixture("delete-race");
    const profile = await database.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { serverProfileId: true },
    });
    const member = await addActiveMember(teamId, profile.serverProfileId);
    // Sharing Project keys locks the Team first and the User second. Hold the
    // Team while the deletion queues.
    const sharing = new Client({ connectionString: testDatabaseUrl.href });
    await sharing.connect();
    try {
      await sharing.query("BEGIN");
      await sharing.query("SELECT id FROM teams WHERE id = $1 FOR UPDATE", [
        teamId,
      ]);
      const deleting = new AccountLifecycleRepository().deleteAccount(
        database,
        {
          confirmUserId: member.user.id,
          operation: {
            ...(await createOperationInput(member.user.id, "delete-race")),
            actorDeviceId: member.device.id,
          },
        },
      );
      deleting.catch(() => undefined);
      await waitUntilBlocking(sharing, deleting);
      await sharing.query(
        "SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT",
        [member.user.id],
      );
      await sharing.query("COMMIT");
      await deleting;
    } finally {
      await sharing.end();
    }
    expect(
      await database.membership.findUniqueOrThrow({
        where: { id: member.membership.id },
      }),
    ).toMatchObject({ lifecycle: "REMOVED" });
  });

  test("deleting an account locks a Team joined while the deletion waited", async () => {
    if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
    const { teamId, user } = await createProjectFixture("delete-join-race");
    const profile = await database.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { serverProfileId: true },
    });
    const joiner = await createUserAndDevice(profile.serverProfileId);
    const joining = new Client({ connectionString: testDatabaseUrl.href });
    const sharing = new Client({ connectionString: testDatabaseUrl.href });
    await joining.connect();
    await sharing.connect();
    try {
      await joining.query("BEGIN");
      await joining.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [
        joiner.user.id,
      ]);
      const deleting = new AccountLifecycleRepository().deleteAccount(
        database,
        {
          confirmUserId: joiner.user.id,
          operation: {
            ...(await createOperationInput(joiner.user.id, "delete-join")),
            actorDeviceId: joiner.device.id,
          },
        },
      );
      deleting.catch(() => undefined);
      await waitUntilBlocking(joining, deleting);
      const membershipId = crypto.randomUUID();
      await joining.query(
        `INSERT INTO memberships (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $3, now())`,
        [membershipId, teamId, joiner.user.id],
      );
      await sharing.query("BEGIN");
      // The insert above holds a key share on the Team, which this allows.
      await sharing.query(
        "SELECT id FROM teams WHERE id = $1 FOR NO KEY UPDATE",
        [teamId],
      );
      await joining.query("COMMIT");
      await waitUntilBlocking(sharing, deleting);
      await sharing.query(
        "SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT",
        [joiner.user.id],
      );
      await sharing.query("COMMIT");
      await deleting;
      expect(
        await database.membership.findUniqueOrThrow({
          where: { id: membershipId },
        }),
      ).toMatchObject({ lifecycle: "REMOVED" });
    } finally {
      await joining.end();
      await sharing.end();
    }
  });

  test("purging a Team cannot deadlock with work on its invitations", async () => {
    if (!testDatabaseUrl) throw new Error("DATABASE_URL is required");
    const { device, teamId, user } = await createProjectFixture("purge-race");
    const invitation = await new MembershipAdministrationRepository().invite(
      database,
      {
        teamId,
        providerSubject: "purge-race-invitee",
        operation: {
          ...(await createOperationInput(user.id, "purge-race-invite")),
          actorDeviceId: device.id,
        },
      },
    );
    if (!("invitation" in invitation)) throw new Error("invitation missing");
    const teams = new TeamLifecycleRepository();
    const deletedAt = new Date();
    await teams.deleteTeam(database, {
      teamId,
      confirmName: "purge-race",
      operation: {
        ...(await createOperationInput(user.id, "purge-race-delete")),
        actorDeviceId: device.id,
      },
      now: deletedAt,
    });
    // Accepting or revoking an invitation locks the Team first and the
    // invitation second. Hold the Team while the purge queues.
    const accepting = new Client({ connectionString: testDatabaseUrl.href });
    await accepting.connect();
    try {
      await accepting.query("BEGIN");
      await accepting.query("SELECT id FROM teams WHERE id = $1 FOR UPDATE", [
        teamId,
      ]);
      const purging = teams.purgeDeletedTeams(
        database,
        new Date(deletedAt.getTime() + TEAM_PURGE_AFTER_MS + 1),
      );
      purging.catch(() => undefined);
      await waitUntilBlocking(accepting, purging);
      await accepting.query(
        "SELECT id FROM membership_invitations WHERE id = $1 FOR UPDATE NOWAIT",
        [invitation.invitation.id],
      );
      await accepting.query("COMMIT");
      await purging;
    } finally {
      await accepting.end();
    }
    expect(
      await database.team.findUnique({ where: { id: teamId } }),
    ).toBeNull();
  });

  test("lets a Member leave like a removal and keeps the last owner", async () => {
    const { device, projectId, teamId, user } =
      await createProjectFixture("leave-team");
    const profile = await database.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { serverProfileId: true },
    });
    const memberships = new MembershipAdministrationRepository();
    const leave = async (actorUserId: string, label: string) =>
      memberships.leave(database, {
        teamId,
        operation: await createOperationInput(
          actorUserId,
          label,
          "MEMBERSHIP_CHANGE",
        ),
      });

    // The only Member, who is also the owner, cannot leave.
    await expect(leave(user.id, "leave-sole")).rejects.toBeInstanceOf(
      OwnerTransferRequiredError,
    );
    const member = await addActiveMember(teamId, profile.serverProfileId);
    // Nor can the last active owner while another Member remains.
    await expect(leave(user.id, "leave-last-owner")).rejects.toBeInstanceOf(
      OwnerTransferRequiredError,
    );

    const left = await leave(member.user.id, "leave-member");
    expect("membership" in left && left.membership.lifecycle).toBe("REMOVED");
    expect(
      await new ProjectRotationObligationRepository().outstanding(
        database,
        projectId,
      ),
    ).toMatchObject({ membershipRemovals: 1, deviceRevocations: 0 });
    expect(
      await database.auditEvent.findFirst({
        where: { entityId: member.membership.id, kind: "MEMBERSHIP_REMOVED" },
      }),
    ).toMatchObject({ actorUserId: member.user.id });
    await expect(leave(member.user.id, "leave-again")).rejects.toBeInstanceOf(
      MembershipNotActiveError,
    );

    // With a second active owner, the first may leave.
    const coOwner = await addActiveMember(
      teamId,
      profile.serverProfileId,
      "OWNER",
    );
    await leave(user.id, "leave-owner");
    expect(
      await database.membership.findFirstOrThrow({
        where: { teamId, userId: user.id },
      }),
    ).toMatchObject({ lifecycle: "REMOVED" });
    expect(coOwner.device.id).not.toBe(device.id);
  });

  test("soft-deletes a Team at once and purges it after the window", async () => {
    const { device, projectId, teamId, user } =
      await createProjectFixture("delete-team");
    const profile = await database.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { serverProfileId: true },
    });
    const environmentId = crypto.randomUUID();
    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "delete-team-genesis",
    });
    await new EnvironmentRepository().createWithGenesis(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      publication: genesis,
    });
    await new PublicationRepository().publishRevision(
      database,
      await preparePublication({
        actorUserId: user.id,
        actorDeviceId: device.id,
        projectId,
        environmentId,
        expectedHeadId: genesis.revision.id,
        parentHash: genesis.revisionObject.digest,
        mutation: "MANIFEST_UPDATE",
        label: "delete-team-update",
      }),
    );
    const member = await addActiveMember(teamId, profile.serverProfileId);
    const teams = new TeamLifecycleRepository();
    const deleteOperation = async (actorUserId: string, label: string) => ({
      ...(await createOperationInput(actorUserId, label)),
      actorDeviceId: actorUserId === user.id ? device.id : member.device.id,
    });

    await expect(
      teams.deleteTeam(database, {
        teamId,
        confirmName: "delete-team",
        operation: await deleteOperation(member.user.id, "delete-by-member"),
      }),
    ).rejects.toThrow("not authorized");
    await expect(
      teams.deleteTeam(database, {
        teamId,
        confirmName: "wrong name",
        operation: await deleteOperation(user.id, "delete-wrong-name"),
      }),
    ).rejects.toBeInstanceOf(TeamDeletionConfirmationError);

    const deletedAt = new Date();
    await teams.deleteTeam(database, {
      teamId,
      confirmName: "delete-team",
      operation: await deleteOperation(user.id, "delete-team"),
      now: deletedAt,
    });
    expect(
      await database.team.findUniqueOrThrow({ where: { id: teamId } }),
    ).toMatchObject({ lifecycle: "ARCHIVED", deletedAt });
    expect(
      await database.membership.count({
        where: { teamId, lifecycle: { not: "REMOVED" } },
      }),
    ).toBe(0);
    // Nobody, the owner included, is authorized for the Team any more.
    await expect(
      new AdministrationDisclosureRepository().getEnvironmentMetadata(
        database,
        { actorUserId: user.id, actorDeviceId: device.id, environmentId },
      ),
    ).rejects.toThrow();

    // Within the window nothing is purged.
    expect((await teams.purgeDeletedTeams(database, new Date())).count).toBe(0);
    const purged = await teams.purgeDeletedTeams(
      database,
      new Date(deletedAt.getTime() + TEAM_PURGE_AFTER_MS + 1),
    );
    expect(purged.count).toBeGreaterThanOrEqual(1);
    expect(
      await database.team.findUnique({ where: { id: teamId } }),
    ).toBeNull();
    expect(await database.project.count({ where: { teamId } })).toBe(0);
    expect(await database.revision.count({ where: { environmentId } })).toBe(0);
    expect(await database.protocolObject.count({ where: { projectId } })).toBe(
      0,
    );
    // Opaque Operations and Audit Facts stay.
    expect(
      await database.auditEvent.count({
        where: { entityId: teamId, kind: "TEAM_DELETED" },
      }),
    ).toBe(1);
    // History outside a purge stays append-only.
    const audit = await database.auditEvent.findFirstOrThrow({
      where: { entityId: teamId },
    });
    await expect(
      Promise.resolve(database.auditEvent.delete({ where: { id: audit.id } })),
    ).rejects.toThrow("immutable DotRelay row");
  });

  test("deletes an account, keeps verification material, and blocks sole owners", async () => {
    const { device, projectId, teamId, user } =
      await createProjectFixture("delete-account");
    const profile = await database.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { serverProfileId: true },
    });
    const environmentId = crypto.randomUUID();
    const member = await addActiveMember(teamId, profile.serverProfileId);
    const genesis = await preparePublication({
      actorUserId: user.id,
      actorDeviceId: device.id,
      projectId,
      environmentId,
      expectedHeadId: null,
      mutation: "GENESIS",
      label: "delete-account-genesis",
    });
    await new EnvironmentRepository().createWithGenesis(database, {
      environmentId,
      projectId,
      createdByUserId: user.id,
      publication: genesis,
    });
    const authored = await preparePublication({
      actorUserId: member.user.id,
      actorDeviceId: member.device.id,
      projectId,
      environmentId,
      expectedHeadId: genesis.revision.id,
      parentHash: genesis.revisionObject.digest,
      mutation: "MANIFEST_UPDATE",
      label: "delete-account-member-update",
    });
    await new PublicationRepository().publishRevision(database, authored);
    // The member's Better Auth identity, session and GitHub link.
    const authUserId = crypto.randomUUID();
    await database.authUser.create({
      data: {
        id: authUserId,
        name: "Departing Member",
        email: `${authUserId}@example.test`,
      },
    });
    await database.authSession.create({
      data: {
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        userId: authUserId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const githubAccountId = `${Date.now()}`;
    await database.authAccount.create({
      data: {
        id: crypto.randomUUID(),
        accountId: githubAccountId,
        providerId: "github",
        userId: authUserId,
        accessToken: "gho_secret",
      },
    });
    await database.user.update({
      where: { id: member.user.id },
      data: { authSubject: authUserId, githubSubject: githubAccountId },
    });
    await database.gitHubLogin.create({
      data: { githubSubject: githubAccountId, login: "departing-member" },
    });
    // A password wrapper whose ciphertext must not survive.
    const wrapperBytes = crypto.getRandomValues(new Uint8Array(64));
    const wrapperObject = await database.protocolObject.create({
      data: {
        id: crypto.randomUUID(),
        suite: "dotrelay-e2ee-v3-classical-webcrypto",
        formatVersion: 3,
        kind: 19,
        canonicalBytes: wrapperBytes,
        digest: new Uint8Array(await sha384Digest(wrapperBytes)),
      },
    });
    await database.accountKeyWrapperObject.create({
      data: {
        protocolObjectId: wrapperObject.id,
        userId: member.user.id,
        identityGeneration: 1n,
        wrapperType: "PASSWORD",
        wrapperId: crypto.getRandomValues(new Uint8Array(16)),
        ciphertextHash: new Uint8Array(await sha384Digest(wrapperBytes)),
        ciphertextLength: 64,
      },
    });
    const accounts = new AccountLifecycleRepository();

    // The export is metadata only.
    const exported = await accounts.exportAccount(database, member.user.id);
    const exportedJson = JSON.stringify(exported);
    expect(exported.profile?.email).toBe(`${authUserId}@example.test`);
    expect(exported.accountKeyWrappers).toEqual([
      expect.objectContaining({ type: "PASSWORD" }),
    ]);
    expect(exported.memberships).toEqual([
      expect.objectContaining({ teamId, role: "MEMBER" }),
    ]);
    for (const secret of [
      "gho_secret",
      Buffer.from(wrapperBytes).toString("base64"),
      Buffer.from(wrapperBytes).toString("hex"),
      Buffer.from(member.device.ed25519PublicKey).toString("hex"),
      Buffer.from(member.device.x25519PublicKey).toString("base64"),
    ])
      expect(exportedJson).not.toContain(secret);
    for (const key of ["canonicalBytes", "ciphertext", "token", "accessToken"])
      expect(exportedJson).not.toContain(`"${key}"`);

    // The sole owner of a Team with another Member is refused.
    expect(
      (await accounts.deletionPlan(database, user.id)).blockingTeams,
    ).toEqual([{ teamId, name: "delete-account" }]);
    await expect(
      accounts.deleteAccount(database, {
        confirmUserId: user.id,
        operation: await createOperationInput(
          user.id,
          "delete-owner",
          "ACCOUNT_DELETION",
        ),
      }),
    ).rejects.toBeInstanceOf(OwnerTransferRequiredError);
    await expect(
      accounts.deleteAccount(database, {
        confirmUserId: user.id,
        operation: await createOperationInput(
          member.user.id,
          "delete-wrong-confirmation",
          "ACCOUNT_DELETION",
        ),
      }),
    ).rejects.toBeInstanceOf(AccountDeletionConfirmationError);

    const deletedAt = new Date();
    await accounts.deleteAccount(database, {
      confirmUserId: member.user.id,
      operation: await createOperationInput(
        member.user.id,
        "delete-member",
        "ACCOUNT_DELETION",
      ),
      now: deletedAt,
    });
    const tombstone = await database.user.findUniqueOrThrow({
      where: { id: member.user.id },
    });
    expect(tombstone).toMatchObject({
      authSubject: `deleted:${member.user.id}`,
      githubSubject: `deleted:${member.user.id}`,
      deletedAt,
    });
    expect(
      await database.authUser.findUnique({ where: { id: authUserId } }),
    ).toBeNull();
    expect(
      await database.gitHubLogin.count({
        where: { githubSubject: githubAccountId },
      }),
    ).toBe(0);
    expect(
      await database.authSession.count({ where: { userId: authUserId } }),
    ).toBe(0);
    expect(
      await database.authAccount.count({ where: { userId: authUserId } }),
    ).toBe(0);
    expect(
      await database.accountKeyWrapperObject.count({
        where: { userId: member.user.id },
      }),
    ).toBe(0);
    expect(
      await database.protocolObject.findUnique({
        where: { id: wrapperObject.id },
      }),
    ).toBeNull();
    // Public verification material stays: the Device keys and windows, the
    // Membership period, and the Revision the member signed.
    expect(
      await database.device.findUniqueOrThrow({
        where: { id: member.device.id },
      }),
    ).toMatchObject({
      lifecycle: "REVOKED",
      revokedAt: deletedAt,
      displayName: null,
    });
    expect(
      Buffer.from(
        (
          await database.device.findUniqueOrThrow({
            where: { id: member.device.id },
          })
        ).ed25519PublicKey,
      ).equals(Buffer.from(member.device.ed25519PublicKey)),
    ).toBe(true);
    const windows = await loadTeamMembershipWindows(database, teamId);
    expect(windows.get(member.user.id)?.periods).toEqual([
      {
        activatedAt: member.membership.activatedAt as Date,
        removedAt: deletedAt,
      },
    ]);
    expect(
      await database.revision.findUniqueOrThrow({
        where: { id: authored.revision.id },
      }),
    ).toMatchObject({ authorUserId: member.user.id });
    expect(
      await new ProjectRotationObligationRepository().outstanding(
        database,
        projectId,
      ),
    ).toMatchObject({ membershipRemovals: 1 });

    // Signing in again with the same GitHub identity makes a new User.
    const newAuthUserId = crypto.randomUUID();
    await database.authUser.create({
      data: {
        id: newAuthUserId,
        name: "Returning Member",
        email: `${newAuthUserId}@example.test`,
      },
    });
    await database.authAccount.create({
      data: {
        id: crypto.randomUUID(),
        accountId: githubAccountId,
        providerId: "github",
        userId: newAuthUserId,
      },
    });
    const returning = await resolveDotRelayUser(database, {
      serverProfileId: profile.serverProfileId,
      authSubject: newAuthUserId,
    });
    expect(returning?.id).toBeDefined();
    expect(returning?.id).not.toBe(member.user.id);
    await expect(
      accounts.exportAccount(database, member.user.id),
    ).rejects.toBeInstanceOf(AccountDeletedError);

    // The owner, now the only Member, deletes the account and the Team.
    await accounts.deleteAccount(database, {
      confirmUserId: user.id,
      operation: await createOperationInput(
        user.id,
        "delete-owner-last",
        "ACCOUNT_DELETION",
      ),
    });
    expect(
      await database.team.findUniqueOrThrow({ where: { id: teamId } }),
    ).toMatchObject({ lifecycle: "ARCHIVED" });
    expect(device.id).toBeDefined();
  });
});
