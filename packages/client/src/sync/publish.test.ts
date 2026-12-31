import { describe, expect, test } from "bun:test";
import {
  CBOR_LIMITS,
  createProblem,
  exportSigningPublicKey,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  parseProtocolObject,
  type SyncPageWire,
  sha384,
} from "@dotrelay/contracts";
import {
  changedVariableIdsSinceBaseline,
  reconcilePublicationBaseline,
} from "./baseline";
import {
  createPublicationArtifacts,
  decodeSyncVariables,
  MAX_REVISION_VARIABLES,
  type PublicationContext,
  PublicationTooLargeError,
  type PublicationVariable,
  verifySyncPage,
} from "./publication";
import { PublicationUncertainError } from "./publication-recovery";
import {
  PartialPublicationError,
  planRevisions,
  publishVariables,
} from "./publish";
import type { ProtocolTransport } from "./transport";
import { ProtocolTransportError } from "./transport-error";

const ids = {
  serverProfileId: "11111111-1111-4111-8111-111111111111",
  teamId: "22222222-2222-4222-8222-222222222222",
  projectId: "33333333-3333-4333-8333-333333333333",
  environmentId: "44444444-4444-4444-8444-444444444444",
  actorUserId: "55555555-5555-4555-8555-555555555555",
  actorDeviceId: "66666666-6666-4666-8666-666666666666",
};

const variables = (
  count: number,
  overrides: Partial<PublicationVariable> = {},
): readonly PublicationVariable[] =>
  Array.from({ length: count }, (_, index) => ({
    id: crypto.randomUUID(),
    name: `VARIABLE_${index}`,
    description: "",
    ownership: "SHARED_VALUE" as const,
    value: `value-${index}`,
    required: true,
    hasDraftChange: true,
    ...overrides,
  }));

const signingKeys = await generateSigningKeyPair();
const encryptionKeys = await generateEncryptionKeyPair();
const signingPublicKey = await exportSigningPublicKey(signingKeys.publicKey);
const emptyEnvironment: PublicationContext = {
  ...ids,
  projectEpoch: 1,
  expectedHeadId: null,
  expectedHeadHash: null,
  mutation: "GENESIS",
  valueRecipientPublicKey: encryptionKeys.publicKey,
  signingPrivateKey: signingKeys.privateKey,
};

type StagedObject = Readonly<{ objectId: string; bytes: Uint8Array }>;

/**
 * An in-memory service with the real staging quota: every uncommitted object
 * of the User counts, the operation's command included.
 */
const createService = (
  hooks: Readonly<{
    readonly beforeStage?: (stagedSoFar: number) => void;
    readonly afterFinalize?: (revisionCount: number) => void;
  }> = {},
) => {
  const staged = new Map<string, StagedObject[]>();
  const revisions: SyncPageWire["revisions"][number][] = [];
  let stageCalls = 0;
  let cancelled = 0;
  const put = (operationId: string, object: StagedObject) => {
    const pending = [...staged.values()].flat();
    const bytes = pending.reduce((sum, item) => sum + item.bytes.length, 0);
    if (
      pending.length >= CBOR_LIMITS.maxStagingObjects ||
      bytes + object.bytes.length > CBOR_LIMITS.maxStagingBytes
    )
      throw new ProtocolTransportError(createProblem("payload_too_large"));
    staged.set(operationId, [...(staged.get(operationId) ?? []), object]);
  };
  const unused = () => Promise.reject(new Error("not used"));
  const transport: ProtocolTransport = {
    begin: async ({ operationId, commandBytes }) => {
      put(operationId, { objectId: "command", bytes: commandBytes });
      return {
        operationId,
        status: "STAGED",
        idempotent: false,
        expiresAt: "",
      };
    },
    stage: async ({ operationId, objectId, bytes }) => {
      hooks.beforeStage?.(stageCalls);
      stageCalls += 1;
      put(operationId, { objectId, bytes });
    },
    finalize: async ({ operationId, request }) => {
      const head = revisions.at(-1);
      if (request.expectedHeadId !== (head?.id ?? null))
        throw new ProtocolTransportError(createProblem("stale_head"));
      const objects = (staged.get(operationId) ?? []).filter(
        ({ objectId }) => objectId !== "command",
      );
      const revisionObject = objects.find(
        ({ objectId }) => objectId === request.revision.protocolObjectId,
      );
      if (!revisionObject) throw new Error("revision object is missing");
      const fields = parseProtocolObject(revisionObject.bytes);
      revisions.push({
        id: request.revision.id,
        digest: await sha384(revisionObject.bytes),
        parentId: head?.id ?? ids.environmentId,
        parentHash: head?.digest ?? new Uint8Array(48),
        mutation: fields.get(35) as number,
        projectEpoch: 1n,
        authoredAtMs: BigInt(request.revision.authoredAtMs),
        rollbackTargetId: null,
        objects: await Promise.all(
          objects.map(async ({ objectId, bytes }) => ({
            objectId,
            canonicalBytes: bytes,
            digest: await sha384(bytes),
          })),
        ),
      });
      staged.delete(operationId);
      hooks.afterFinalize?.(revisions.length);
      return { revisionId: request.revision.id };
    },
    cancel: async ({ operationId }) => {
      cancelled += 1;
      staged.delete(operationId);
    },
    epochRotate: unused,
    sync: unused,
    syncAll: unused,
  };
  const page = (): SyncPageWire => ({
    environmentId: ids.environmentId,
    trustedRevisionId: ids.environmentId,
    trustedRevisionHash: new Uint8Array(48),
    currentHeadId: revisions.at(-1)?.id ?? null,
    currentHeadHash: revisions.at(-1)?.digest ?? null,
    projectEpoch: 1n,
    revisions: [...revisions],
    nextCursor: null,
  });
  return {
    transport,
    revisions,
    page,
    cancelled: () => cancelled,
    stagedCount: () => [...staged.values()].flat().length,
    /** Verifies the history as any installed client does, then decodes it. */
    read: async () => {
      await verifySyncPage(page(), signingPublicKey, {
        expectedTrustedRevisionId: ids.environmentId,
        expectedTrustedRevisionHash: new Uint8Array(48),
      });
      return decodeSyncVariables(
        page(),
        () => encryptionKeys.privateKey,
        [],
        undefined,
        ids.actorUserId,
      );
    },
  };
};

