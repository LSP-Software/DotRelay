import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type BaselineConflict,
  type BaselineReconciliation,
  type BaselineResolution,
  changedVariableIdsSinceBaseline,
  type DecodedVariable,
  decodeSyncVariables,
  PublicationUncertainError,
  PublicationTerminalError,
  PublicationJournalError,
  type PublicationContext,
  type PublicationVariable,
  PartialPublicationError,
  planRevisions,
  PublicationTooLargeError,
  ProtocolTransportError,
  publishVariables,
  reconcilePublicationBaseline,
  type SyncPageWire,
  withResolvedConflicts,
} from "@dotrelay/client";
import {
  bytesToUuid,
  generateEncryptionKeyPair,
  parseProtocolObject,
} from "@dotrelay/contracts";
import { listEnvironments, listTeams } from "./admin";
import type { ParsedArguments } from "./args";
import {
  readPublicationBaseline,
  writePublicationBaseline,
} from "./baseline-store";
import { classifyVariablesInteractively } from "./classify-ui";
import { note, reviewFrame, wrapForRail } from "./components";
import {
  type ClassifiedDotenvEntry,
  classifyDotenv,
  type DotenvDiffChange,
  type DotenvEntry,
  diffDotenvEntries,
  parseDotenv,
} from "./dotenv";
import {
  previousFilePaths,
  protectedTemporaryPath,
  resolveOutputTarget,
} from "./output";
import {
  CliError,
  CliInvocationError,
  detailForProblem,
  sanitizeCliLine,
  sanitizeCliText,
} from "./errors";
import {
  createGitTrackingProbe,
  ensureLocalGitExclusion,
} from "./git-tracking";
import { defaultNetworkPolicy } from "./network";
import { createProgress, type Progress } from "./progress";
import { paint } from "./ui";
import {
  type PublicationChange,
  type PublicationDestination,
  publicationConfirmQuestion,
  ROLLBACK_NOTE,
  reviewBody,
  rollbackConfirmQuestion,
  type UnpushedLocalChange,
  type ValueOwnership,
  valueDiffsForPull,
} from "./value-diff";
import { cancelKilledUploads, withUploadRecords } from "./upload-record";
import {
  createDeviceAdmin,
  ask,
  authoredAtFloor,
  bytesToHex,
  confirmSilent,
  headAuthoredAtMs,
  safeProjectEpoch,
  type WorkflowOptions,
} from "./workflow-core";
import { syncWorkflow } from "./workflow-session";
export const classificationFromOwnership = (
  ownership: DecodedVariable["ownership"],
): "shared" | "user-defined" =>
  ownership === "SHARED_VALUE" ? "shared" : "user-defined";

export const toDotenvClassifications = (
  classifications: Readonly<Record<string, "shared" | "user-defined">>,
) =>
  Object.fromEntries(
    Object.entries(classifications).map(([name, classification]) => [
      name,
      { classification },
    ]),
  );

export const classify = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
  entries: readonly DotenvEntry[],
  existing: readonly DecodedVariable[],
): Promise<readonly ClassifiedDotenvEntry[]> => {
  const provided: Record<string, "shared" | "user-defined"> = {
    ...parsed.classifications,
  };
  for (const variable of existing) {
    if (variable.tombstone) continue;
    if (!(variable.name in provided))
      provided[variable.name] = classificationFromOwnership(variable.ownership);
  }
  const missing = entries.filter((entry) => !(entry.name in provided));
  if (missing.length === 0)
    return classifyDotenv(entries, toDotenvClassifications(provided));
  if (options.noInput)
    throw new CliInvocationError(
      "with --no-input, new variables need --classify NAME=shared|user-defined (shared is Team, user-defined is Only me)",
    );
  const selected = await classifyVariablesInteractively(
    missing.map((entry) => entry.name),
    provided,
    {
      ...(options.terminal ? { terminal: options.terminal } : {}),
      ...(options.prompt ? { prompt: options.prompt } : {}),
    },
  );
  return classifyDotenv(
    entries,
    toDotenvClassifications({ ...provided, ...selected }),
  );
};

const liveVariablesByName = (
  variables: readonly DecodedVariable[],
): ReadonlyMap<string, DecodedVariable> => {
  const indexed = new Map<string, DecodedVariable>();
  for (const variable of variables)
    if (!variable.tombstone) indexed.set(variable.name, variable);
  return indexed;
};

type HistoryAnchor = Pick<
  PublicationReconciliation,
  "baselineRevisionId" | "emptyAnchor"
>;

/**
 * The Variables another Device was the last to change, delete or rename in
 * the Revisions after a file's baseline. A publication never moves the
 * baseline, so comparing it with the head alone misses a change to what this
 * Device published in between.
 */
const lastChangedElsewhere = (
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
  anchor: HistoryAnchor,
): ReadonlySet<string> => {
  const snapshots = synced.workflow.session.revisionSnapshots();
  const elsewhere = new Set<string>();
  let previous: ReadonlyMap<string, DecodedVariable> = new Map();
  let afterBaseline = anchor.emptyAnchor;
  for (const revision of synced.page.revisions) {
    const snapshot = snapshots.get(revision.id);
    if (!snapshot) continue;
    const current = new Map(
      snapshot
        .filter((variable) => !variable.tombstone)
        .map((variable) => [variable.id, variable]),
    );
    if (afterBaseline) {
      const signed = revision.objects.find((object) =>
        sameHash(object.digest, revision.digest),
      );
      const device = signed
        ? parseProtocolObject(signed.canonicalBytes).get(23)
        : undefined;
      const own =
        device instanceof Uint8Array &&
        bytesToUuid(device) === synced.workflow.deviceId;
      for (const id of new Set([...previous.keys(), ...current.keys()])) {
        const before = previous.get(id);
        const after = current.get(id);
        if (
          before?.name === after?.name &&
          before?.value === after?.value &&
          before?.ownership === after?.ownership
        )
          continue;
        if (own) elsewhere.delete(id);
        else elsewhere.add(id);
      }
    }
    previous = current;
    if (revision.id === anchor.baselineRevisionId) afterBaseline = true;
  }
  return elsewhere;
};

/**
 * Names that were in use after a file's baseline until another Device deleted
 * or renamed their Variable. A line with such a name stands for that Variable,
 * not for a new one.
 */
export const namesRemovedElsewhere = (
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
  anchor: HistoryAnchor,
): ReadonlyMap<string, DecodedVariable> => {
  const elsewhere = lastChangedElsewhere(synced, anchor);
  const snapshots = synced.workflow.session.revisionSnapshots();
  const holders = new Map<string, DecodedVariable>();
  let afterBaseline = anchor.emptyAnchor;
  for (const revision of synced.page.revisions) {
    if (afterBaseline)
      for (const variable of snapshots.get(revision.id) ?? [])
        if (!variable.tombstone) holders.set(variable.name, variable);
    if (revision.id === anchor.baselineRevisionId) afterBaseline = true;
  }
  const live = liveVariablesByName(synced.variables);
  return new Map(
    [...holders].filter(
      ([name, variable]) => !live.has(name) && elsewhere.has(variable.id),
    ),
  );
};

