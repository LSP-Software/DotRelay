import {
  AuditFactRepository,
  type OperationInput,
  OperationRepository,
} from "./objects";
import { archiveMembershipPeriod } from "./membership-periods";
import {
  EnvironmentNotActiveError,
  InvitationNotPendingError,
  managedRoleAction,
  MembershipNotActiveError,
  normalizeEnvironmentLabel,
  OwnerTransferRequiredError,
  type PersistenceClient,
  PendingInvitationLimitError,
  ProjectNotActiveError,
  requireActiveDevice,
  requireTeamAction,
  TeamNotActiveError,
} from "./repository-core";
import { ProjectRotationObligationRepository } from "./rotation-obligations";
import { inShortTransaction, type TransactionDatabase } from "./transaction";

/** Unused, unexpired, unrevoked, undeclined invitations one Team may hold. */
export const MAX_PENDING_INVITATIONS_PER_TEAM = 50;

const MEMBERSHIP_INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000;

const pendingInvitationWhere = (now: Date) => ({
  acceptedAt: null,
  revokedAt: null,
  declinedAt: null,
  expiresAt: { gt: now },
});
export type TeamCreationInput = Readonly<{
  readonly teamId?: string;
  readonly serverProfileId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly operation: OperationInput & { readonly actorDeviceId: string };
  readonly now?: Date;
}>;

export class AdministrationRepository {
  private readonly operations = new OperationRepository();
  private readonly audit = new AuditFactRepository();

  async createTeamWithOwner(
    database: TransactionDatabase,
    input: TeamCreationInput,
  ) {
    return inShortTransaction(database, async (transaction) => {
      const now = input.now ?? new Date();
      await requireActiveDevice(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
      );
      if (input.operation.actorUserId !== input.ownerUserId)
        throw new Error("Team owner must be the operation actor");
      const owner = await transaction.user.findUnique({
        where: { id: input.ownerUserId },
        select: { serverProfileId: true },
      });
      if (!owner || owner.serverProfileId !== input.serverProfileId)
        throw new Error("Team owner belongs to another Server Profile");
      const existingTeam = await transaction.team.findFirst({
        where: {
          serverProfileId: input.serverProfileId,
          name: input.name,
          lifecycle: "ACTIVE",
          memberships: {
            some: {
              userId: input.ownerUserId,
              role: "OWNER",
              lifecycle: "ACTIVE",
            },
          },
        },
      });
      if (existingTeam)
        return {
          existing: true as const,
          team: existingTeam,
        };
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      const team = await transaction.team.create({
        data: {
          id: input.teamId ?? crypto.randomUUID(),
          serverProfileId: input.serverProfileId,
          name: input.name,
          createdAt: now,
        },
      });
      const membership = await transaction.membership.create({
        data: {
          id: crypto.randomUUID(),
          teamId: team.id,
          userId: input.ownerUserId,
          role: "OWNER",
          lifecycle: "ACTIVE",
          createdAt: now,
          activatedAt: now,
        },
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "TEAM_CREATED",
        actorUserId: input.operation.actorUserId,
        actorDeviceId: input.operation.actorDeviceId,
        entityKind: "TEAM",
        entityId: team.id,
        newLifecycle: "ACTIVE",
      });
      return { operation: operation.operation, team, membership };
    });
  }

