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

/** What a run that was killed before finalize leaves behind. */
const stageLeftovers = async (transport: ProtocolTransport, count: number) => {
  const operation = {
    operationId: crypto.randomUUID(),
    deviceId: ids.actorDeviceId,
  };
  await transport.begin({
    ...operation,
    kind: "REVISION_PUBLICATION",
    commandBytes: new Uint8Array(1),
    commandDigest: new Uint8Array(48),
  });
  for (let index = 1; index < count; index += 1)
    await transport.stage({
      ...operation,
      objectId: crypto.randomUUID(),
      bytes: new Uint8Array(1),
    });
};

/**
 * The live names after each Revision of a plan, starting from the names the
 * Variables have now.
 */
const namesAfterEach = (
  start: readonly PublicationVariable[],
  plan: readonly (readonly PublicationVariable[])[],
) => {
  const names = new Map(start.map(({ id, name }) => [id, name]));
  return plan.map((revision) => {
    for (const { id, name, tombstone } of revision)
      if (tombstone) names.delete(id);
      else names.set(id, name);
    return [...names.values()];
  });
};

/** Gives the Variable at each index the current name of another index. */
const rename = (
  current: readonly PublicationVariable[],
  takes: Readonly<Record<number, number>>,
): readonly PublicationVariable[] =>
  current.map((variable, index) => {
    const from = takes[index];
    return from === undefined
      ? variable
      : {
          ...variable,
          name: current[from]?.name ?? "",
          previousName: variable.name,
        };
  });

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

  test("counts what is staged, so a deletion takes one object, not two", async () => {
    const renamed = [
      ...variables(70, { tombstone: true, value: null }),
      ...variables(70),
    ];
    expect(planRevisions(renamed)).toHaveLength(1);
    const artifacts = await createPublicationArtifacts(renamed, {
      ...emptyEnvironment,
      mutation: "MANIFEST_UPDATE",
      expectedHeadId: crypto.randomUUID(),
      expectedHeadHash: new Uint8Array(48).fill(1),
    });
    expect(artifacts.stagedObjects.length + 1).toBe(213);
    // 126 additions and one deletion stage exactly 256 objects.
    const deletions = variables(2, { tombstone: true, value: null });
    const additions = variables(MAX_REVISION_VARIABLES);
    expect(planRevisions([...additions, ...deletions.slice(1)])).toHaveLength(
      1,
    );
    expect(planRevisions([...additions, ...deletions]).length).toBeGreaterThan(
      1,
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
    await stageLeftovers(service.transport, 127);
    await publishVariables({
      transport: service.transport,
      variables: variables(140),
      context: emptyEnvironment,
    });
    expect(Object.keys(live(await service.read()))).toHaveLength(140);
  });

  test("a Revision the leftovers leave no room for is sent in parts", async () => {
    const service = createService();
    await stageLeftovers(service.transport, 127);
    const progress: number[] = [];
    await publishVariables({
      transport: service.transport,
      variables: variables(78),
      context: emptyEnvironment,
      onPublished: (count) => progress.push(count),
    });
    expect(progress).toEqual([62, 78]);
    expect(Object.keys(live(await service.read()))).toHaveLength(78);
    expect(service.stagedCount()).toBe(127);
  });

  test("a quota with no room for the parts either is reported, not retried forever", async () => {
    const service = createService();
    await stageLeftovers(service.transport, 250);
    await expect(
      publishVariables({
        transport: service.transport,
        variables: variables(78),
        context: emptyEnvironment,
      }),
    ).rejects.toMatchObject({ problem: { code: "payload_too_large" } });
    expect(service.revisions).toHaveLength(0);
    expect(service.stagedCount()).toBe(250);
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

describe("renaming across Revisions", () => {
  test("no interruption leaves two live Variables with one name", () => {
    const current = variables(200);
    const cases: Record<string, readonly PublicationVariable[]> = {
      swap: rename(current, { 0: 199, 199: 0 }),
      cycle: rename(current, { 0: 80, 80: 160, 160: 0 }),
      // Index 0 takes the name 100 gives up, which takes the one 199 does.
      chain: rename(current, { 0: 100, 100: 199 }).map((variable, index) =>
        index === 199
          ? { ...variable, name: "FREE", previousName: variable.name }
          : variable,
      ),
      freedByDeletion: rename(current, { 0: 199 }).map((variable, index) =>
        index === 199
          ? { ...variable, tombstone: true, value: null }
          : variable,
      ),
    };
    for (const [name, draft] of Object.entries(cases)) {
      const plan = planRevisions(draft);
      expect(plan.length, name).toBeGreaterThan(1);
      expect(new Set(plan.flat()), name).toEqual(new Set(draft));
      expect(plan.flat(), name).toHaveLength(draft.length);
      for (const names of namesAfterEach(current, plan))
        expect(new Set(names).size, name).toBe(names.length);
    }
  });

  test("an exchange larger than one part still goes in one Revision", () => {
    const current = variables(200);
    const cycle = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [index, (index + 1) % 100]),
    );
    const plan = planRevisions(rename(current, cycle));
    expect(plan.map((revision) => revision.length)).toEqual([100, 62, 38]);
  });

  test("an exchange no Revision can hold is refused before anything is sent", async () => {
    const service = createService();
    const current = variables(127);
    const cycle = Object.fromEntries(
      current.map((_, index) => [index, (index + 1) % 127]),
    );
    const refused = publishVariables({
      transport: service.transport,
      variables: rename(current, cycle),
      context: emptyEnvironment,
    });
    await expect(refused).rejects.toBeInstanceOf(PublicationTooLargeError);
    await expect(refused).rejects.toThrow(
      "127 variables exchange names with each other",
    );
    expect(service.stagedCount()).toBe(0);
    expect(service.revisions).toHaveLength(0);
  });

  test("a draft reconciled with the Environment carries the names it replaces", () => {
    const remote = variables(130).map((variable) => ({
      ...variable,
      tombstone: false,
    }));
    const draft = rename(remote, { 0: 129, 129: 0 }).map(
      ({ previousName: _previousName, ...variable }) => ({
        ...variable,
        tombstone: false,
        value: `${variable.value}-edited`,
      }),
    );
    const { merged, conflicts } = reconcilePublicationBaseline({
      baseline: remote,
      draft,
      remote,
      remoteChangedVariableIds: new Set(),
    });
    expect(conflicts).toEqual([]);
    const plan = planRevisions(merged);
    expect(plan.length).toBeGreaterThan(1);
    for (const names of namesAfterEach(remote, plan))
      expect(new Set(names).size).toBe(names.length);
  });
});