const live = (
  decoded: ReadonlyArray<
    Readonly<{ name: string; value: string | null; tombstone: boolean }>
  >,
) =>
  Object.fromEntries(
    decoded
      .filter(({ tombstone }) => !tombstone)
      .map(({ name, value }) => [name, value]),
  );

describe("one Revision's size", () => {
  test("the largest Revision fits the staging quota and one more Variable is refused by name", async () => {
    const largest = await createPublicationArtifacts(
      variables(MAX_REVISION_VARIABLES),
      emptyEnvironment,
    );
    expect(largest.stagedObjects.length + 1).toBeLessThanOrEqual(
      CBOR_LIMITS.maxStagingObjects,
    );
    const refused = createPublicationArtifacts(
      variables(MAX_REVISION_VARIABLES + 1),
      emptyEnvironment,
    );
    await expect(refused).rejects.toBeInstanceOf(PublicationTooLargeError);
    await expect(refused).rejects.toThrow(
      "This changes 127 variables, and one revision can add or edit at most 126. Nothing was published.",
    );
    // The web app picks its message by problem code.
    await expect(refused).rejects.toMatchObject({
      problem: { code: "payload_too_large" },
    });
  });

  test("changes over the byte limit are refused with the limit", async () => {
    await expect(
      createPublicationArtifacts(
        variables(9, { value: "v".repeat(2 ** 20) }),
        emptyEnvironment,
      ),
    ).rejects.toThrow("one revision can hold at most 16 MiB");
  });
});