  async archiveProject(
    database: TransactionDatabase,
    input: Readonly<{
      projectId: string;
      operation: OperationInput;
      now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "projects" WHERE "id" = ${input.projectId} FOR UPDATE`;
      const lockedProject = await transaction.project.findUnique({
        where: { id: input.projectId },
      });
      if (!lockedProject) throw new Error("Project not found");
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        lockedProject.teamId,
        "ADMINISTER_PROJECT",
      );
      // A committed command with this Idempotency-Key is final: replay its
      // recorded outcome before checking the lifecycle it already changed.
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (lockedProject.lifecycle !== "ACTIVE")
        throw new ProjectNotActiveError();
      const project = await transaction.project.update({
        where: { id: input.projectId },
        data: { lifecycle: "ARCHIVED", archivedAt: input.now ?? new Date() },
      });
      const now = input.now ?? new Date();
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "PROJECT_ARCHIVED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "PROJECT",
        entityId: project.id,
        priorLifecycle: "ACTIVE",
        newLifecycle: "ARCHIVED",
      });
      return { operation: operation.operation, project };
    });
  }

  async restoreProject(
    database: TransactionDatabase,
    input: Readonly<{
      projectId: string;
      operation: OperationInput;
      now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "projects" WHERE "id" = ${input.projectId} FOR UPDATE`;
      const lockedProject = await transaction.project.findUnique({
        where: { id: input.projectId },
      });
      if (!lockedProject) throw new Error("Project not found");
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        lockedProject.teamId,
        "ADMINISTER_PROJECT",
      );
      // A committed command with this Idempotency-Key is final: replay its
      // recorded outcome before checking the lifecycle it already changed.
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (lockedProject.lifecycle !== "ARCHIVED")
        throw new Error("Project is not archived");
      const project = await transaction.project.update({
        where: { id: input.projectId },
        data: { lifecycle: "ACTIVE", archivedAt: null },
      });
      const now = input.now ?? new Date();
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "PROJECT_RESTORED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "PROJECT",
        entityId: project.id,
        priorLifecycle: "ARCHIVED",
        newLifecycle: "ACTIVE",
      });
      return { operation: operation.operation, project };
    });
  }

  async archiveEnvironment(
    database: TransactionDatabase,
    input: Readonly<{
      environmentId: string;
      operation: OperationInput;
      now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      // Lock the owning project before the environment, matching rotation and
      // publication, so a concurrent epoch rotation's active-environment read
      // cannot interleave with this lifecycle change on the same project.
      const projectRef = await transaction.environment.findUnique({
        where: { id: input.environmentId },
        select: { projectId: true },
      });
      if (!projectRef) throw new Error("Environment not found");
      await transaction.$executeRaw`SELECT "id" FROM "projects" WHERE "id" = ${projectRef.projectId} FOR UPDATE`;
      await transaction.$executeRaw`SELECT "id" FROM "environments" WHERE "id" = ${input.environmentId} FOR UPDATE`;
      const lockedEnvironment = await transaction.environment.findUnique({
        where: { id: input.environmentId },
        include: { project: true },
      });
      if (!lockedEnvironment) throw new Error("Environment not found");
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        lockedEnvironment.project.teamId,
        "ADMINISTER_ENVIRONMENT",
      );
      // A committed command with this Idempotency-Key is final: replay its
      // recorded outcome before checking the lifecycle it already changed.
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (lockedEnvironment.lifecycle !== "ACTIVE")
        throw new EnvironmentNotActiveError();
      const environment = await transaction.environment.update({
        where: { id: input.environmentId },
        data: {
          lifecycle: "ARCHIVED",
          archivedAt: input.now ?? new Date(),
        },
      });
      const now = input.now ?? new Date();
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "ENVIRONMENT_ARCHIVED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "ENVIRONMENT",
        entityId: environment.id,
        priorLifecycle: "ACTIVE",
        newLifecycle: "ARCHIVED",
      });
      return { operation: operation.operation, environment };
    });
  }

  async restoreEnvironment(
    database: TransactionDatabase,
    input: Readonly<{
      environmentId: string;
      operation: OperationInput;
      now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      // Lock the owning project before the environment so a concurrent epoch
      // rotation's active-environment read cannot interleave with this restore
      // (an archived environment restored mid-rotation would escape the
      // rotation's transition set); the re-read below sees the lifecycle
      // under both locks.
      const projectRef = await transaction.environment.findUnique({
        where: { id: input.environmentId },
        select: { projectId: true },
      });
      if (!projectRef) throw new Error("Environment not found");
      await transaction.$executeRaw`SELECT "id" FROM "projects" WHERE "id" = ${projectRef.projectId} FOR UPDATE`;
      await transaction.$executeRaw`SELECT "id" FROM "environments" WHERE "id" = ${input.environmentId} FOR UPDATE`;
      const lockedEnvironment = await transaction.environment.findUnique({
        where: { id: input.environmentId },
        include: { project: true },
      });
      if (!lockedEnvironment) throw new Error("Environment not found");
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        lockedEnvironment.project.teamId,
        "ADMINISTER_ENVIRONMENT",
      );
      // A committed command with this Idempotency-Key is final: replay its
      // recorded outcome before checking the lifecycle it already changed.
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (lockedEnvironment.lifecycle !== "ARCHIVED")
        throw new Error("Environment is not archived");
      if (lockedEnvironment.project.lifecycle !== "ACTIVE")
        throw new Error("Project is archived");
      const environment = await transaction.environment.update({
        where: { id: input.environmentId },
        data: { lifecycle: "ACTIVE", archivedAt: null },
      });
      const now = input.now ?? new Date();
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "ENVIRONMENT_RESTORED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "ENVIRONMENT",
        entityId: environment.id,
        priorLifecycle: "ARCHIVED",
        newLifecycle: "ACTIVE",
      });
      return { operation: operation.operation, environment };
    });
  }
}

