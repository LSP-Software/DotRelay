import { CBOR_LIMITS, sha384 } from "@dotrelay/contracts";
import {
  assertPublicationAccepted,
  createPublicationArtifacts,
  MAX_REVISION_VARIABLES,
  type PublicationArtifacts,
  type PublicationContext,
  PublicationTooLargeError,
  type PublicationVariable,
  reviewPublication,
  stagedLaneCount,
  stagedObjectCount,
  validatePublicationVariables,
} from "./publication";
import { PublicationUncertainError } from "./publication-recovery";
import type { ProtocolTransport } from "./transport";
import { ProtocolTransportError } from "./transport-error";

// Half of what the staging quota holds. An interrupted run can leave one
// Revision staged until it expires, and the next run's must still fit.
const SPLIT_REVISION_OBJECTS = CBOR_LIMITS.maxStagingObjects / 2;
const SPLIT_REVISION_BYTES = CBOR_LIMITS.maxStagingBytes / 2;

const RATE_LIMIT_ATTEMPTS = 3;
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60;

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const encodedLength = (text: string): number =>
  new TextEncoder().encode(text).length;

// An upper bound on what one Variable stages. A lane object holds its
// ciphertext twice, once inside the signed body; the rest covers envelopes,
// signatures and the Variable's entries in the descriptor and Revision.
const stagedBytes = (variable: PublicationVariable): number =>
  2 *
    (encodedLength(JSON.stringify(variable.name + variable.description)) +
      encodedLength(variable.value ?? "")) +
  8 * 1024;

const sum = (
  variables: readonly PublicationVariable[],
  measure: (variable: PublicationVariable) => number,
): number =>
  variables.reduce((total, variable) => total + measure(variable), 0);

/**
 * The changes in an order that never leaves two live Variables with one name,
 * wherever it stops. Deletions free their names first. A Variable that takes
 * a name another one is giving up comes after it, and Variables that exchange
 * names form one group, which has to be published in one Revision.
 */
const orderedGroups = (
  changed: readonly PublicationVariable[],
): readonly (readonly PublicationVariable[])[] => {
  const renamedFrom = new Map<string, PublicationVariable>();
  for (const variable of changed)
    if (
      !variable.tombstone &&
      variable.previousName !== undefined &&
      variable.previousName !== variable.name
    )
      renamedFrom.set(variable.previousName, variable);
  const groups: (readonly PublicationVariable[])[] = changed
    .filter((variable) => variable.tombstone)
    .map((variable) => [variable]);
  const placed = new Set<PublicationVariable>();
  for (const variable of changed) {
    if (variable.tombstone) continue;
    // Follow who holds each wanted name until one is free or it comes round.
    const waiting = new Set<PublicationVariable>();
    let next: PublicationVariable | undefined = variable;
    while (next && !placed.has(next) && !waiting.has(next)) {
      waiting.add(next);
      next = renamedFrom.get(next.name);
    }
    const chain = [...waiting];
    for (const member of chain) placed.add(member);
    if (next && waiting.has(next))
      groups.push(chain.splice(chain.indexOf(next)));
    groups.push(...chain.reverse().map((member) => [member]));
  }
  return groups;
};

/**
 * Groups changed Variables into the Revisions that publish them: one when
 * they fit the staging quota, otherwise, or when `split` asks for it, several
 * of at most half the quota. Stopping between any two leaves every live name
 * unique.
 */
export const planRevisions = (
  variables: readonly PublicationVariable[],
  options: Readonly<{ readonly split?: boolean }> = {},
): readonly (readonly PublicationVariable[])[] => {
  const changed = variables.filter((variable) => variable.hasDraftChange);
  const fits = (
    revision: readonly PublicationVariable[],
    objects: number,
    bytes: number,
  ): boolean =>
    stagedObjectCount(revision) <= objects &&
    sum(revision, stagedBytes) <= bytes;
  if (
    !options.split &&
    fits(changed, CBOR_LIMITS.maxStagingObjects, CBOR_LIMITS.maxStagingBytes)
  )
    return Object.freeze([Object.freeze(changed)]);
  const revisions: PublicationVariable[][] = [];
  let objects = 0;
  let bytes = 0;
  for (const group of orderedGroups(changed)) {
    if (
      !fits(group, CBOR_LIMITS.maxStagingObjects, CBOR_LIMITS.maxStagingBytes)
    )
      throw new PublicationTooLargeError(
        `${group.length} variables exchange names with each other, so they have to be published together, and that is more than one revision can hold (${MAX_REVISION_VARIABLES} variables or ${CBOR_LIMITS.maxStagingBytes / 2 ** 20} MiB). Nothing was published. Give some of them names nothing else uses, publish, then give them their final names.`,
      );
    const groupObjects = sum(group, stagedLaneCount);
    const groupBytes = sum(group, stagedBytes);
    const current = revisions.at(-1);
    if (
      !current ||
      objects + groupObjects > SPLIT_REVISION_OBJECTS ||
      bytes + groupBytes > SPLIT_REVISION_BYTES
    ) {
      revisions.push([...group]);
      objects = stagedObjectCount(group);
      bytes = groupBytes;
    } else {
      current.push(...group);
      objects += groupObjects;
      bytes += groupBytes;
    }
  }
  return Object.freeze(revisions.map((revision) => Object.freeze(revision)));
};