/**
 * Turns an edit that would undo another Device's later change into a
 * conflict. Another member's private Value is left to the review, which
 * already asks before it is replaced.
 */
const withConflictsElsewhere = (
  outcome: BaselineReconciliation,
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
  reconciliation: PublicationReconciliation,
): BaselineReconciliation => {
  const elsewhere = lastChangedElsewhere(synced, reconciliation);
  const baseline = new Map(
    reconciliation.baseline.map((variable) => [variable.id, variable]),
  );
  const remote = new Map(
    synced.variables.map((variable) => [variable.id, variable]),
  );
  const merged: BaselineReconciliation["merged"][number][] = [];
  const conflicts = [...outcome.conflicts];
  for (const variable of outcome.merged) {
    const current = remote.get(variable.id) ?? null;
    const live = current !== null && !current.tombstone;
    if (
      !variable.hasDraftChange ||
      !elsewhere.has(variable.id) ||
      (live && isUndisclosedUserDefinedValue(current))
    ) {
      merged.push(variable);
      continue;
    }
    const { hasDraftChange: _, ...local } = variable;
    conflicts.push(
      Object.freeze({
        key: variable.id,
        name: variable.name,
        kinds: Object.freeze([
          live && !variable.tombstone
            ? current.name === variable.name
              ? ("value" as const)
              : ("name" as const)
            : ("deletion" as const),
        ]),
        choices: Object.freeze(["local" as const, "remote" as const]),
        otherUserOwned: false,
        remoteUnreadable: false,
        base: baseline.get(variable.id) ?? null,
        local: Object.freeze(local),
        remote: current,
      }),
    );
  }
  return Object.freeze({
    merged: Object.freeze(merged),
    conflicts: Object.freeze(conflicts),
  });
};

/**
 * Builds the Draft from a dotenv file. The file derives from the
 * Publication Baseline, so a name the baseline knew keeps the baseline's
 * Variable id even when the Environment has since deleted or replaced that
 * Variable; reconciliation then sees the teammate's deletion instead of a
 * brand-new addition. Only names the baseline never held take the id of the
 * Environment's live Variable, or a new id.
 */
export const variablesFromDotenv = (
  entries: readonly ClassifiedDotenvEntry[],
  existing: readonly DecodedVariable[],
  baseline: readonly DecodedVariable[] = [],
  removedElsewhere: ReadonlyMap<string, DecodedVariable> = new Map(),
): readonly DecodedVariable[] => {
  const used = new Set<string>();
  const anchoredByName = liveVariablesByName(baseline);
  const remoteByName = liveVariablesByName(existing);
  const remoteById = new Map(
    existing.map((variable) => [variable.id, variable]),
  );
  // Variables a line of the file already names, under their current name.
  const namedIds = new Set(
    entries.flatMap(
      (entry) =>
        (anchoredByName.get(entry.name) ?? remoteByName.get(entry.name))?.id ??
        [],
    ),
  );
  const variables = entries.map((entry) => {
    const anchored = anchoredByName.get(entry.name);
    // Taking the removed Variable's id makes this line an edit of it, which
    // reconciliation stops; a new id would bring the name back unnoticed.
    const removed = removedElsewhere.get(entry.name);
    const prior =
      anchored ??
      remoteByName.get(entry.name) ??
      (removed && !namedIds.has(removed.id) ? removed : undefined);
    const sameRemote = prior ? remoteById.get(prior.id) : undefined;
    // A file cannot express a description or the required flag, so those
    // follow the Environment wherever the same Variable is still live.
    const definition = sameRemote && !sameRemote.tombstone ? sameRemote : prior;
    const ownershipSource =
      remoteByName.get(entry.name) ?? (prior === removed ? undefined : prior);
    const ownership =
      entry.classification === "shared"
        ? ("SHARED_VALUE" as const)
        : ("USER_DEFINED_VALUE" as const);
    if (ownershipSource && ownershipSource.ownership !== ownership)
      throw new CliInvocationError(
        `${entry.name} already exists as ${ownershipSource.ownership === "SHARED_VALUE" ? "a Team" : "an Only me"} variable, so it can't be published as ${ownership === "SHARED_VALUE" ? "a Team" : "an Only me"} one`,
      );
    if (prior) used.add(prior.id);
    const variable = {
      id: prior?.id ?? crypto.randomUUID(),
      name: entry.name,
      description: definition?.description ?? "",
      ownership,
      value: entry.value,
      required: definition?.required ?? true,
      tombstone: false,
    };
    used.add(variable.id);
    return Object.freeze(variable);
  });
  const omitted = new Map<string, DecodedVariable>();
  for (const variable of [...baseline, ...existing])
    if (!used.has(variable.id) && !variable.tombstone)
      omitted.set(variable.id, variable);
  return Object.freeze([
    ...variables,
    ...[...omitted.values()].map((variable) =>
      variable.value === null
        ? Object.freeze({ ...variable })
        : Object.freeze({ ...variable, value: null, tombstone: true }),
    ),
  ]);
};

export const toPublicationVariable = (
  variable: DecodedVariable,
  existing: readonly DecodedVariable[],
): PublicationVariable => {
  const prior = existing.find((candidate) => candidate.id === variable.id);
  return {
    ...variable,
    hasDraftChange:
      !prior ||
      prior.name !== variable.name ||
      prior.description !== variable.description ||
      prior.ownership !== variable.ownership ||
      prior.value !== variable.value ||
      prior.required !== variable.required ||
      prior.tombstone !== variable.tombstone,
  };
};

export type PublicationDraft = ReturnType<typeof toPublicationVariable>;

export const publicationChangeFor = (
  variable: PublicationDraft,
  existing: readonly DecodedVariable[],
): PublicationChange | null => {
  if (!variable.hasDraftChange) return null;
  const prior = existing.find((candidate) => candidate.id === variable.id);
  const ownership = classificationFromOwnership(variable.ownership);
  if (variable.tombstone)
    return Object.freeze({
      kind: "removed",
      name: variable.name,
      from: prior?.value ?? null,
      to: undefined,
      ownership,
    });
  if (!prior || prior.tombstone)
    return Object.freeze({
      kind: "added",
      name: variable.name,
      from: undefined,
      to: variable.value,
      ownership,
    });
  return Object.freeze({
    kind: "updated",
    name: variable.name,
    from: prior.value,
    to: variable.value,
    ownership,
  });
};

export const destinationFor = async (
  options: WorkflowOptions,
  context: PublicationContext,
  deviceId?: string | null,
): Promise<PublicationDestination> => {
  // A missing metadata lookup degrades the review to opaque ids; it must
  // never block an operation the operator is about to confirm.
  let environment:
    Awaited<ReturnType<typeof listEnvironments>>[number] | undefined;
  let team: Awaited<ReturnType<typeof listTeams>>[number] | undefined;
  try {
    // Listing environments is Device-scoped, so the lookup proves this
    // Device; a session-only client is refused and the review falls back
    // to opaque ids.
    const admin = createDeviceAdmin(options, deviceId ?? options.deviceId);
    const [environments, teams] = await Promise.all([
      listEnvironments(admin, context.projectId),
      listTeams(admin),
    ]);
    environment = environments.find(
      (entry) => entry.id === context.environmentId,
    );
    team = teams.find((entry) => entry.id === context.teamId);
  } catch {
    // Keep the confirmation reachable even when metadata is unavailable.
  }
  return Object.freeze({
    profile: options.profile.name,
    team: team?.name ?? context.teamId ?? "unknown",
    project: context.projectId,
    environment: environment?.label ?? context.environmentId ?? "unknown",
  });
};