describe("publishing more than one Revision holds", () => {
  test("changes that fit stay one Revision", () => {
    expect(planRevisions(variables(MAX_REVISION_VARIABLES))).toHaveLength(1);
    expect(planRevisions(variables(MAX_REVISION_VARIABLES + 1))).toHaveLength(
      3,
    );
  });

  test("deletions are published before additions", () => {
    const added = variables(100);
    const deleted = variables(100, { tombstone: true, value: null });
    const order = planRevisions([...added, ...deleted]).flat();
    expect(order.slice(0, 100)).toEqual([...deleted]);
    expect(order.slice(100)).toEqual([...added]);
  });

  test("a first push of 140 Variables becomes a history every client can verify", async () => {
    const service = createService();
    const draft = variables(140);
    const progress: number[] = [];
    const published = await publishVariables({
      transport: service.transport,
      variables: draft,
      context: emptyEnvironment,
      onPublished: (count) => progress.push(count),
    });
    expect(service.revisions.map(({ mutation }) => mutation)).toEqual([
      1, 2, 2,
    ]);
    expect(published.at(-1)?.request.revision.id).toBe(
      service.page().currentHeadId ?? "",
    );
    expect(progress).toEqual([62, 124, 140]);
    expect(live(await service.read())).toEqual(live(draft as never));
  });

  test("splits by size when large Values pass the byte limit", async () => {
    const draft = variables(10, { value: "v".repeat(2 ** 20) });
    const plan = planRevisions(draft);
    expect(plan.map((revision) => revision.length)).toEqual([3, 3, 3, 1]);
    expect(plan.flat()).toEqual([...draft]);
    const [first] = plan;
    if (!first) throw new Error("plan is empty");
    const artifacts = await createPublicationArtifacts(first, emptyEnvironment);
    const bytes = artifacts.stagedObjects.reduce(
      (total, object) => total + object.bytes.length,
      artifacts.commandBytes.length,
    );
    expect(bytes).toBeLessThanOrEqual(CBOR_LIMITS.maxStagingBytes / 2);
  });

  test("publishing again after an interruption sends only the rest", async () => {
    let failing = true;
    const service = createService({
      beforeStage: (stagedSoFar) => {
        if (failing && stagedSoFar === 200) throw new TypeError("offline");
      },
    });
    const draft = variables(140);
    const error = await publishVariables({
      transport: service.transport,
      variables: draft,
      context: emptyEnvironment,
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PartialPublicationError);
    expect(error).toMatchObject({
      publishedVariables: 62,
      totalVariables: 140,
      cause: expect.any(TypeError),
    });
    expect(service.cancelled()).toBe(1);
    expect(service.stagedCount()).toBe(0);
    // What was published is whole: every Variable has its Value.
    const between = live(await service.read());
    expect(Object.keys(between)).toHaveLength(62);
    expect(Object.values(between)).not.toContain(null);

    // The next push reads the same file, with new ids, against the head.
    failing = false;
    const remote = await service.read();
    const outcome = reconcilePublicationBaseline({
      baseline: [],
      draft: draft.map((variable) => ({
        ...variable,
        id: crypto.randomUUID(),
        tombstone: false,
      })),
      remote,
      remoteChangedVariableIds: changedVariableIdsSinceBaseline(
        service.page(),
        ids.environmentId,
        true,
      ),
      actorUserId: ids.actorUserId,
    });
    expect(outcome.conflicts).toEqual([]);
    expect(
      outcome.merged.filter(({ hasDraftChange }) => hasDraftChange),
    ).toHaveLength(78);
    await publishVariables({
      transport: service.transport,
      variables: outcome.merged,
      context: {
        ...emptyEnvironment,
        mutation: "MANIFEST_UPDATE",
        expectedHeadId: service.page().currentHeadId,
        expectedHeadHash: service.page().currentHeadHash,
      },
    });
    expect(live(await service.read())).toEqual(live(draft as never));
  });

  test("objects left by a killed run do not block the next one", async () => {
    const service = createService();
    // A split Revision stages at most 127 objects, its command included.
    const leftover = crypto.randomUUID();
    await service.transport.begin({
      operationId: leftover,
      deviceId: ids.actorDeviceId,
      kind: "REVISION_PUBLICATION",
      commandBytes: new Uint8Array(1),
      commandDigest: new Uint8Array(48),
    });
    for (let index = 0; index < 126; index += 1)
      await service.transport.stage({
        operationId: leftover,
        deviceId: ids.actorDeviceId,
        objectId: crypto.randomUUID(),
        bytes: new Uint8Array(1),
      });
    await publishVariables({
      transport: service.transport,
      variables: variables(140),
      context: emptyEnvironment,
    });
    expect(Object.keys(live(await service.read()))).toHaveLength(140);
  });

  test("a teammate's Revision in between stops the rest instead of overwriting it", async () => {
    const service = createService({
      afterFinalize: (count) => {
        const head = service.revisions.at(-1);
        if (count === 1 && head)
          service.revisions.push({ ...head, id: crypto.randomUUID() });
      },
    });
    const error = await publishVariables({
      transport: service.transport,
      variables: variables(140),
      context: emptyEnvironment,
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: "PartialPublicationError",
      publishedVariables: 62,
      cause: { problem: { code: "stale_head" } },
    });
  });

  test("an unconfirmed Revision is left for recovery, never cancelled", async () => {
    const service = createService();
    const uncertain = new PublicationUncertainError(crypto.randomUUID());
    await expect(
      publishVariables({
        transport: {
          ...service.transport,
          finalize: () => Promise.reject(uncertain),
        },
        variables: variables(1),
        context: emptyEnvironment,
      }),
    ).rejects.toBe(uncertain);
    expect(service.cancelled()).toBe(0);
  });

  test("waits out the request limit and carries on", async () => {
    let limited = true;
    const waits: number[] = [];
    const service = createService({
      beforeStage: (stagedSoFar) => {
        if (!limited || stagedSoFar !== 150) return;
        limited = false;
        throw new ProtocolTransportError(
          createProblem("rate_limited", { retryAfterSeconds: 12 }),
        );
      },
    });
    await publishVariables({
      transport: service.transport,
      variables: variables(140),
      context: emptyEnvironment,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    });
    expect(waits).toEqual([12_000]);
    expect(Object.keys(live(await service.read()))).toHaveLength(140);
  });

  test("a Rollback is refused rather than split", async () => {
    const service = createService();
    await expect(
      publishVariables({
        transport: service.transport,
        variables: variables(254),
        context: {
          ...emptyEnvironment,
          mutation: "ROLLBACK",
          expectedHeadId: crypto.randomUUID(),
          expectedHeadHash: new Uint8Array(48).fill(1),
          rollbackTargetId: crypto.randomUUID(),
        },
      }),
    ).rejects.toBeInstanceOf(PublicationTooLargeError);
    expect(service.revisions).toHaveLength(0);
  });
});