export class MembershipAdministrationRepository {
  private readonly operations = new OperationRepository();
  private readonly audit = new AuditFactRepository();

  async invite(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly teamId: string;
      readonly invitationId?: string;
      readonly providerSubject: string;
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${input.teamId} FOR UPDATE`;
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        input.teamId,
        "INVITE_MEMBER",
      );
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      const team = await transaction.team.findUnique({
        where: { id: input.teamId },
        select: { lifecycle: true },
      });
      if (team?.lifecycle !== "ACTIVE") throw new TeamNotActiveError();
      if (input.providerSubject.length === 0)
        throw new Error("GitHub provider subject is required");
      const now = input.now ?? new Date();
      // The Team row is locked above, so concurrent invitations count
      // against the cap one at a time.
      const pending = await transaction.membershipInvitation.count({
        where: { teamId: input.teamId, ...pendingInvitationWhere(now) },
      });
      if (pending >= MAX_PENDING_INVITATIONS_PER_TEAM)
        throw new PendingInvitationLimitError();
      const invitation = await transaction.membershipInvitation.create({
        data: {
          id: input.invitationId ?? crypto.randomUUID(),
          teamId: input.teamId,
          providerSubject: input.providerSubject,
          expiresAt: new Date(
            now.getTime() + MEMBERSHIP_INVITATION_LIFETIME_MS,
          ),
          createdAt: now,
        },
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "MEMBERSHIP_INVITED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "INVITATION",
        entityId: invitation.id,
      });
      return { operation: operation.operation, invitation };
    });
  }

  async accept(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly invitationId: string;
      readonly userId: string;
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      // Lock the Team, then the invitation, as revoking an invitation and
      // deleting the Team do. The Team also comes before the operation insert
      // below, which can take a key share on the accepting User row via its
      // foreign key: membership activation takes Team locks before User locks
      // too. An invitation never changes Team.
      const addressed = await transaction.membershipInvitation.findUnique({
        where: { id: input.invitationId },
        select: { teamId: true },
      });
      if (addressed)
        await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${addressed.teamId} FOR UPDATE`;
      await transaction.$executeRaw`SELECT "id" FROM "membership_invitations" WHERE "id" = ${input.invitationId} FOR UPDATE`;
      const invitation = await transaction.membershipInvitation.findUnique({
        where: { id: input.invitationId },
      });
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (input.operation.actorUserId !== input.userId)
        throw new Error("Membership invitation must be accepted by its User");
      const user = await transaction.user.findUnique({
        where: { id: input.userId },
      });
      if (!invitation || !user) throw new Error("Invitation or User not found");
      if (
        invitation.acceptedAt ||
        invitation.revokedAt ||
        invitation.declinedAt ||
        invitation.expiresAt <= (input.now ?? new Date())
      )
        throw new InvitationNotPendingError();
      if (user.githubSubject !== invitation.providerSubject)
        throw new Error("Membership invitation is addressed to another User");
      const team = await transaction.team.findUnique({
        where: { id: invitation.teamId },
        select: { serverProfileId: true, lifecycle: true },
      });
      if (team?.lifecycle !== "ACTIVE") throw new TeamNotActiveError();
      if (!team || team.serverProfileId !== user.serverProfileId)
        throw new Error(
          "Membership invitation belongs to another Server Profile",
        );
      const now = input.now ?? new Date();
      const priorMembership = await transaction.membership.findUnique({
        where: {
          teamId_userId: { teamId: invitation.teamId, userId: user.id },
        },
      });
      if (priorMembership && priorMembership.lifecycle !== "REMOVED")
        throw new Error("User is already a member of the Team");
      // Reviving a removed Membership reuses its row (ADR 0017); its
      // finished period is archived first so history stays verifiable.
      if (priorMembership)
        await archiveMembershipPeriod(transaction, priorMembership);
      const membership = priorMembership
        ? await transaction.membership.update({
            where: { id: priorMembership.id },
            data: {
              lifecycle: "PENDING_KEY_GRANT",
              role: "MEMBER",
              invitationId: invitation.id,
              activatedAt: null,
              removedAt: null,
            },
          })
        : await transaction.membership.create({
            data: {
              id: crypto.randomUUID(),
              teamId: invitation.teamId,
              userId: user.id,
              invitationId: invitation.id,
              createdAt: now,
            },
          });
      await transaction.membershipInvitation.update({
        where: { id: invitation.id },
        data: { acceptedByUserId: user.id, acceptedAt: now },
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "MEMBERSHIP_ACCEPTED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "MEMBERSHIP",
        entityId: membership.id,
        ...(priorMembership
          ? { priorLifecycle: priorMembership.lifecycle }
          : {}),
        newLifecycle: "PENDING_KEY_GRANT",
      });
      return { operation: operation.operation, membership };
    });
  }

  // An active owner or admin withdraws a pending invitation of the Team.
  async revokeInvitation(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly teamId: string;
      readonly invitationId: string;
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${input.teamId} FOR UPDATE`;
      await transaction.$executeRaw`SELECT "id" FROM "membership_invitations" WHERE "id" = ${input.invitationId} FOR UPDATE`;
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        input.teamId,
        "INVITE_MEMBER",
      );
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      const invitation = await transaction.membershipInvitation.findUnique({
        where: { id: input.invitationId },
      });
      if (!invitation || invitation.teamId !== input.teamId)
        throw new Error("Membership invitation not found");
      const now = input.now ?? new Date();
      if (
        invitation.acceptedAt ||
        invitation.revokedAt ||
        invitation.declinedAt ||
        invitation.expiresAt <= now
      )
        throw new InvitationNotPendingError();
      const revoked = await transaction.membershipInvitation.update({
        where: { id: invitation.id },
        data: { revokedAt: now },
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "INVITATION_REVOKED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "INVITATION",
        entityId: invitation.id,
        priorLifecycle: "PENDING",
        newLifecycle: "REVOKED",
      });
      return { operation: operation.operation, invitation: revoked };
    });
  }

  // The addressed User turns a pending invitation down. Like acceptance, it
  // needs no Device.
  async declineInvitation(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly invitationId: string;
      readonly userId: string;
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "membership_invitations" WHERE "id" = ${input.invitationId} FOR UPDATE`;
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (input.operation.actorUserId !== input.userId)
        throw new Error("Membership invitation must be declined by its User");
      const [invitation, user] = await Promise.all([
        transaction.membershipInvitation.findUnique({
          where: { id: input.invitationId },
          include: { team: { select: { serverProfileId: true } } },
        }),
        transaction.user.findUnique({ where: { id: input.userId } }),
      ]);
      if (!invitation || !user) throw new Error("Invitation or User not found");
      // Someone else's invitation is reported as missing, not forbidden, so
      // the endpoint is not an oracle for invitation ids.
      if (
        user.githubSubject !== invitation.providerSubject ||
        invitation.team.serverProfileId !== user.serverProfileId
      )
        throw new Error("Membership invitation not found");
      const now = input.now ?? new Date();
      if (
        invitation.acceptedAt ||
        invitation.revokedAt ||
        invitation.declinedAt ||
        invitation.expiresAt <= now
      )
        throw new InvitationNotPendingError();
      const declined = await transaction.membershipInvitation.update({
        where: { id: invitation.id },
        data: { declinedAt: now },
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "INVITATION_DECLINED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "INVITATION",
        entityId: invitation.id,
        priorLifecycle: "PENDING",
        newLifecycle: "DECLINED",
      });
      return { operation: operation.operation, invitation: declined };
    });
  }

  async changeRole(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly teamId: string;
      readonly membershipId: string;
      readonly role: "OWNER" | "ADMIN" | "MEMBER";
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${input.teamId} FOR UPDATE`;
      const membership = await transaction.membership.findUnique({
        where: { id: input.membershipId },
      });
      if (!membership || membership.teamId !== input.teamId)
        throw new Error("Membership not found");
      if (membership.lifecycle === "REMOVED")
        throw new Error("Membership is removed");
      const managedRole =
        membership.role === "OWNER" || input.role === "OWNER"
          ? "OWNER"
          : membership.role === "ADMIN" || input.role === "ADMIN"
            ? "ADMIN"
            : "MEMBER";
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        input.teamId,
        managedRoleAction(managedRole),
      );
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      const changed = await transaction.membership.update({
        where: { id: membership.id },
        data: { role: input.role },
      });
      const now = input.now ?? new Date();
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "MEMBERSHIP_ROLE_CHANGED",
        actorUserId: input.operation.actorUserId,
        ...(input.operation.actorDeviceId
          ? { actorDeviceId: input.operation.actorDeviceId }
          : {}),
        entityKind: "MEMBERSHIP",
        entityId: membership.id,
        priorLifecycle: membership.role,
        newLifecycle: input.role,
      });
      return { operation: operation.operation, membership: changed };
    });
  }

  async remove(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly teamId: string;
      readonly membershipId: string;
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${input.teamId} FOR UPDATE`;
      const membership = await transaction.membership.findUnique({
        where: { id: input.membershipId },
      });
      if (!membership || membership.teamId !== input.teamId)
        throw new Error("Membership not found");
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        input.teamId,
        managedRoleAction(membership.role),
      );
      // A committed command with this Idempotency-Key is final: replay its
      // recorded outcome before checking the lifecycle it already changed.
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      if (membership.lifecycle === "REMOVED")
        throw new Error("Membership is already removed");
      const now = input.now ?? new Date();
      const removed = await endMembership(transaction, {
        membership,
        operation: input.operation,
        now,
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      return { operation: operation.operation, membership: removed };
    });
  }

  // A Member ends their own Membership (ADR 0019). It is a removal with the
  // Member as actor; only the session's own User may leave, and the Team's
  // last active owner may not while anyone else remains.
  async leave(
    database: TransactionDatabase,
    input: Readonly<{
      readonly operation: OperationInput;
      readonly teamId: string;
      readonly now?: Date;
    }>,
  ) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${input.teamId} FOR UPDATE`;
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      const [team, membership] = await Promise.all([
        transaction.team.findUnique({
          where: { id: input.teamId },
          select: { lifecycle: true },
        }),
        transaction.membership.findUnique({
          where: {
            teamId_userId: {
              teamId: input.teamId,
              userId: input.operation.actorUserId,
            },
          },
        }),
      ]);
      if (team?.lifecycle !== "ACTIVE") throw new TeamNotActiveError();
      if (!membership || membership.lifecycle === "REMOVED")
        throw new MembershipNotActiveError();
      await requireLeavePermitted(transaction, membership);
      const now = input.now ?? new Date();
      const removed = await endMembership(transaction, {
        membership,
        operation: input.operation,
        now,
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      return { operation: operation.operation, membership: removed };
    });
  }
}

/**
 * The Team's last active owner may not leave while another Member remains,
 * and its only Member may not leave at all: ownership moves first, or the
 * Team is deleted.
 */
export const requireLeavePermitted = async (
  transaction: PersistenceClient,
  membership: Readonly<{
    readonly id: string;
    readonly teamId: string;
    readonly role: string;
    readonly lifecycle: string;
  }>,
) => {
  const others = await transaction.membership.findMany({
    where: {
      teamId: membership.teamId,
      id: { not: membership.id },
      lifecycle: { not: "REMOVED" },
    },
    select: { role: true, lifecycle: true },
  });
  if (others.length === 0) throw new OwnerTransferRequiredError();
  if (
    membership.role === "OWNER" &&
    membership.lifecycle === "ACTIVE" &&
    !others.some(
      (other) => other.role === "OWNER" && other.lifecycle === "ACTIVE",
    )
  )
    throw new OwnerTransferRequiredError();
};

/**
 * Ends one Membership inside the caller's transaction: the shared path for
 * removal, leaving, and Account deletion. An active Member held the Team's
 * Project keys, so each Project owes a rotation; a pending Member never
 * received keys in this period.
 */
export const endMembership = async (
  transaction: PersistenceClient,
  input: Readonly<{
    readonly membership: Readonly<{
      readonly id: string;
      readonly teamId: string;
      readonly lifecycle: "PENDING_KEY_GRANT" | "ACTIVE" | "REMOVED";
    }>;
    readonly operation: OperationInput;
    readonly now: Date;
    readonly owesRotation?: boolean;
  }>,
) => {
  const { membership, now } = input;
  const priorLifecycle = membership.lifecycle;
  const removed = await transaction.membership.update({
    where: { id: membership.id },
    data: { lifecycle: "REMOVED", removedAt: now },
  });
  if (priorLifecycle === "ACTIVE" && input.owesRotation !== false)
    await new ProjectRotationObligationRepository().recordMembershipRemoval(
      transaction,
      { teamId: membership.teamId, membershipId: membership.id, now },
    );
  await new AuditFactRepository().append(transaction, {
    operationId: input.operation.id,
    kind: "MEMBERSHIP_REMOVED",
    actorUserId: input.operation.actorUserId,
    ...(input.operation.actorDeviceId
      ? { actorDeviceId: input.operation.actorDeviceId }
      : {}),
    entityKind: "MEMBERSHIP",
    entityId: membership.id,
    priorLifecycle,
    newLifecycle: "REMOVED",
  });
  return removed;
};

export type ProjectCreationInput = Readonly<{
  readonly operation: OperationInput & { readonly actorDeviceId: string };
  readonly teamId: string;
  readonly projectId?: string;
  readonly githubRepositoryId: bigint;
  /**
   * Label of the Project's first Environment (default `default`). A Project
   * that already exists keeps its Environments.
   */
  readonly environmentLabel?: string;
  readonly now?: Date;
}>;

export class ProjectRepository {
  private readonly operations = new OperationRepository();
  private readonly audit = new AuditFactRepository();

  async create(database: TransactionDatabase, input: ProjectCreationInput) {
    return inShortTransaction(database, async (transaction) => {
      await transaction.$executeRaw`SELECT "id" FROM "teams" WHERE "id" = ${input.teamId} FOR UPDATE`;
      await requireTeamAction(
        transaction,
        input.operation.actorUserId,
        input.operation.actorDeviceId,
        input.teamId,
        "ADMINISTER_PROJECT",
      );
      const team = await transaction.team.findUnique({
        where: { id: input.teamId },
        select: { lifecycle: true },
      });
      if (team?.lifecycle !== "ACTIVE") throw new Error("Team is archived");
      if (input.githubRepositoryId <= 0n)
        throw new Error("GitHub Repository id must be positive");
      const environmentLabel = normalizeEnvironmentLabel(
        input.environmentLabel,
      );
      const existingProject = await transaction.project.findFirst({
        where: {
          teamId: input.teamId,
          githubRepositoryId: input.githubRepositoryId,
          lifecycle: "ACTIVE",
        },
      });
      if (existingProject) {
        const environment =
          (await transaction.environment.findFirst({
            where: {
              projectId: existingProject.id,
              lifecycle: "ACTIVE",
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          })) ??
          (await transaction.environment.create({
            data: {
              id: crypto.randomUUID(),
              projectId: existingProject.id,
              createdByUserId: input.operation.actorUserId,
              label: environmentLabel,
              createdAt: input.now ?? new Date(),
            },
          }));
        return {
          existing: true as const,
          project: existingProject,
          environment,
        };
      }
      const operation = await this.operations.begin(
        transaction,
        input.operation,
      );
      if (operation.idempotent) return operation;
      const now = input.now ?? new Date();
      const project = await transaction.project.create({
        data: {
          id: input.projectId ?? crypto.randomUUID(),
          teamId: input.teamId,
          githubRepositoryId: input.githubRepositoryId,
          createdByUserId: input.operation.actorUserId,
          createdAt: now,
        },
      });
      const environment = await transaction.environment.create({
        data: {
          id: crypto.randomUUID(),
          projectId: project.id,
          createdByUserId: input.operation.actorUserId,
          label: environmentLabel,
          createdAt: now,
        },
      });
      await transaction.operation.update({
        where: { id: operation.operation.id },
        data: { status: "COMMITTED", committedAt: now },
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "PROJECT_CREATED",
        actorUserId: input.operation.actorUserId,
        actorDeviceId: input.operation.actorDeviceId,
        entityKind: "PROJECT",
        entityId: project.id,
        newLifecycle: "ACTIVE",
      });
      await this.audit.append(transaction, {
        operationId: operation.operation.id,
        kind: "ENVIRONMENT_CREATED",
        actorUserId: input.operation.actorUserId,
        actorDeviceId: input.operation.actorDeviceId,
        entityKind: "ENVIRONMENT",
        entityId: environment.id,
        newLifecycle: "ACTIVE",
      });
      return { operation: operation.operation, project, environment };
    });
  }
}