export type PublicationReconciliation = Readonly<{
  readonly baseline: readonly DecodedVariable[];
  readonly draft: readonly DecodedVariable[];
  readonly baselineRevisionId: string;
  readonly baselineHash: Uint8Array;
  readonly emptyAnchor: boolean;
  readonly environmentId: string;
  readonly actorUserId: string;
  /**
   * The baseline is the invocation-start head rather than the Revision the
   * file was pulled from, so a differing Value may be a stale local copy.
   */
  readonly fallback?: boolean;
  readonly inputPath?: string;
}>;

const sameHash = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1)
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
};

const baselineStillVerifiable = (
  page: SyncPageWire,
  reconciliation: PublicationReconciliation,
): boolean => {
  if (reconciliation.emptyAnchor) return true;
  return page.revisions.some(
    (revision) =>
      revision.id === reconciliation.baselineRevisionId &&
      sameHash(revision.digest, reconciliation.baselineHash),
  );
};

const maskConflictValue = (
  value: string | null | undefined,
  reveal: boolean,
  unreadable: boolean,
): string => {
  if (unreadable)
    return "changed on another device, and this device can't read the new value";
  if (value === undefined) return "not present";
  if (value === null) return "not set";
  return reveal ? sanitizeCliLine(value) : "••••";
};

export const conflictLines = (
  conflict: BaselineConflict,
  reveal: boolean,
): readonly string[] => {
  const ownership =
    conflict.local?.ownership ?? conflict.remote?.ownership ?? "SHARED_VALUE";
  const label = ownership === "SHARED_VALUE" ? "Team" : "Only me";
  return [
    `${sanitizeCliLine(conflict.name)} (${label}) changed on both sides: ${conflict.kinds.join(", ")}`,
    `  last pulled: ${maskConflictValue(conflict.base?.tombstone ? undefined : conflict.base?.value, reveal, false)}`,
    `  local: ${maskConflictValue(conflict.local?.tombstone ? undefined : conflict.local?.value, reveal, false)}`,
    `  remote: ${maskConflictValue(
      conflict.remote?.tombstone ? undefined : conflict.remote?.value,
      reveal,
      conflict.remoteUnreadable,
    )}`,
    conflict.otherUserOwned
      ? "  This value belongs to another member. The only choice is keep remote."
      : `  Choose ${conflict.choices.join(", ")}.`,
  ];
};

const normalizeResolution = (
  answer: string,
  choices: readonly BaselineResolution[],
): BaselineResolution | null => {
  const normalized = answer.trim().toLowerCase().replace(/\s+/g, " ");
  const choice = (
    normalized === "keep local"
      ? "local"
      : normalized === "keep remote"
        ? "remote"
        : normalized
  ) as BaselineResolution;
  return choices.includes(choice) ? choice : null;
};

const resolveConflicts = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
  conflicts: readonly BaselineConflict[],
): Promise<ReadonlyMap<string, BaselineResolution>> => {
  if (conflicts.length === 0) return new Map();
  const names = conflicts
    .map((conflict) => sanitizeCliLine(conflict.name))
    .join(", ");
  if (options.noInput)
    throw new CliError(
      "conflict",
      `publishing stopped because ${names} changed both in your file and on the server. Nothing was published and your file is unchanged. Run it again without --no-input to choose which side to keep.`,
      {
        conflictCount: conflicts.length,
        variableNames: names.slice(0, 512),
      },
      "variable_conflict",
    );
  const output = options.terminal?.output ?? process.stderr;
  const choices = new Map<string, BaselineResolution>();
  for (const conflict of conflicts) {
    output.write(`${conflictLines(conflict, parsed.reveal).join("\n")}\n`);
    const answer = await ask(
      options,
      `Which version of ${sanitizeCliLine(conflict.name)} should be kept? (${conflict.choices.join(" / ")})`,
    );
    const choice = normalizeResolution(answer, conflict.choices);
    if (!choice)
      throw new CliInvocationError(
        `answer ${conflict.choices.join(" or ")} for ${sanitizeCliLine(conflict.name)}`,
      );
    choices.set(conflict.key, choice);
  }
  return choices;
};

const zeroHash = (): Uint8Array => new Uint8Array(48);

const hashFromHex = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
};

/**
 * Explains a publication reconciled against the invocation-start head
 * because no Revision is recorded as the file's origin.
 */
export const missingBaselineNotice = (inputPath: string): string =>
  `This machine has no record of pulling ${inputPath}. It may be a new machine, the local state was cleared, or the path is spelled differently. The file is compared with the environment as it is now, and every value in it that differs will replace the one on the server. If the file may be out of date, stop here and run dotrelay pull first.`;

type PreparedPublicationBaseline = Readonly<{
  readonly snapshot: readonly DecodedVariable[];
  readonly notice: string | null;
  readonly reconciliation: Omit<PublicationReconciliation, "draft">;
}>;