/**
 * Some Revisions were published and a later one was not. What was published
 * stays: publishing the same Variables again sends only the rest. `cause` is
 * the failure that stopped it.
 */
export class PartialPublicationError extends Error {
  constructor(
    readonly published: readonly PublicationArtifacts[],
    readonly publishedVariables: number,
    readonly totalVariables: number,
    override readonly cause: unknown,
  ) {
    super(
      `Published ${publishedVariables} of ${totalVariables} changes, then stopped. Publish again to send the rest.`,
    );
    this.name = "PartialPublicationError";
  }
}

const waitOutRateLimit = async <T>(
  request: () => Promise<T>,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<T> => {
  for (let attempt = 1; ; attempt += 1)
    try {
      return await request();
    } catch (error) {
      if (
        !(error instanceof ProtocolTransportError) ||
        error.problem.code !== "rate_limited" ||
        attempt === RATE_LIMIT_ATTEMPTS
      )
        throw error;
      await sleep(
        (error.problem.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS) *
          1_000,
      );
    }
};

const publishRevision = async (
  transport: ProtocolTransport,
  artifacts: PublicationArtifacts,
  context: PublicationContext,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<void> => {
  const operation = {
    operationId: crypto.randomUUID(),
    deviceId: context.actorDeviceId,
  };
  const commandDigest = await sha384(artifacts.commandBytes);
  try {
    await waitOutRateLimit(
      () =>
        transport.begin({
          ...operation,
          kind:
            context.mutation === "ROLLBACK"
              ? "ROLLBACK"
              : "REVISION_PUBLICATION",
          commandBytes: artifacts.commandBytes,
          commandDigest,
        }),
      sleep,
    );
    for (const staged of artifacts.stagedObjects)
      await waitOutRateLimit(
        () => transport.stage({ ...operation, ...staged }),
        sleep,
      );
    await transport.finalize({ ...operation, request: artifacts.request });
  } catch (error) {
    // An uncertain Revision may be committed; its journal settles it later.
    if (!(error instanceof PublicationUncertainError))
      await transport.cancel(operation).catch(() => undefined);
    throw error;
  }
};

const refusedForSize = (error: unknown): boolean =>
  error instanceof ProtocolTransportError &&
  error.problem.code === "payload_too_large";

/**
 * Publishes the changed Variables, as a chain of Revisions when they do not
 * fit one. Each Revision is published whole and builds on the one before, so
 * stopping anywhere leaves a valid Environment that holds only complete
 * Variables. A Rollback is never split: it either fits or is refused.
 *
 * Objects an interrupted run left behind count against the same quota, so a
 * Revision that would fit alone can be refused. It is then sent in parts.
 *
 * Returns the artifacts of every Revision, the head last. A failure before
 * the first Revision is thrown unchanged; a later one is thrown as
 * PartialPublicationError.
 */
export const publishVariables = async (
  input: Readonly<{
    readonly transport: ProtocolTransport;
    readonly variables: readonly PublicationVariable[];
    readonly context: PublicationContext;
    /** Called after each Revision with the changes published so far. */
    readonly onPublished?: (
      publishedVariables: number,
      totalVariables: number,
    ) => void;
    readonly sleep?: (milliseconds: number) => Promise<void>;
  }>,
): Promise<readonly PublicationArtifacts[]> => {
  const { transport, variables } = input;
  const sleep = input.sleep ?? defaultSleep;
  // Check the whole set before the first Revision: each one sees only its own.
  const validationError = validatePublicationVariables(variables);
  if (validationError) throw new Error(validationError);
  const revisions =
    input.context.mutation === "ROLLBACK"
      ? [variables.filter((variable) => variable.hasDraftChange)]
      : planRevisions(variables);
  const total = revisions.reduce((sum, revision) => sum + revision.length, 0);
  const published: PublicationArtifacts[] = [];
  let publishedVariables = 0;
  let context = input.context;
  const queue = [...revisions];
  for (
    let revision = queue.shift();
    revision !== undefined;
    revision = queue.shift()
  )
    try {
      const artifacts = await createPublicationArtifacts(revision, context);
      assertPublicationAccepted(reviewPublication(artifacts.commandBytes));
      await publishRevision(transport, artifacts, context, sleep);
      published.push(artifacts);
      publishedVariables += revision.length;
      input.onPublished?.(publishedVariables, total);
      context = {
        ...context,
        mutation: "MANIFEST_UPDATE",
        expectedHeadId: artifacts.request.revision.id,
        expectedHeadHash: await sha384(artifacts.commandBytes),
        parentProjectEpoch: context.projectEpoch,
        // A Revision may not be signed earlier than its parent.
        authoredAtNotBeforeMs: Number(artifacts.request.revision.authoredAtMs),
      };
    } catch (error) {
      if (input.context.mutation !== "ROLLBACK" && refusedForSize(error)) {
        const parts = planRevisions(revision, { split: true });
        if (parts.length > 1) {
          queue.unshift(...parts);
          continue;
        }
      }
      if (published.length === 0) throw error;
      throw new PartialPublicationError(
        Object.freeze(published),
        publishedVariables,
        total,
        error,
      );
    }
  return Object.freeze(published);
};