export const preparePublicationBaseline = async (
  options: WorkflowOptions,
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
  inputPath: string,
): Promise<PreparedPublicationBaseline> => {
  const environmentId = synced.page.environmentId;
  const currentId = synced.page.currentHeadId ?? environmentId;
  const currentHash = synced.page.currentHeadHash ?? zeroHash();
  const currentEmpty = synced.page.currentHeadId === null;
  const actorUserId = synced.workflow.publicationContext.actorUserId;
  const recorded = await readPublicationBaseline(
    options.stateDirectory,
    environmentId,
    inputPath,
  );
  const recordedEmpty =
    recorded !== null &&
    recorded.revisionId === environmentId &&
    recorded.headHash === "0".repeat(96);
  const recordedVerifiable =
    recorded !== null &&
    (recordedEmpty ||
      synced.page.revisions.some(
        (revision) =>
          revision.id === recorded.revisionId &&
          bytesToHex(revision.digest) === recorded.headHash,
      ));
  // A fallback anchor persisted by an earlier push still says nothing about
  // where the file came from, so it keeps the notice and the --no-input
  // guard until a pull records a real origin.
  const fallback = recorded?.origin === "fallback";
  const unverifiableNotice =
    "The revision your file was pulled from is no longer in the verified history, so your file is compared with the environment as it is now.";
  // With nothing on the server yet, there is no newer value the file could
  // overwrite, so the "no record of pulling" warning would only alarm.
  const serverHasValues = synced.variables.some(
    (variable) => !variable.tombstone,
  );
  const missingNotice = serverHasValues
    ? missingBaselineNotice(inputPath)
    : null;
  const persistFallback = async (
    notice: string | null,
  ): Promise<PreparedPublicationBaseline> => {
    await writePublicationBaseline(options.stateDirectory, {
      environmentId,
      inputPath,
      revisionId: currentId,
      headHash: bytesToHex(currentHash),
      origin: "fallback",
    });
    return Object.freeze({
      snapshot: synced.variables,
      notice,
      reconciliation: Object.freeze({
        baseline: synced.variables,
        baselineRevisionId: currentId,
        baselineHash: currentHash,
        emptyAnchor: currentEmpty,
        environmentId,
        actorUserId,
        fallback: true,
        inputPath,
      }),
    });
  };
  if (!recorded) return persistFallback(missingNotice);
  if (!recordedVerifiable) return persistFallback(unverifiableNotice);
  const notice = fallback ? missingNotice : null;
  if (recordedEmpty)
    return Object.freeze({
      snapshot: Object.freeze([]),
      notice,
      reconciliation: Object.freeze({
        baseline: Object.freeze([]),
        baselineRevisionId: environmentId,
        baselineHash: zeroHash(),
        emptyAnchor: true,
        environmentId,
        actorUserId,
        fallback,
        inputPath,
      }),
    });
  const snapshot = synced.workflow.session
    .revisionSnapshots()
    .get(recorded.revisionId);
  if (!snapshot) return persistFallback(unverifiableNotice);
  return Object.freeze({
    snapshot,
    notice,
    reconciliation: Object.freeze({
      baseline: snapshot,
      baselineRevisionId: recorded.revisionId,
      baselineHash: hashFromHex(recorded.headHash),
      emptyAnchor: false,
      environmentId,
      actorUserId,
      fallback,
      inputPath,
    }),
  });
};

// Once a publication anchored at a fallback baseline succeeds, every Value
// in the file was either equal to the Environment or explicitly approved
// over it, so the file stops being of unknown origin. Only the origin
// changes: the anchor Revision stays put, because the file still does not
// derive from the new head (ADR 0006).
const settleFallbackBaseline = async (
  options: WorkflowOptions,
  reconciliation: PublicationReconciliation | undefined,
): Promise<void> => {
  if (!reconciliation?.fallback || !reconciliation.inputPath) return;
  await writePublicationBaseline(options.stateDirectory, {
    environmentId: reconciliation.environmentId,
    inputPath: reconciliation.inputPath,
    revisionId: reconciliation.baselineRevisionId,
    headHash: bytesToHex(reconciliation.baselineHash),
  });
};

const draftForRollback = (
  remote: readonly DecodedVariable[],
  prepared: readonly DecodedVariable[],
  rollback: Readonly<{
    target: string;
    ids: readonly string[];
    values: ReadonlyMap<string, string | null>;
  }>,
): readonly PublicationDraft[] => {
  const selected = new Set(rollback.ids);
  const remoteIds = new Set(remote.map((variable) => variable.id));
  const fromRemote = remote.map((variable) => {
    if (!selected.has(variable.id))
      return Object.freeze({ ...variable, hasDraftChange: false });
    const value = rollback.values.get(variable.id);
    const next = Object.freeze({
      ...variable,
      value: value === undefined ? variable.value : value,
    });
    return toPublicationVariable(next, remote);
  });
  const restored = prepared
    .filter(
      (variable) => selected.has(variable.id) && !remoteIds.has(variable.id),
    )
    .map((variable) =>
      Object.freeze({
        ...variable,
        value: rollback.values.get(variable.id) ?? variable.value,
        hasDraftChange: true,
      }),
    );
  return Object.freeze([...fromRemote, ...restored]);
};

// The verified head's Project epoch: a publication never seals under an
// older one (ADR 0022).
const parentEpoch = (
  page: Awaited<ReturnType<typeof syncWorkflow>>["page"],
): Readonly<{ parentProjectEpoch?: number }> => {
  const head = page.revisions.find(
    (revision) => revision.id === page.currentHeadId,
  );
  return head ? { parentProjectEpoch: Number(head.projectEpoch) } : {};
};

// The authored-at floor for a Revision chained onto the synced head: this
// Device's activation, its Membership activation, and the head's own
// authored-at instant, whichever is latest.
export const publicationFloor = (
  synced: Pick<Awaited<ReturnType<typeof syncWorkflow>>, "workflow" | "page">,
): Readonly<{ authoredAtNotBeforeMs?: number }> => {
  const floor = authoredAtFloor(
    synced.workflow.boundary,
    synced.workflow.deviceId,
    headAuthoredAtMs(synced.page),
  );
  return floor === undefined ? {} : { authoredAtNotBeforeMs: floor };
};

// A push checks its own size before it uploads, so by then this answer means
// the person's other uploads fill their room on the server. The CLI can't see
// whether those are still running or were left behind.
const STAGING_FULL_DETAIL =
  "the server has no room for this upload while another push of yours is unfinished. It may be running right now on another device, so wait for it, then run the same command again. If that keeps failing, an interrupted push left its upload behind, and the server removes it within 24 hours.";

// Turns what stopped an upload into a message. When a split push stopped
// partway, the message says how much is already saved and how to send the
// rest; the category and code stay those of the failure itself.
// `splitTotal` is the number of changes in a split push, or 0 for one that
// fits a Revision.
const publicationFailure = (error: unknown, splitTotal: number): CliError => {
  const partial = error instanceof PartialPublicationError ? error : null;
  const cause = partial ? partial.cause : error;
  const saved = partial
    ? `${partial.publishedVariables} of ${partial.totalVariables} changes are published and saved. `
    : "";
  const finish = "Run the same command again to publish the rest.";
  const details = partial ? { changedCount: partial.publishedVariables } : {};
  if (cause instanceof PublicationUncertainError)
    return new CliError(
      "transient",
      splitTotal > 0
        ? `${saved || `Not all of the ${splitTotal} changes are published. `}The connection was lost before the server confirmed the ${partial ? "next" : "first"} ones. Run the same command again to check them and publish the rest.`
        : cause.message,
      details,
      "publication_uncertain",
    );
  if (cause instanceof CliError)
    return partial
      ? new CliError(
          cause.category,
          `${saved}Then: ${cause.message} ${finish}`,
          details,
          cause.code,
        )
      : cause;
  const problem = cause as { problem?: { code?: string } };
  const code = problem.problem?.code ?? "service_unavailable";
  const category = [
    "stale_head",
    "stale_epoch",
    "operation_conflict",
    "state_conflict",
    "genesis_exists",
    "authored_at_out_of_range",
  ].includes(code)
    ? "conflict"
    : [
          "invalid_crypto_object",
          "unsupported_media_type",
          "unsupported_crypto_suite",
        ].includes(code)
      ? "crypto"
      : "transient";
  if (code === "payload_too_large")
    return new CliError(
      category,
      partial
        ? `${saved}The rest weren't: ${STAGING_FULL_DETAIL}`
        : `nothing was published: ${STAGING_FULL_DETAIL}`,
      details,
      code,
    );
  if (partial)
    return new CliError(
      category,
      `${saved}${
        code === "stale_head"
          ? "Then someone else published to the environment, so the rest weren't sent and their changes are untouched. Run the same command again to compare your file with the latest revision and publish the rest."
          : code === "authored_at_out_of_range"
            ? `The rest weren't. ${detailForProblem(code)}`
            : `The rest weren't, because the server ${category === "conflict" ? "refused them" : "couldn't save them"} (${code}). ${finish}`
      }`,
      details,
      code,
    );
  return new CliError(
    category,
    code === "stale_head"
      ? "the environment changed on the server after your changes were compared with it. Nothing more was published. Run the command again to compare them with the latest revision."
      : code === "authored_at_out_of_range"
        ? detailForProblem(code)
        : category === "conflict"
          ? "the server refused the push because it conflicts with the environment's current state. Run the command again."
          : `the server couldn't save the new revision (${code}). Try again.`,
    {},
    code,
  );
};

/**
 * Finishes a publication an earlier command left unconfirmed, and says
 * whether there was one. It may land now, on any Environment this Device
 * publishes to, so a caller that already read the history reads it again.
 */
export const settleEarlierPublication = async (
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
): Promise<boolean> => {
  try {
    return Boolean(await synced.workflow.transport.recoverPublication?.());
  } catch (error) {
    if (error instanceof PublicationJournalError)
      throw new CliError(
        "local-io",
        error.message,
        {},
        "publication_journal_invalid",
      );
    if (error instanceof PublicationTerminalError)
      throw new CliError(
        "conflict",
        "your earlier attempt to publish expired or was cancelled before it went through, so nothing was published. Check your changes and run the command again.",
        {},
        "staging_expired",
      );
    if (!(error instanceof PublicationUncertainError)) throw error;
    throw new CliError(
      "transient",
      "the server hasn't confirmed whether your earlier attempt to publish went through. Run this command again to check before you publish anything new.",
      {},
      "publication_uncertain",
    );
  }
};

const cancelOwnKilledUploads = async (
  options: WorkflowOptions,
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
): Promise<void> =>
  cancelKilledUploads(
    synced.workflow.transport,
    options.stateDirectory,
    synced.workflow.publicationContext.actorDeviceId,
  );

const plannedRevisionCount = (
  variables: readonly PublicationDraft[],
): number => {
  try {
    return planRevisions(variables).length;
  } catch (error) {
    if (!(error instanceof PublicationTooLargeError)) throw error;
    throw new CliError("invocation", error.message, {}, "publication_invalid");
  }
};

export const publish = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
  variables: readonly DecodedVariable[],
  mutation: "GENESIS" | "MANIFEST_UPDATE" | "ROLLBACK",
  rollback?: Readonly<{
    target: string;
    ids: readonly string[];
    values: ReadonlyMap<string, string | null>;
  }>,
  reconciliation?: PublicationReconciliation,
): Promise<Record<string, unknown>> => {
  const synced = await syncWorkflow(options, parsed, { quiet: true });
  await settleEarlierPublication(synced);
  await cancelOwnKilledUploads(options, synced);
  let draftVariables: readonly PublicationDraft[];
  if (mutation === "ROLLBACK" && rollback)
    draftVariables = draftForRollback(synced.variables, variables, rollback);
  else if (reconciliation) {
    if (!baselineStillVerifiable(synced.page, reconciliation))
      throw new CliError(
        "conflict",
        "the revision your file was pulled from is no longer in the verified history. Nothing was published and your file is unchanged. Run dotrelay pull, then try again.",
        {},
        "baseline_unverifiable",
      );
    const reconciled = reconcilePublicationBaseline({
      baseline: reconciliation.baseline,
      draft: reconciliation.draft,
      remote: synced.variables,
      remoteChangedVariableIds: changedVariableIdsSinceBaseline(
        synced.page,
        reconciliation.baselineRevisionId,
        reconciliation.emptyAnchor,
      ),
      actorUserId: reconciliation.actorUserId,
    });
    const outcome = withConflictsElsewhere(reconciled, synced, reconciliation);
    const choices = await resolveConflicts(options, parsed, outcome.conflicts);
    draftVariables = withResolvedConflicts(outcome, choices);
  } else
    draftVariables = variables.map((variable) =>
      toPublicationVariable(variable, synced.variables),
    );
  const effectiveMutation =
    mutation === "ROLLBACK"
      ? "ROLLBACK"
      : synced.page.currentHeadId === null
        ? "GENESIS"
        : "MANIFEST_UPDATE";
  const context: PublicationContext = {
    ...synced.workflow.publicationContext,
    ...publicationFloor(synced),
    expectedHeadId: synced.page.currentHeadId,
    expectedHeadHash: synced.page.currentHeadHash,
    projectEpoch: safeProjectEpoch(synced.page.projectEpoch),
    ...parentEpoch(synced.page),
    mutation: effectiveMutation,
    ...(rollback
      ? {
          rollbackTargetId: rollback.target,
          rollbackSelectedVariableIds: rollback.ids,
        }
      : {}),
  };
  if (!draftVariables.some((variable) => variable.hasDraftChange)) {
    await settleFallbackBaseline(options, reconciliation);
    // Name the environment, so "nothing to do" can't hide that the command
    // looked at a different one than expected.
    const { environment } = await destinationFor(
      options,
      synced.workflow.publicationContext,
      synced.workflow.deviceId,
    );
    return {
      revision: synced.page.currentHeadId,
      lanes: 0,
      tombstones: 0,
      // JSON `message` status values stay stable for scripts; the human
      // renderer capitalises them.
      message: "up to date, nothing to publish",
      summary: `Nothing to publish: ${environment} already matches`,
      ...pendingActionsField(synced.workflow.pendingActions),
    };
  }
  const changes = draftVariables
    .map((variable) => publicationChangeFor(variable, synced.variables))
    .filter((change): change is PublicationChange => change !== null);
  const removedCount = changes.filter(
    (change) => change.kind === "removed",
  ).length;
  const overwrittenCount = changes.filter(
    (change) => change.kind !== "added",
  ).length;
  // Without a pulled baseline a differing Value may be a stale local copy
  // rather than an edit, so automation must not replace or remove existing
  // remote Values on that guess.
  if (
    options.noInput &&
    !options.force &&
    reconciliation?.fallback === true &&
    overwrittenCount > 0
  )
    throw new CliError(
      "conflict",
      `this machine has no record of pulling ${reconciliation.inputPath ?? "the input file"}, so publishing it would replace or remove ${overwrittenCount} existing ${overwrittenCount === 1 ? "value" : "values"} that may be newer than the file. Nothing was published. Run dotrelay pull first, or run it again with --force to publish the file as it is.`,
      { changedCount: overwrittenCount },
      "baseline_unverifiable",
    );
  // An "Only me" Value belongs to one member. Publishing your own value for
  // one a teammate set replaces theirs, and they can't get it back (ADR
  // 0008), so the review says so and automation needs --force.
  const actorUserId = synced.workflow.publicationContext.actorUserId;
  const takenOver = changes.filter((change) => {
    if (change.kind === "added") return false;
    const remote = synced.variables.find(
      (variable) => variable.name === change.name && !variable.tombstone,
    );
    return (
      remote?.ownership === "USER_DEFINED_VALUE" &&
      typeof remote.ownerUserId === "string" &&
      remote.ownerUserId.length > 0 &&
      remote.ownerUserId !== actorUserId
    );
  });
  const takeoverNames = takenOver
    .map((change) => sanitizeCliText(change.name))
    .join(", ");
  const takeoverWarning =
    takenOver.length > 0
      ? `${takeoverNames} ${takenOver.length === 1 ? "is" : "are"} another member's private ("Only me") ${takenOver.length === 1 ? "value" : "values"}. Publishing replaces ${takenOver.length === 1 ? "it" : "them"} with yours, and they lose ${takenOver.length === 1 ? "theirs" : "theirs"}. Remove ${takenOver.length === 1 ? "it" : "them"} from your file unless that's what you want.`
      : null;
  if (options.noInput && takeoverWarning && !options.force)
    throw new CliError(
      "invocation",
      `${takeoverWarning} Nothing was published. Run it again with --force to replace ${takenOver.length === 1 ? "it" : "them"}.`,
      { changedCount: takenOver.length },
      "deletion_requires_approval",
    );
  if (options.noInput && removedCount > 0 && !options.force)
    throw new CliError(
      "invocation",
      `publishing this would delete ${removedCount} ${removedCount === 1 ? "variable" : "variables"} from the environment. Nothing was published. Run it again with --force to approve the deletion.`,
      { changedCount: removedCount },
      "deletion_requires_approval",
    );
  let environmentLabel: string | undefined;
  if (!options.noInput) {
    const destination = await destinationFor(
      options,
      synced.workflow.publicationContext,
      synced.workflow.deviceId,
    );
    const output = options.terminal?.output ?? process.stderr;
    const environment = destination.environment;
    environmentLabel = environment;
    if (mutation === "ROLLBACK") {
      // The rollback review names the append-only consequence: the operator
      // approves adding a Rollback Revision, not rewriting earlier ones.
      const frame = reviewFrame({
        title: `Roll back in ${environment}`,
        danger: true,
        body: reviewBody(changes, destination, parsed.reveal, [
          `  ${paint(ROLLBACK_NOTE, "faint")}`,
        ]),
        question: rollbackConfirmQuestion(),
      });
      output.write(`${frame}\n`);
      if (!(await confirmSilent(options, rollbackConfirmQuestion())))
        throw new CliInvocationError(
          "you didn't confirm, so nothing was rolled back",
        );
    } else {
      const frame = reviewFrame({
        title: `Publish to ${environment}`,
        body: reviewBody(
          changes,
          destination,
          parsed.reveal,
          takeoverWarning
            ? wrapForRail(`▲ ${takeoverWarning}`).map(
                (row) => `  ${paint(row, "warn")}`,
              )
            : [],
        ),
        question: publicationConfirmQuestion(),
      });
      output.write(`${frame}\n`);
      if (!(await confirmSilent(options, publicationConfirmQuestion())))
        throw new CliInvocationError(
          "you didn't confirm, so nothing was published",
        );
    }
  }
  const changedCount = draftVariables.filter(
    (variable) => variable.hasDraftChange,
  ).length;
  const revisionCount =
    mutation === "ROLLBACK" ? 1 : plannedRevisionCount(draftVariables);
  let split = revisionCount > 1;
  const progressOutput = options.terminal?.output ?? process.stderr;
  // A split push can take minutes, so automation hears about it as well.
  const progressFor = (quiet: boolean): Progress =>
    createProgress({
      output: progressOutput,
      live: (progressOutput as { isTTY?: boolean }).isTTY === true,
      quiet: parsed.json || quiet,
    });
  let progress = progressFor(options.noInput === true && !split);
  if (split && !parsed.json)
    progressOutput.write(
      `${note(
        `${changedCount} changes don't fit in one revision, so they're published as ${revisionCount}. Until the last one is up, a teammate who pulls gets only some of them.`,
      )}\n`,
    );
  let step = split
    ? `Publishing revision 1 of ${revisionCount}`
    : "Encrypting and signing on this device";
  progress.start(step);
  // Tells a failure to prepare the changes from a failed upload.
  let uploading = false;
  let resized = false;
  const transport = withUploadRecords(
    synced.workflow.transport,
    options.stateDirectory,
  );
  let published: Awaited<ReturnType<typeof publishVariables>>;
  try {
    let revision = 1;
    // Set when the server has no room for a Revision that fits on its own;
    // publishVariables then sends it in smaller ones.
    let refusedForSize = false;
    const noticeRefusal = async <T>(request: Promise<T>): Promise<T> => {
      try {
        return await request;
      } catch (error) {
        refusedForSize ||=
          error instanceof ProtocolTransportError &&
          error.problem.code === "payload_too_large";
        throw error;
      }
    };
    published = await publishVariables({
      transport: {
        ...transport,
        stage: (request) => noticeRefusal(transport.stage(request)),
        finalize: (request) => noticeRefusal(transport.finalize(request)),
        begin: (request) => {
          if (refusedForSize) {
            refusedForSize = false;
            resized = true;
            split = true;
            if (options.noInput) progress = progressFor(false);
            progress.done(
              "The server has little room left for uploads, so the changes are published in smaller revisions",
            );
            step = `Publishing revision ${revision}`;
            progress.start(step);
          }
          if (!uploading && !split) {
            progress.done(
              `Encrypted and signed ${changedCount} ${changedCount === 1 ? "change" : "changes"}`,
            );
            step = "Uploading";
            progress.start(step);
          }
          uploading = true;
          return noticeRefusal(transport.begin(request));
        },
      },
      variables: draftVariables,
      context,
      onPublished: (done, total) => {
        if (!split) return;
        progress.done(`Published ${done} of ${total} changes`);
        if (done === total) return;
        revision += 1;
        step = `Publishing revision ${revision}${resized ? "" : ` of ${revisionCount}`}`;
        progress.start(step);
      },
      sleep: async (milliseconds) => {
        progress.done(
          `The server is limiting requests. Continuing in ${Math.ceil(milliseconds / 1000)} seconds`,
        );
        await (options.networkPolicy ?? defaultNetworkPolicy).sleep(
          milliseconds,
        );
        progress.start(step);
      },
    });
  } catch (error) {
    if (!uploading) {
      progress.fail("Couldn't encrypt the changes");
      if (error instanceof CliError) throw error;
      throw new CliError(
        "invocation",
        sanitizeCliText(
          error instanceof Error
            ? error.message
            : "couldn't prepare the changes",
        ).slice(0, 512) || "couldn't prepare the changes",
        {},
        "publication_invalid",
      );
    }
    progress.fail("Upload stopped");
    throw publicationFailure(error, split ? changedCount : 0);
  }
  if (!split) progress.done("Uploaded and saved on the server");
  await settleFallbackBaseline(options, reconciliation);
  return {
    revision: published.at(-1)?.request.revision.id ?? null,
    lanes: published.reduce(
      (total, artifacts) => total + artifacts.encryptedLaneCount,
      0,
    ),
    tombstones: published.reduce(
      (total, artifacts) => total + artifacts.tombstoneLaneCount,
      0,
    ),
    ...(split
      ? {
          revisions: published.map(
            (artifacts) => artifacts.request.revision.id,
          ),
        }
      : {}),
    message: mutation === "ROLLBACK" ? "Rollback published" : "Published",
    // What the person sees: how much changed, and where it went.
    summary: `${mutation === "ROLLBACK" ? "Rolled back" : "Published"} ${changes.length} ${changes.length === 1 ? "change" : "changes"}${environmentLabel ? ` to ${environmentLabel}` : ""}${split ? ` in ${published.length} revisions` : ""}`,
    ...pendingActionsField(synced.workflow.pendingActions),
  };
};

export const isUndisclosedUserDefinedValue = (
  variable: DecodedVariable,
): boolean =>
  variable.ownership === "USER_DEFINED_VALUE" &&
  !variable.tombstone &&
  variable.value === null;

export const shareEnvironmentWithPeerDevices = async (
  options: WorkflowOptions,
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
): Promise<void> => {
  // A pull can trigger peer sharing too; settle an older uncertain
  // publication before attempting that new operation.
  if (await synced.workflow.transport.recoverPublication?.()) return;
  const epochKey = synced.workflow.publicationContext.sharedValueSecret;
  if (
    !epochKey ||
    synced.workflow.boundary.peerDevices.length === 0 ||
    synced.variables.filter((variable) => !variable.tombstone).length === 0
  )
    return;
  const probe = await generateEncryptionKeyPair();
  const { publicationContext } = synced.workflow;
  try {
    // Lanes sealed before a Project epoch rotation open with that epoch's
    // key, so the probe needs the whole key ring; with only the current key
    // every pre-rotation lane would look unshared and trigger a republish.
    await decodeSyncVariables(
      synced.page,
      () => probe.privateKey,
      [],
      synced.workflow.sharedValueKeyRing ?? epochKey,
      publicationContext.actorUserId,
      publicationContext.userDefinedValueSecret,
    );
    return;
  } catch {
    // Shared Values are still sealed to this Device. Republish them with the
    // Project epoch key so other Devices can read them.
  }
  const context: PublicationContext = {
    ...synced.workflow.publicationContext,
    ...publicationFloor(synced),
    expectedHeadId: synced.page.currentHeadId,
    expectedHeadHash: synced.page.currentHeadHash,
    projectEpoch: safeProjectEpoch(synced.page.projectEpoch),
    ...parentEpoch(synced.page),
    mutation: synced.page.currentHeadId ? "MANIFEST_UPDATE" : "GENESIS",
  };
  // Another User's User-defined Value is never disclosed to this Device, so
  // it decodes as null; republishing it would fail validation for a required
  // Variable and could only ever restate its definition. Leave those lanes as
  // they are.
  const draft = synced.variables
    .filter((variable) => !isUndisclosedUserDefinedValue(variable))
    .map((variable) =>
      Object.freeze({
        ...variable,
        hasDraftChange: true,
      }),
    );
  if (draft.length === 0) return;
  await cancelOwnKilledUploads(options, synced);
  try {
    await publishVariables({
      transport: withUploadRecords(
        synced.workflow.transport,
        options.stateDirectory,
      ),
      variables: draft,
      context,
    });
  } catch (error) {
    const partial = error instanceof PartialPublicationError ? error : null;
    const cause = partial ? partial.cause : error;
    if (cause instanceof PublicationUncertainError)
      throw new CliError(
        "transient",
        cause.message,
        {},
        "publication_uncertain",
      );
    if (
      cause instanceof ProtocolTransportError &&
      cause.problem.code === "authored_at_out_of_range"
    )
      throw new CliError(
        "conflict",
        detailForProblem(cause.problem.code),
        {},
        cause.problem.code,
      );
    throw cause instanceof CliError
      ? cause
      : new CliError(
          "transient",
          (cause as { problem?: { code?: string } }).problem?.code ===
            "payload_too_large"
            ? `couldn't share this environment with your other devices: ${STAGING_FULL_DETAIL}`
            : partial
              ? `shared ${partial.publishedVariables} of this environment's ${partial.totalVariables} variables with your other devices, then stopped. Run the command again to share the rest.`
              : "couldn't share this environment with your other devices",
          {},
          "peer_share_failed",
        );
  }
};

export const ownershipByName = (
  variables: readonly DecodedVariable[],
): ReadonlyMap<string, ValueOwnership> => {
  const ownership = new Map<string, ValueOwnership>();
  for (const variable of variables) {
    if (variable.tombstone) continue;
    ownership.set(
      variable.name,
      classificationFromOwnership(variable.ownership),
    );
  }
  return ownership;
};

export const withOwnership = (
  changes: readonly DotenvDiffChange[],
  variables: readonly DecodedVariable[],
): readonly DotenvDiffChange[] => {
  const known = ownershipByName(variables);
  return Object.freeze(
    changes.map((change) => {
      const value = known.get(change.name);
      return value ? Object.freeze({ ...change, ownership: value }) : change;
    }),
  );
};

export const trackedPullOutputDetail = (outputPath: string): string =>
  [
    `${outputPath} is tracked by Git, so your next commit could include the decrypted values pulled into it. Nothing was written.`,
    "Do one of these, then pull again:",
    `  1. Untrack it and keep your local file: git rm --cached ${outputPath}`,
    "  2. Pull to a different path: dotrelay pull --output <path>",
    "DotRelay never changes your Git history or removes tracked files for you.",
  ].join("\n");

/**
 * A warning for push and init when the dotenv file they read is tracked by
 * Git: its plaintext Values are then in the repository. Unlike pull, which
 * would write new plaintext into the tracked file, reading one only warns.
 * Returns null when the file is not tracked or Git cannot tell.
 */
export const trackedInputWarning = async (
  options: WorkflowOptions,
  inputPath: string,
): Promise<string | null> => {
  const probe = options.gitTracking ?? createGitTrackingProbe();
  try {
    const info = await probe(resolve(inputPath));
    if (info.state !== "tracked") return null;
  } catch {
    return null;
  }
  return `${inputPath} is tracked by Git, so the plaintext values in it are in the repository. Untrack it with git rm --cached ${inputPath}, and change any value that was committed.`;
};

export const guardPullOutputAgainstGit = async (
  options: WorkflowOptions,
  outputPath: string,
): Promise<"established" | "present" | undefined> => {
  const probe = options.gitTracking ?? createGitTrackingProbe();
  // The recoverable copy contains just as much plaintext as the output.
  // Check both before changing either file, including a previously tracked
  // backup which an ignore pattern cannot protect.
  const paths = [outputPath, ...previousFilePaths(outputPath)];
  const tracking = await Promise.all(paths.map((path) => probe(resolve(path))));
  for (const [index, info] of tracking.entries()) {
    if (info.state === "tracked")
      throw new CliError(
        "conflict",
        trackedPullOutputDetail(paths[index] ?? outputPath),
        {},
        "output_tracked",
      );
  }
  let result: "established" | "present" | undefined;
  for (const [index, info] of tracking.entries()) {
    if (info.state === "untracked" || info.state === "ignored") {
      const exclusion = await ensureLocalGitExclusion(info, {
        includeTemporaryFiles: true,
      });
      const verified = await probe(resolve(paths[index] ?? outputPath));
      // The write's temporary file sits beside the file a symlink names.
      const temporary = await probe(
        protectedTemporaryPath(
          await resolveOutputTarget(resolve(paths[index] ?? outputPath)),
        ),
      );
      if (verified.state !== "ignored" || temporary.state !== "ignored")
        throw new CliError(
          "local-io",
          "Git still doesn't ignore the output file after DotRelay added it to .git/info/exclude, so nothing was written",
          {},
          "git_exclusion_failed",
        );
      if (result !== "established") result = exclusion;
    }
  }
  return result;
};

export const localPullChanges = async (
  outputPath: string,
  incoming: readonly DotenvEntry[],
  variables: readonly DecodedVariable[],
): Promise<readonly PublicationChange[] | null> => {
  let source: string;
  try {
    source = await readFile(outputPath, "utf8");
  } catch {
    return null;
  }
  try {
    return valueDiffsForPull(
      withOwnership(
        diffDotenvEntries(parseDotenv(source), incoming),
        variables,
      ),
    );
  } catch {
    return null;
  }
};

/**
 * Local edits in `outputPath` since the recorded Publication Baseline that
 * replacing the file with `incoming` would discard. Returns null when the
 * file's origin is unknown (no pulled baseline, or one this sync cannot
 * resolve), because a differing Value may then be either a local edit or a
 * stale copy.
 */
export const unpushedLocalChanges = async (
  options: WorkflowOptions,
  synced: Awaited<ReturnType<typeof syncWorkflow>>,
  outputPath: string,
  incoming: readonly DotenvEntry[],
): Promise<readonly UnpushedLocalChange[] | null> => {
  const environmentId = synced.page.environmentId;
  let recorded: Awaited<ReturnType<typeof readPublicationBaseline>>;
  try {
    recorded = await readPublicationBaseline(
      options.stateDirectory,
      environmentId,
      outputPath,
    );
  } catch {
    return null;
  }
  if (!recorded || recorded.origin === "fallback") return null;
  const recordedEmpty =
    recorded.revisionId === environmentId &&
    recorded.headHash === "0".repeat(96);
  const verified =
    recordedEmpty ||
    synced.page.revisions.some(
      (revision) =>
        revision.id === recorded.revisionId &&
        bytesToHex(revision.digest) === recorded.headHash,
    );
  const snapshot = recordedEmpty
    ? []
    : synced.workflow.session.revisionSnapshots().get(recorded.revisionId);
  if (!verified || !snapshot) return null;
  let local: readonly DotenvEntry[];
  try {
    local = parseDotenv(await readFile(outputPath, "utf8"));
  } catch {
    return null;
  }
  const base = snapshot
    .filter((variable) => !variable.tombstone && variable.value !== null)
    .map((variable) => ({ name: variable.name, value: variable.value ?? "" }));
  const incomingByName = new Map(
    incoming.map((entry) => [entry.name, entry.value]),
  );
  // Baselines are not refreshed by publication (ADR 0006), so a Value this
  // Device pushed after the pull still differs from the baseline. Any state
  // a verified Revision since the baseline held was published by someone;
  // only a state no Revision ever held is an unpushed local edit.
  const published = new Map<string, Set<string | null>>();
  const anchorIndex = recordedEmpty
    ? -1
    : synced.page.revisions.findIndex(
        (revision) => revision.id === recorded.revisionId,
      );
  const snapshots = synced.workflow.session.revisionSnapshots();
  for (const revision of synced.page.revisions.slice(anchorIndex + 1)) {
    const variables = snapshots.get(revision.id);
    if (!variables) continue;
    const live = new Map(
      variables
        .filter((variable) => !variable.tombstone)
        .map((variable) => [variable.name, variable.value]),
    );
    for (const name of new Set([
      ...live.keys(),
      ...local.map((entry) => entry.name),
      ...base.map((entry) => entry.name),
    ])) {
      const states = published.get(name) ?? new Set<string | null>();
      states.add(live.has(name) ? (live.get(name) ?? null) : null);
      published.set(name, states);
    }
  }
  return Object.freeze(
    diffDotenvEntries(local, base)
      .filter((change) => {
        const arriving = incomingByName.get(change.name);
        // The pull only loses an edit the incoming file does not already
        // contain: a teammate may have made the same change.
        const localState = change.kind === "removed" ? null : change.localValue;
        if ((arriving ?? null) === localState) return false;
        return !(published.get(change.name)?.has(localState) ?? false);
      })
      .map((change) => Object.freeze({ name: change.name, kind: change.kind })),
  );
};

export const pendingActionsField = (
  actions: readonly string[],
): Readonly<Record<string, unknown>> =>
  actions.length > 0 ? { pendingActions: actions } : {};

// References a human or script can use instead of scraping internal ids:
// a Variable name (resolved against the live Manifest), a Variable id, a
// Revision id, or the ordinal the human history assigns to a Revision.
const UUID_REFERENCE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ORDINAL_REFERENCE = /^(?:#)?(\d+)$/;

export const resolveRollbackTarget = (
  reference: string,
  page: SyncPageWire,
): string => {
  const trimmed = reference.trim();
  const ordinal = ORDINAL_REFERENCE.exec(trimmed);
  if (ordinal?.[1]) {
    const revision = page.revisions[Number.parseInt(ordinal[1], 10) - 1];
    if (!revision)
      throw new CliInvocationError(
        `revision ${trimmed} isn't in the verified history. This environment has ${page.revisions.length} revision${page.revisions.length === 1 ? "" : "s"}.`,
      );
    return revision.id;
  }
  if (UUID_REFERENCE.test(trimmed)) return trimmed;
  throw new CliInvocationError(
    `${trimmed} isn't a revision. Use a revision id or the number dotrelay history shows for it.`,
  );
};

export const resolveVariableReferences = (
  references: readonly string[],
  variables: readonly DecodedVariable[],
): readonly string[] => {
  const live = variables.filter((variable) => !variable.tombstone);
  const liveNames = [...new Set(live.map((variable) => variable.name))].sort();
  const ids: string[] = [];
  for (const reference of references) {
    const trimmed = reference.trim();
    if (UUID_REFERENCE.test(trimmed)) {
      if (
        !live.some(
          (variable) => variable.id.toLowerCase() === trimmed.toLowerCase(),
        )
      )
        throw new CliInvocationError(
          `variable ${trimmed} isn't in the current revision`,
        );
      ids.push(trimmed.toLowerCase());
    } else {
      const matches = live.filter((variable) => variable.name === trimmed);
      if (matches.length === 0)
        throw new CliInvocationError(
          `there's no variable called ${trimmed}. The current revision has ${liveNames.join(", ") || "no variables"}.`,
        );
      for (const variable of matches) ids.push(variable.id);
    }
  }
  return Object.freeze([...new Set(ids)]);
};
