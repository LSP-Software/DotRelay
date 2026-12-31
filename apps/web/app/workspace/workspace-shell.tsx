"use client";

import {
  createBrowserDeviceStorage,
  createBrowserProfilePinStore,
  deviceKeyFingerprint,
  loadDeviceKeyMaterial,
  passkeyPrfSupported,
  uuidToBytes,
} from "@dotrelay/client";
import {
  Archive,
  Braces,
  ChevronDown,
  ChevronRight,
  Check,
  FolderGit2,
  KeyRound,
  LockKeyhole,
  LogOut,
  Menu,
  MonitorSmartphone,
  RotateCcw,
  Users,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CopyableCommand } from "@/components/copyable-command";
import { GitHubAppAccessHint } from "@/components/github-app-access-hint";
import { CommandText, InlineCommand } from "@/components/inline-command";
import { BrandLink } from "@/components/site-shell";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  type AccountKeyActor,
  type AccountKeyWrapperEntry,
  fetchAccountKeyWrappers,
} from "@/lib/account-keys";
import {
  addEncryptionPassword,
  addPasskeyPrf,
  commitPresentedRecoveryCode,
  discardPresentedRecoveryCode,
  loadDeviceSigningKey,
  type RecoveryCeremony,
  removeEncryptionPassword,
  removePasskeyPrf,
  rotateRecoveryCode,
  sendAccountKeyTransfer,
  setupAccountRecovery,
  unlockAccount,
  unlockMethods,
} from "@/lib/account-recovery";
import {
  confirmMember,
  publishOwnBrowserRoster,
  resolveMemberTrust,
} from "@/lib/account-trust";
import { PRIVATE_ALPHA_PATH } from "@/lib/alpha-admission";
import {
  restoreBrowserAccountKey,
  saveBrowserAccountKey,
} from "@/lib/browser-account-key";
import {
  forgetDeletedAccount,
  forgetThisBrowser,
  storedBrowserDeviceIds,
} from "@/lib/browser-storage";
import {
  type PendingEnrollment,
  ACCOUNT_EXISTS_MESSAGE,
  provisionBrowserDevice as provisionBrowserDeviceFlow,
  repairStaleEpoch as repairStaleEpochFlow,
} from "@/lib/device-provisioning";
import {
  browserDeviceProof,
  fetchWithDeviceProof,
  forgetDeviceProofs,
  knownDeviceProof,
} from "@/lib/device-proof";
import {
  type EnvironmentContextIdentity,
  environmentContextIdentity,
  environmentContextKey,
  planContextSwitch,
} from "@/lib/environment-context";
import type { EnvironmentProtocolSession } from "@/lib/environment-protocol-session";
import {
  displayedSetupAction,
  isPrivilegedRole,
  nextSetupAction,
  type SetupAction,
} from "@/lib/environment-workflow";
import {
  buildGettingStarted,
  readGettingStartedDismissed,
  writeGettingStartedDismissed,
} from "@/lib/getting-started";
import { provisionTeamMember } from "@/lib/membership-provisioning";
import {
  acceptTeamInvitation,
  changeEnvironmentLifecycle,
  changeProjectLifecycle,
  changeTeamMemberRole,
  createTeamInvitation,
  declineTeamInvitation,
  fetchMyInvitations,
  fetchTeamMemberships,
  type MyInvitations,
  type ResolvedGitHubUser,
  removeTeamMember,
  resolveGitHubLogin,
  revokeTeamInvitation,
  type TeamMembershipState,
} from "@/lib/team-administration";
import { cn } from "@/lib/utils";
import {
  emptyWorkspaceBoundary,
  enrolledDeviceRows,
  type MembershipRole,
  projectDisplayName,
  type ResourceLifecycle,
  resolveApiOrigin,
  resolveWorkspaceProfileId,
  rotationOwedCause,
  type WorkspaceBoundary,
  type WorkspaceProfileId,
  type WorkspaceProject,
  workspaceProfileCatalog,
  fetchWorkspaceBoundary,
} from "@/lib/workspace-boundary";
import {
  parseWorkspaceLocation,
  resolveWorkspaceLocation,
  sameWorkspaceLocation,
  serializeWorkspaceLocation,
  type WorkspaceLocation,
  type WorkspaceMissingResource,
  type WorkspaceView,
} from "@/lib/workspace-location";
import {
  RecoveryArea,
  RecoveryCodeDialog,
  RemovePasskeyDialog,
  RemovePasswordDialog,
} from "@/lib/workspace-recovery-views";
import {
  createWorkspaceRefreshLoop,
  loadWorkspaceSession,
  workspaceBoundaryRefreshMs,
} from "@/lib/workspace-session";
import { EnvironmentEditor } from "./environment-editor";
import { NewEnvironmentDialog } from "./new-environment-dialog";
import {
  GettingStartedGuide,
  GettingStartedResume,
} from "./getting-started-guide";
import {
  CancelInvitationDialog,
  ConfirmFingerprintDialog,
  DeclineInvitationDialog,
  DeviceRevokedDialog,
  type FingerprintTarget,
  type InvitationTarget,
  MemberRemovedNotice,
  PROJECT_ROTATE_COMMAND,
  type RemovalTarget,
  RemoveMemberDialog,
  RevokeDeviceDialog,
  RoleChangeDialog,
  type RoleChangeTarget,
} from "./team-dialogs";
import { AccountSettingsSection, TeamLifecycleCard } from "./account-lifecycle";

type ProfileId = WorkspaceProfileId;
type ConnectionState = "loading" | "online" | "offline";

type SelectionRequest = Readonly<{
  readonly profileId?: ProfileId | undefined;
  readonly teamId: string | null;
  readonly projectId: string | null;
  readonly environmentId: string | null;
  readonly view: WorkspaceView;
}>;

type RetainedEditorContext = Readonly<{
  readonly identity: EnvironmentContextIdentity;
  readonly session: EnvironmentProtocolSession | null;
  readonly available: boolean;
  readonly setupAction: SetupAction | null;
  readonly setupCommand?: string | undefined;
  readonly setupMessage?: string | null;
}>;

type DraftState = Readonly<{
  readonly dirty: boolean;
  readonly changedVariableNames: readonly string[];
}>;

type PendingSwitch = Readonly<{
  readonly target: WorkspaceLocation;
  readonly rebinding: boolean;
  readonly leavingLabel: string;
  readonly targetLabel?: string | undefined;
  readonly details: readonly string[];
  // history.go delta that returns the browser to the entry the user left
  // when dismissing a prompt opened by Back/Forward.
  readonly restore?: number | undefined;
}>;

const HOSTED_API_ORIGIN = "https://api.dotrelay.dev";
const environmentDisplayLabel = (
  environment: WorkspaceProject["environments"][number] | null | undefined,
  project: WorkspaceProject | null | undefined,
): string =>
  environment && project
    ? `${environment.label} · ${projectDisplayName(project)}`
    : (environment?.label ?? "an environment");

// The deployment decides which Server Profile this shell is bound to. Only
// the explicit development fixture keeps the URL-driven preview selector, so
// a live deployment can never be pointed at another backend from the browser.
const DEPLOYMENT_PROFILE_ID: WorkspaceProfileId = resolveWorkspaceProfileId();
const WORKSPACE_FIXTURE =
  process.env.NEXT_PUBLIC_DOTRELAY_WORKSPACE_FIXTURE === "1";

const roleDisclosure: Readonly<Record<MembershipRole, string>> = {
  OWNER:
    "As an owner, you can invite and remove people, change roles, and manage projects and environments.",
  ADMIN:
    "As an admin, you can invite and remove members and manage projects and environments. You can't change owners or other admins.",
  MEMBER: "As a member, you can see team values and edit your own values.",
};

// A Member's account identity state (ADR 0015, ADR 0022) and fingerprint.
const MemberAccountTrust = ({
  trust,
  self,
  onTrust,
}: Readonly<{
  trust:
    | Readonly<{
        status: string;
        fingerprint: string | null;
        confirmed: boolean;
      }>
    | undefined;
  self: boolean;
  onTrust: () => void;
}>) => {
  if (!trust) return null;
  // Pinned on first sight in this browser: their history verifies, but no
  // project key is taken from them until the fingerprint is confirmed.
  const unconfirmed = trust.status === "verified" && !self && !trust.confirmed;
  const blocked =
    trust.status === "identity-changed" ||
    trust.status === "rollback" ||
    trust.status === "invalid";
  return (
    <div
      className="mt-1 flex flex-col gap-1"
      data-testid="member-account-trust"
    >
      <div className="flex items-center gap-2">
        {unconfirmed ? (
          <Badge variant="secondary">Not confirmed</Badge>
        ) : trust.status === "verified" && self ? (
          <Badge variant="outline">Your fingerprint</Badge>
        ) : trust.status === "verified" ? (
          <Badge variant="outline">Verified account</Badge>
        ) : trust.status === "unverified" ? (
          <Badge variant="secondary">No signed device list</Badge>
        ) : (
          <Badge variant="destructive">
            {trust.status === "identity-changed"
              ? "Account key changed"
              : trust.status === "rollback"
                ? "Device list rolled back"
                : "Device list failed verification"}
          </Badge>
        )}
        {trust.status === "identity-changed" ? (
          <Button size="sm" variant="outline" onClick={onTrust}>
            Trust new key
          </Button>
        ) : unconfirmed ? (
          <Button size="sm" variant="outline" onClick={onTrust}>
            Confirm fingerprint
          </Button>
        ) : null}
      </div>
      {trust.fingerprint ? (
        <code className="text-xs text-muted-foreground">
          {trust.fingerprint}
        </code>
      ) : null}
      {unconfirmed ? (
        <p className="text-xs text-muted-foreground">
          Compare this fingerprint with the member before you confirm it. Until
          then, this browser takes no project key from them.
        </p>
      ) : null}
      {blocked ? (
        <p className="text-xs text-destructive">
          {trust.status === "identity-changed"
            ? "Keys aren't shared with this member until you compare the fingerprint with them and trust it."
            : trust.status === "rollback"
              ? "Keys aren't shared with this member: their device list is older than one this browser already saw. Ask them to open DotRelay on one of their devices; if this persists, contact your server administrator."
              : "Keys aren't shared with this member: their device list didn't verify against their account key. Ask them to open DotRelay on one of their devices; if this persists, contact your server administrator."}
        </p>
      ) : null}
    </div>
  );
};

const shortDate = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });

const roleLabel = (role: MembershipRole | undefined): string =>
  role === "OWNER" ? "Owner" : role === "ADMIN" ? "Admin" : "Member";

const memberLabel = (
  member: Readonly<{
    name: string | null;
    githubSubject: string;
    deleted?: boolean;
  }>,
): string =>
  member.deleted
    ? "Deleted user"
    : (member.name ?? `GitHub ${member.githubSubject}`);

const invitationLabel = (
  invitation: Readonly<{ providerSubject: string; githubLogin?: string }>,
): string =>
  invitation.githubLogin
    ? `@${invitation.githubLogin}`
    : `GitHub ${invitation.providerSubject}`;

// Invitation and expiry timestamps are absolute, so a human-readable date is
// shown rather than a raw offset.
const formatDate = (iso: string | undefined): string => {
  if (!iso) return "unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

const missingResourceCopy: Readonly<
  Record<
    WorkspaceMissingResource["kind"],
    Readonly<{ title: string; description: string }>
  >
> = {
  team: {
    title: "That team is no longer available",
    description:
      "It may have been deleted, or you may have lost access. You're now viewing the first available team.",
  },
  project: {
    title: "That project is no longer available",
    description:
      "It may have been archived or deleted, or you may have lost access. Choose another project to continue.",
  },
  environment: {
    title: "That environment is no longer available",
    description:
      "It may have been deleted, or you may have lost access. You're now viewing the project's first available environment.",
  },
};

// The search strings of the history entries the shell committed itself, plus
// the position it believes it holds. Module-scoped so the bookkeeping
// survives a remount of the shell within the tab; a full page load starts
// fresh and re-anchors on the URL the shell hydrates.
const workspaceHistoryBookkeeping = {
  entries: [] as string[],
  index: 0,
};

// The entries the shell writes keep a null history.state: Next.js's App
// Router reloads the page for popstate entries it does not own (any custom
// state object triggers that), and re-asserts stale URLs for ones it does,
// so the shell must stay out of history.state entirely. Back/Forward then
// identifies its target by the entry's search string, matching the adjacent
// entries first; when a search string repeats on both sides of the current
// entry (a projects → team → projects round trip), the two sides denote the
// same location, so the visible state stays correct and the bookkeeping
// index re-syncs on the next move.
const urlForSearch = (search: string) =>
  search ? `${window.location.pathname}?${search}` : window.location.pathname;

// Rewrite the current entry in place so its URL keeps matching the visible
// state without adding a history entry.
const replaceHistoryEntry = (search: string) => {
  if (workspaceHistoryBookkeeping.entries.length === 0) {
    workspaceHistoryBookkeeping.entries = [search];
  }
  workspaceHistoryBookkeeping.entries[workspaceHistoryBookkeeping.index] =
    search;
  window.history.replaceState(null, "", urlForSearch(search));
};

const LifecycleDialog = ({
  resource,
  lifecycle,
  onConfirm,
}: {
  readonly resource: "Project" | "Environment";
  readonly lifecycle: ResourceLifecycle;
  readonly onConfirm: () => void;
}) => {
  const isActive = lifecycle === "ACTIVE";
  const verb = isActive ? "archive" : "restore";

  return (
    <Dialog>
      <DialogTrigger
        render={
          <Button
            className={
              isActive
                ? "text-muted-foreground hover:text-destructive"
                : undefined
            }
            size="sm"
            variant={isActive ? "ghost" : "outline"}
          />
        }
      >
        {isActive ? (
          <Archive aria-hidden="true" />
        ) : (
          <RotateCcw aria-hidden="true" />
        )}
        {isActive ? "Archive" : "Restore"} {resource.toLowerCase()}
      </DialogTrigger>
      <DialogContent role="alertdialog">
        <DialogHeader>
          <DialogTitle>
            {isActive ? "Archive" : "Restore"} {resource.toLowerCase()}?
          </DialogTitle>
          <DialogDescription>
            {isActive
              ? resource === "Environment"
                ? "Archiving hides this environment's variables but keeps its history. Restore it to access the variables again."
                : "Archiving frees this GitHub repository for another project to use."
              : resource === "Environment"
                ? "Restoring lets devices with the required keys access this environment again. It does not grant new permissions."
                : "You can restore this project only if no other active project uses this GitHub repository."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            Cancel
          </DialogClose>
          <DialogClose
            render={
              <Button
                onClick={onConfirm}
                variant={isActive ? "destructive" : "default"}
              />
            }
          >
            Confirm {verb}
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const copyText = async (value: string) => {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    return;
  }
};

// The Argon2id worker source is fetched once per page load and handed to the
// client's KDF at call time through the documented global. Without it the
// client derives on the main thread, which blocks for seconds at the default
// cost, so the cheap fetch always happens; a failed fetch falls back to the
// main thread rather than breaking password unlock.
const installArgon2Worker = () => {
  const global = globalThis as {
    __DOTRELAY_ARGON2_WORKER_SOURCE__?: string;
  };
  if (typeof global.__DOTRELAY_ARGON2_WORKER_SOURCE__ === "string") return;
  void (async () => {
    try {
      const response = await fetch("/argon2-worker.js", {
        cache: "force-cache",
      });
      if (!response.ok) return;
      global.__DOTRELAY_ARGON2_WORKER_SOURCE__ = await response.text();
    } catch {
      // The main-thread fallback remains available.
    }
  })();
};

const navItemClass = (active: boolean) =>
  cn(
    "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring",
    active
      ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
      : "text-muted-foreground",
  );

const NavLinks = ({
  onNavigate,
  onOpenProject,
  onSetView,
  selectedProjectId,
  teamProjects,
  view,
}: {
  readonly onNavigate?: () => void;
  readonly onOpenProject: (project: WorkspaceProject) => void;
  readonly onSetView: (view: WorkspaceView) => void;
  readonly selectedProjectId: string | null;
  readonly teamProjects: readonly WorkspaceProject[];
  readonly view: WorkspaceView;
}) => (
  <nav aria-label="Workspace navigation" className="grid gap-0.5">
    <button
      className={cn(
        navItemClass(view === "projects"),
        "mb-0.5 text-xs font-normal",
        view !== "projects" && "text-muted-foreground/80",
      )}
      onClick={() => {
        onSetView("projects");
        onNavigate?.();
      }}
      type="button"
    >
      Projects
    </button>
    {teamProjects.map((project) => (
      <button
        aria-current={
          selectedProjectId === project.id && view === "environment"
            ? "page"
            : undefined
        }
        className={navItemClass(
          selectedProjectId === project.id && view === "environment",
        )}
        key={project.id}
        onClick={() => {
          onOpenProject(project);
          onNavigate?.();
        }}
        title={projectDisplayName(project)}
        type="button"
      >
        <FolderGit2 aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate">{projectDisplayName(project)}</span>
      </button>
    ))}
    {teamProjects.length === 0 ? (
      <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
        No projects yet
      </p>
    ) : null}
    <div className="my-2 h-px bg-sidebar-border" />
    <button
      aria-current={view === "team" ? "page" : undefined}
      className={navItemClass(view === "team")}
      onClick={() => {
        onSetView("team");
        onNavigate?.();
      }}
      type="button"
    >
      <Users aria-hidden="true" className="size-4" />
      Members
    </button>
    <button
      aria-current={
        view === "devices" || view === "recovery" || view === "account"
          ? "page"
          : undefined
      }
      className={navItemClass(
        view === "devices" || view === "recovery" || view === "account",
      )}
      onClick={() => {
        onSetView("devices");
        onNavigate?.();
      }}
      type="button"
    >
      <MonitorSmartphone aria-hidden="true" className="size-4" />
      Devices and recovery
    </button>
  </nav>
);

// After this long the initial workspace load is treated as stalled (a hung
// fetch, not a slow one) and the shell offers a concrete retry instead of an
// open-ended spinner. Healthy loads resolve in well under a second.
const LOADING_STALL_MS = 8_000;

export const WorkspaceShell = ({
  protocolSession,
}: Readonly<{
  readonly protocolSession?: EnvironmentProtocolSession;
}>) => {
  const [role, setRole] = useState<MembershipRole>("OWNER");
  const [profileId, setProfileId] = useState<ProfileId>(DEPLOYMENT_PROFILE_ID);
  const [boundary, setBoundary] = useState<WorkspaceBoundary>(() =>
    emptyWorkspaceBoundary(DEPLOYMENT_PROFILE_ID),
  );
  const [connection, setConnection] = useState<ConnectionState>("loading");
  // An account outside the alpha list stays that way until an operator
  // adds it, so it leaves the workspace rather than polling it.
  const alphaAdmissionRequired = boundary.session.alphaAdmissionRequired;
  useEffect(() => {
    if (alphaAdmissionRequired) window.location.replace(PRIVATE_ALPHA_PATH);
  }, [alphaAdmissionRequired]);
  const [verifiedAt, setVerifiedAt] = useState<number | null>(null);
  // While the boundary hasn't been verified, the shell shows a loading state.
  // If that load outlasts a generous threshold - a hung fetch, not a slow one -
  // it switches to a concrete "still connecting" state with a retry so the user
  // is never stranded on an open-ended spinner.
  const [loadingStalled, setLoadingStalled] = useState(false);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const boundaryJsonRef = useRef(
    JSON.stringify(emptyWorkspaceBoundary(DEPLOYMENT_PROFILE_ID)),
  );
  const [teamId, setTeamId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  const [view, setView] = useState<WorkspaceView>("projects");
  const [environmentLifecycle, setEnvironmentLifecycle] =
    useState<ResourceLifecycle>("ACTIVE");
  const [projectLifecycle, setProjectLifecycle] =
    useState<ResourceLifecycle>("ACTIVE");
  // The service's explanation when an archive/restore could not be persisted.
  // Keyed by the resource the user acted on so the failure stays visible next
  // to that resource's controls instead of reverting silently.
  const [lifecycleError, setLifecycleError] = useState<{
    readonly resource: "environment" | "project";
    readonly message: string;
  } | null>(null);
  const [invitationOpen, setInvitationOpen] = useState(false);
  // The invitation dialog is a two-step flow: resolve a GitHub login to its
  // stable subject, then create the invitation. The resolved identity is
  // retained so a failed create keeps everything the user already confirmed.
  const [inviteLogin, setInviteLogin] = useState("");
  const [inviteStep, setInviteStep] = useState<"form" | "confirmed">("form");
  const [inviteResolved, setInviteResolved] =
    useState<ResolvedGitHubUser | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  // The Team's persisted membership record, fetched from the service so it
  // survives reloads and Team switches. Null while loading or unavailable.
  const [membershipState, setMembershipState] =
    useState<TeamMembershipState | null>(null);
  const [membershipError, setMembershipError] = useState<string | null>(null);
  const [membershipTick, setMembershipTick] = useState(0);
  // The in-flight role or removal mutation, one at a time, keyed by
  // Membership so the row's controls can stay busy while it runs.
  const [memberMutation, setMemberMutation] = useState<{
    readonly membershipId: string;
    readonly kind: "role" | "remove" | "provision";
  } | null>(null);
  const [memberMutationError, setMemberMutationError] = useState<{
    readonly membershipId: string;
    readonly message: string;
  } | null>(null);
  // Destructive Team and Device actions open a confirmation first, and the
  // ones that cannot take back downloaded keys end with rotation guidance.
  const [removalTarget, setRemovalTarget] = useState<RemovalTarget | null>(
    null,
  );
  const [removedNotice, setRemovedNotice] = useState<Readonly<{
    readonly teamId: string;
    readonly label: string;
  }> | null>(null);
  const [roleChangeTarget, setRoleChangeTarget] =
    useState<RoleChangeTarget | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<Readonly<{
    readonly id: string;
    readonly label: string;
  }> | null>(null);
  const [deviceRevoked, setDeviceRevoked] = useState(false);
  // An Environment just created from the web, opened once the refreshed
  // boundary lists it.
  const [pendingEnvironment, setPendingEnvironment] = useState<Readonly<{
    readonly teamId: string;
    readonly projectId: string;
    readonly environmentId: string;
  }> | null>(null);
  const [revokingDevice, setRevokingDevice] = useState<string | null>(null);
  const [revokeDeviceError, setRevokeDeviceError] = useState<string | null>(
    null,
  );
  const [myInvitations, setMyInvitations] = useState<MyInvitations | null>(
    null,
  );
  const [acceptingInvitationId, setAcceptingInvitationId] = useState<
    string | null
  >(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [declineTarget, setDeclineTarget] = useState<InvitationTarget | null>(
    null,
  );
  const [decliningInvitationId, setDecliningInvitationId] = useState<
    string | null
  >(null);
  const [declineError, setDeclineError] = useState<string | null>(null);
  const [cancelInvitationTarget, setCancelInvitationTarget] =
    useState<InvitationTarget | null>(null);
  const [cancellingInvitationId, setCancellingInvitationId] = useState<
    string | null
  >(null);
  const [cancelInvitationError, setCancelInvitationError] = useState<Readonly<{
    readonly invitationId: string;
    readonly message: string;
  }> | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sessionsByKey, setSessionsByKey] = useState<
    ReadonlyMap<string, EnvironmentProtocolSession>
  >(() => new Map());
  const [retainedEditors, setRetainedEditors] = useState<
    ReadonlyMap<string, RetainedEditorContext>
  >(() => new Map());
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(
    null,
  );
  const [contextStale, setContextStale] = useState(false);
  // The Environment whose session loader last finished, success or not.
  // Until it has, a missing session means "still loading", not "this
  // browser's keys are missing".
  const [settledSessionEnvironment, setSettledSessionEnvironment] = useState<
    string | null
  >(null);
  const [missingResource, setMissingResource] =
    useState<WorkspaceMissingResource | null>(null);
  const draftStateRef = useRef<Map<string, DraftState>>(new Map());
  const [deviceSetupMessage, setDeviceSetupMessage] = useState<string | null>(
    null,
  );
  const [deviceSetupInProgress, setDeviceSetupInProgress] = useState(false);
  // Inline rename of this browser's Device. The server stops auto-updating
  // the name once nameOverridden is true; a failed rename keeps the previous
  // label visible and shows the error beside the control.
  const [deviceRenameOpen, setDeviceRenameOpen] = useState(false);
  const [deviceRenameValue, setDeviceRenameValue] = useState("");
  const [deviceRenameBusy, setDeviceRenameBusy] = useState(false);
  const [deviceRenameError, setDeviceRenameError] = useState<string | null>(
    null,
  );
  // The trust decision this browser recorded for the boundary's origin and
  // server identity: "unknown" until the stored pin for the pair is checked,
  // never "trusted" from a different origin or identity.
  const [profileTrust, setProfileTrust] = useState<
    "unknown" | "trusted" | "changed" | "unavailable"
  >("unknown");
  const [gettingStartedDismissed, setGettingStartedDismissed] = useState(false);
  // Approval gate for a Device replacement: replacing the Device discards the
  // keys this browser holds for the current Device, so it is proposed only
  // after the in-place key repairs have been ruled out.
  const [replacementDialogOpen, setReplacementDialogOpen] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [browserCrypto, setBrowserCrypto] = useState(true);
  // Hold plaintext only in memory. A device-key-encrypted local copy lets a
  // returning browser resume without repeatedly entering the recovery code.
  const accountMasterKeyRef = useRef<Uint8Array | null>(null);
  const [accountUnlocked, setAccountUnlocked] = useState(false);
  const [recoveryLoaded, setRecoveryLoaded] = useState(false);
  const [localKeyChecked, setLocalKeyChecked] = useState(false);
  const [localDeviceReady, setLocalDeviceReady] = useState<boolean | null>(
    null,
  );
  const unlockedScopeRef = useRef<string | null>(null);
  const accountScope = `${boundary.profile.serverProfileId}:${boundary.session.userId}:${boundary.device.id}`;
  const accountReady =
    accountUnlocked &&
    unlockedScopeRef.current === accountScope &&
    (boundary.source !== "live" || localDeviceReady === true);
  const [recoveryGeneration, setRecoveryGeneration] = useState(0);
  // The account's active Account Key Wrappers, listed by the service.
  const [recoveryWrappers, setRecoveryWrappers] = useState<
    readonly AccountKeyWrapperEntry[]
  >([]);
  // One in-flight recovery mutation at a time, so the area stays busy while
  // a wrapper, envelope, or transfer commit lands.
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  // The Recovery Code shown before it becomes the active recovery route.
  // The ceremony stays in this ref until the user confirms, so a retry
  // publishes the same key instead of minting another one.
  const recoveryCeremony = useRef<RecoveryCeremony | null>(null);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [recoveryCodeNote, setRecoveryCodeNote] = useState<string | null>(null);
  const [unlockMethod, setUnlockMethod] = useState<
    "recovery-code" | "password" | "passkey-prf" | "transfer"
  >("recovery-code");
  const [unlockInput, setUnlockInput] = useState("");
  const [password, setPassword] = useState("");
  const [addPassword, setAddPassword] = useState("");
  const [addPasswordOpen, setAddPasswordOpen] = useState(false);
  // The encryption password this browser was unlocked with no longer meets
  // the password policy (it was set under the older, weaker rule).
  const [passwordNeedsChange, setPasswordNeedsChange] = useState(false);
  const [transferIdInput, setTransferIdInput] = useState("");
  const [removePasswordDialogOpen, setRemovePasswordDialogOpen] =
    useState(false);
  const [removePasskeyDialogOpen, setRemovePasskeyDialogOpen] = useState(false);
  const [transferTarget, setTransferTarget] = useState<string | null>(null);
  // A transfer this browser offered to a peer Device, with the id and expiry
  // the receiver needs before the transfer lapses.
  const [sentTransfer, setSentTransfer] = useState<Readonly<{
    readonly transferId: string;
    readonly transferCode: string;
    readonly expiresAt: string;
    readonly recipientDeviceId: string;
  }> | null>(null);
  // ADR 0022: the key fingerprint the person typed from the receiving
  // Device's own screen. The send compares it with the keys the server
  // reports for that Device, so the check never compares a value with
  // itself.
  const [transferFingerprintInput, setTransferFingerprintInput] = useState("");
  // This browser's own key fingerprint, from its local keys, for another
  // Device to compare before it sends the account key here.
  const [deviceFingerprint, setDeviceFingerprint] = useState<string | null>(
    null,
  );
  // Detected after mount. The server render has no WebAuthn surface, so
  // reading it during the first render would disagree with the browser and
  // hydrate the Add passkey control as permanently unavailable.
  const [passkeyAvailable, setPasskeyAvailable] = useState(false);
  useEffect(() => {
    setPasskeyAvailable(passkeyPrfSupported());
  }, []);
  // Pending enrollment identity (keys + operation id) retained across retries
  // so a storage failure after the Server Profile created the Device cannot
  // be retried as a fresh, duplicate enrollment.
  const pendingEnrollmentRef = useRef<Map<string, PendingEnrollment>>(
    new Map(),
  );
  const autoEnrollmentAttemptedRef = useRef<Set<string>>(new Set());
  // Server Profile pins for which durable browser enrollment holds in this
  // page load: enrollment completed with verified persistent storage, or the
  // stored Device bundle was loaded from durable storage. A memory-only
  // fallback is never added, so it is never claimed as enrolled.
  const durableBrowserDeviceRef = useRef<Set<string>>(new Set());
  // history.go delta of the prompt opened by Back/Forward, or null. A ref so
  // a popstate that discards an open prompt invalidates its restore before
  // the dialog's close handler can run; a stale prompt must not pull the
  // browser back to the entry the user just left.
  const promptRestoreRef = useRef<number | null>(null);
  // The protected store of verified trust decisions; one pin per
  // (origin, server identity) pair, checked and written by name.
  const pinStore = useMemo(() => createBrowserProfilePinStore(), []);

  const protectedPreview = preview === "protected";
  const noCryptoPreview = preview === "no-crypto";

  const displayBoundary = useMemo(() => {
    const cryptoAvailable =
      !noCryptoPreview &&
      browserCrypto &&
      (protectedPreview || boundary.crypto.available);
    // A browser that unlocked the Account Master Key in this session reads
    // the project's current epoch key from the boundary's Account Key
    // Envelope (see the session loader below), which the server's
    // per-device grant tally does not count. The editor treats that
    // combination as ready instead of stranding the user on "pending
    // grants".
    const envelopeReady =
      accountReady &&
      !protectedPreview &&
      !boundary.grantsReady &&
      boundary.accountKeyEnvelope !== undefined &&
      boundary.environment.projectId !== undefined;
    return {
      ...boundary,
      device: protectedPreview
        ? { active: true, label: "Active device" }
        : boundary.device,
      grantsReady:
        protectedPreview || boundary.grantsReady || envelopeReady
          ? true
          : boundary.grantsReady,
      epochCurrent:
        protectedPreview || boundary.epochCurrent || envelopeReady
          ? true
          : boundary.epochCurrent,
      rotationRequired: protectedPreview ? false : boundary.rotationRequired,
      crypto: cryptoAvailable
        ? { available: true }
        : {
            available: false,
            problemCode: "crypto_provider_unavailable" as const,
          },
    };
  }, [
    boundary,
    browserCrypto,
    noCryptoPreview,
    protectedPreview,
    accountReady,
  ]);
  // Only the verified identity pinned for this origin can unlock protected views.
  const profileTrusted = protectedPreview || profileTrust === "trusted";

  const teams = displayBoundary.catalog.teams;
  const catalogTeamKey = teams.map((team) => team.id).join(",");
  const selectedTeam =
    teams.find((team) => team.id === teamId) ?? teams[0] ?? null;
  const teamProjects = displayBoundary.catalog.projects.filter(
    (project) => project.teamId === selectedTeam?.id,
  );
  const teamsWithProjects = new Set(
    displayBoundary.catalog.projects.map((project) => project.teamId),
  );
  const selectedProject =
    teamProjects.find((project) => project.id === projectId) ?? null;
  const selectedEnvironment =
    selectedProject?.environments.find(
      (environment) => environment.id === environmentId,
    ) ??
    selectedProject?.environments[0] ??
    null;
  const teamRoleFor = (teamId: string | null): MembershipRole =>
    displayBoundary.source === "fixture" || preview === "admin"
      ? role
      : (teams.find((team) => team.id === teamId)?.role ?? "MEMBER");
  const effectiveRole = teamRoleFor(selectedTeam?.id ?? null);
  const canAdminister = isPrivilegedRole(effectiveRole);
  // Advice only: an owed rotation never blocks publication, and only the
  // owners and admins who can rotate are asked to.
  const rotationOwed =
    canAdminister &&
    selectedProject &&
    displayBoundary.environment.projectId === selectedProject.id
      ? (displayBoundary.environment.rotationOwed ?? null)
      : null;
  // The CLI connects to the hosted service by default, so only another
  // server's address needs typing.
  const cliCommand =
    displayBoundary.profile.origin === HOSTED_API_ORIGIN
      ? "dotrelay setup"
      : `dotrelay setup ${displayBoundary.profile.origin}`;
  const currentIdentity = environmentContextIdentity({
    profileId,
    serverProfileId: boundary.profile.serverProfileId,
    teamId,
    projectId,
    environmentId,
  });
  const currentKey = environmentContextKey(currentIdentity);
  const selectedSession = sessionsByKey.get(currentKey) ?? null;
  const currentPinKey = boundary.profile.serverProfileId
    ? `${boundary.profile.origin}\u0000${boundary.profile.serverProfileId}`
    : null;
  // Stable identity while the verified pair is unchanged, so the lookup
  // below re-runs only when the origin or server identity changes, not on
  // every render.
  const serverPin = useMemo(
    () =>
      boundary.profile.serverProfileId
        ? {
            origin: boundary.profile.origin,
            serverProfileId: boundary.profile.serverProfileId,
          }
        : null,
    [boundary.profile.origin, boundary.profile.serverProfileId],
  );
  // displayBoundary is fetched with this browser's stored Device id, so
  // device.active is the server's confirmation that this browser is set up;
  // it holds across reloads, where the in-memory records below are empty.
  const thisBrowserEnrolled =
    protectedPreview ||
    Boolean(protocolSession) ||
    displayBoundary.device.active ||
    (currentPinKey !== null &&
      durableBrowserDeviceRef.current.has(currentPinKey));
  const enrolledDevices = enrolledDeviceRows(displayBoundary, {
    thisBrowserEnrolled,
    keysNotPerDevice:
      !displayBoundary.environment.projectId ||
      Boolean(displayBoundary.accountKeyEnvelope),
  });

  // The membership and invitation surfaces are reached straight from the
  // browser at the Server Profile's API origin. A deployment that never
  // declares that origin has no live Team record to show, so the fetches are
  // skipped rather than pointed at an unrelated server.
  const apiOrigin = resolveApiOrigin();
  const browserDeviceId =
    displayBoundary.device.active && !protectedPreview
      ? displayBoundary.device.id
      : undefined;
  const sessionActive = displayBoundary.session.active;
  const gettingStartedUserId = displayBoundary.session.userId;
  useEffect(() => {
    if (!gettingStartedUserId) {
      setGettingStartedDismissed(false);
      return;
    }
    setGettingStartedDismissed(
      readGettingStartedDismissed(gettingStartedUserId),
    );
  }, [gettingStartedUserId]);
  const gettingStarted = buildGettingStarted({
    sessionActive,
    profileTrusted,
    cryptoAvailable: displayBoundary.crypto.available,
    browserEnrolled: thisBrowserEnrolled,
    recoveryConfigured: recoveryWrappers.some(
      (wrapper) => wrapper.type === "recovery-code",
    ),
    teamCount: teams.length,
    cliEnrolled:
      displayBoundary.peerDevices?.some((peer) => peer.clientKind === "cli") ??
      false,
    dismissed: gettingStartedDismissed,
  });
  // Unfinished first-run keeps polling after the step that created the
  // team. Init changes the selected team and restarts the loop; later CLI
  // steps (sign-in, device enrollment) do not, so they need their own cadence.
  const setupPending = gettingStarted.visible || gettingStarted.resumable;
  const boundaryRefreshMs = workspaceBoundaryRefreshMs(setupPending);
  const dismissGettingStarted = () => {
    if (gettingStartedUserId)
      writeGettingStartedDismissed(gettingStartedUserId, true);
    setGettingStartedDismissed(true);
  };
  const resumeGettingStarted = () => {
    if (gettingStartedUserId)
      writeGettingStartedDismissed(gettingStartedUserId, false);
    setGettingStartedDismissed(false);
  };

  // Pin the verified identity on first use. A different identity at the same
  // origin blocks access; there is deliberately no one-click replacement.
  useEffect(() => {
    setProfileTrust("unknown");
    if (currentPinKey === null || serverPin === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = await pinStore.checkOrigin(serverPin);
        if (cancelled) return;
        if (result === "changed") {
          setProfileTrust("changed");
          return;
        }
        await pinStore.set(serverPin);
        if (!cancelled) setProfileTrust("trusted");
      } catch {
        if (!cancelled) setProfileTrust("unavailable");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentPinKey, pinStore, serverPin]);

  // Each successful boundary refresh also rechecks invitations and the
  // selected Team's members, at most every ten seconds, so an invitation sent
  // or accepted while this page is open shows up without a reload. The
  // bucket changes value only when a recheck is due.
  const invitationRefreshBucket =
    verifiedAt === null ? 0 : Math.floor(verifiedAt / 10_000);

  // Keep the selected Team's persisted membership record current: refetch on
  // Team or session change, on reconnecting, after a mutation (tick), and with
  // the periodic refresh above.
  // membershipTick, displayBoundary.connection and invitationRefreshBucket are refetch triggers (post-mutation, reconnect, periodic) whose values are intentionally not read inside the effect
  useEffect(() => {
    const selectedTeamId = selectedTeam?.id;
    if (!apiOrigin || !selectedTeamId || !sessionActive) {
      setMembershipState(null);
      setMembershipError(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      setMembershipError(null);
      const result = await fetchTeamMemberships(apiOrigin, selectedTeamId);
      if (cancelled) return;
      if (result.ok) setMembershipState(result.data);
      else {
        setMembershipState(null);
        setMembershipError(result.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    apiOrigin,
    selectedTeam?.id,
    sessionActive,
    membershipTick,
    displayBoundary.connection,
    invitationRefreshBucket,
  ]);

  // ADR 0015: each Member's account identity, pinned on first sight in this
  // browser, with a fingerprint for out-of-band comparison. A changed
  // identity blocks sharing keys until it is explicitly re-trusted.
  const [memberTrust, setMemberTrust] = useState<
    ReadonlyMap<
      string,
      Readonly<{
        status: string;
        fingerprint: string | null;
        presentedIdentity: Uint8Array | null;
        confirmed: boolean;
      }>
    >
  >(new Map());
  const [memberTrustTick, setMemberTrustTick] = useState(0);
  // Why this browser refused the server's account or project keys
  // (ADR 0022); shown until a session loads again.
  const [trustProblem, setTrustProblem] = useState<string | null>(null);
  // accountUnlocked and memberTrustTick are refresh triggers: the AMK lives in a ref
  useEffect(() => {
    const serverProfileId = displayBoundary.profile.serverProfileId;
    const ownUserId = displayBoundary.session.userId;
    if (
      !membershipState ||
      !browserDeviceId ||
      !serverProfileId ||
      !ownUserId
    ) {
      setMemberTrust(new Map());
      return;
    }
    let cancelled = false;
    void resolveMemberTrust({
      pin: { serverProfileId, origin: displayBoundary.profile.origin },
      deviceId: browserDeviceId,
      ownUserId,
      accountMasterKey: accountMasterKeyRef.current,
      members: membershipState.memberships,
    })
      .then((trust) => {
        if (!cancelled) setMemberTrust(trust);
      })
      .catch(() => {
        if (!cancelled) setMemberTrust(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [
    membershipState,
    browserDeviceId,
    displayBoundary.profile.serverProfileId,
    displayBoundary.profile.origin,
    displayBoundary.session.userId,
    accountUnlocked,
    memberTrustTick,
  ]);

  const [fingerprintTarget, setFingerprintTarget] =
    useState<FingerprintTarget | null>(null);
  const requestMemberTrust = (
    userId: string,
    membershipId: string,
    label: string,
  ) => {
    const trust = memberTrust.get(userId);
    if (!trust?.fingerprint) return;
    setFingerprintTarget({
      userId,
      membershipId,
      label,
      fingerprint: trust.fingerprint,
      changed: trust.status === "identity-changed",
    });
  };
  const trustMemberKey = async (userId: string, membershipId: string) => {
    setFingerprintTarget(null);
    const serverProfileId = displayBoundary.profile.serverProfileId;
    const trust = memberTrust.get(userId);
    const accountRoster = membershipState?.memberships.find(
      (member) => member.userId === userId,
    )?.accountRoster;
    if (!serverProfileId || !browserDeviceId || !trust || !accountRoster)
      return;
    setMemberMutationError(null);
    try {
      await confirmMember(
        { serverProfileId, origin: displayBoundary.profile.origin },
        browserDeviceId,
        userId,
        accountRoster,
      );
    } catch {
      setMemberMutationError({
        membershipId,
        message:
          "This browser couldn't save the new fingerprint, so it is still untrusted. Try again.",
      });
      return;
    }
    setMemberTrustTick((tick) => tick + 1);
  };

  // Keep the invitations addressed to the signed-in User current, so an
  // invitee who has not yet joined a Team still sees the invitation they hold.
  // membershipTick, displayBoundary.connection, invitationRefreshBucket and catalogTeamKey are refetch triggers whose values are intentionally not read inside the effect
  useEffect(() => {
    if (!apiOrigin || !sessionActive) {
      setMyInvitations(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const result = await fetchMyInvitations(apiOrigin);
      if (cancelled) return;
      setMyInvitations(result.ok ? result.data : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    apiOrigin,
    sessionActive,
    membershipTick,
    displayBoundary.connection,
    invitationRefreshBucket,
    // A pending Membership turns active when its keys arrive, and the Team
    // then appears in the catalog: recheck right away so the "waiting"
    // card goes with it.
    catalogTeamKey,
  ]);

  const refreshTeamAdministration = () => {
    setMembershipTick((tick) => tick + 1);
  };

  // The account-key routes act for the signed-in User's active Device, so
  // recovery state is derivable only when both exist.
  const recoveryActor: AccountKeyActor | null =
    apiOrigin && boundary.device.active && boundary.device.id
      ? { origin: apiOrigin, deviceId: boundary.device.id }
      : null;
  // Device-scoped requests from this page prove the active Device (ADR
  // 0020). Registering its proof session here lets every helper that knows
  // only the API origin and Device id find it.
  // Only in the browser: a server render never proves a Device.
  if (
    typeof window !== "undefined" &&
    recoveryActor &&
    boundary.profile.serverProfileId
  )
    browserDeviceProof({
      apiOrigin: recoveryActor.origin,
      pin: {
        origin: boundary.profile.origin,
        serverProfileId: boundary.profile.serverProfileId,
      },
      deviceId: recoveryActor.deviceId,
    });
  const recoveryActorKey =
    recoveryActor?.deviceId ??
    (boundary.session.active ? "session-recovery" : null);

  // The shared inputs for every recovery mutation: the acting account, the
  // current boundary and listed wrappers, and the in-memory key vault. The
  // orchestration itself (lib/account-recovery.ts) reports back through
  // this feedback bundle and the mutation callback that bumps the
  // recovery generation.
  const recoveryInputs = {
    actor: recoveryActor,
    onRecoveredDevice: async (deviceId: string, key: Uint8Array) => {
      const serverProfileId = boundary.profile.serverProfileId;
      if (!serverProfileId) throw new Error("Recovered Device is not active");
      const next = await fetchWorkspaceBoundary(profileId, {
        device: browserDeviceProof({
          apiOrigin: apiOrigin ?? boundary.profile.origin,
          pin: { origin: boundary.profile.origin, serverProfileId },
          deviceId,
        }),
      });
      if (!next.device.active || next.device.id !== deviceId)
        throw new Error("Recovered Device is not active");
      accountMasterKeyRef.current = key;
      unlockedScopeRef.current = `${next.profile.serverProfileId}:${next.session.userId}:${deviceId}`;
      commitBoundary(next);
    },
    boundary,
    wrappers: recoveryWrappers,
    accountMasterKey: {
      read: () => accountMasterKeyRef.current,
      write: (key: Uint8Array) => {
        accountMasterKeyRef.current = key;
        unlockedScopeRef.current = `${boundary.profile.serverProfileId}:${boundary.session.userId}:${boundary.device.id}`;
      },
      clear: () => {
        accountMasterKeyRef.current = null;
        unlockedScopeRef.current = null;
      },
    },
    passkeyAvailable,
  };
  const recoveryFeedback = {
    setBusy: setRecoveryBusy,
    setMessage: setRecoveryMessage,
    setError: setRecoveryError,
    setCode: (code: string | null, note: string | null) => {
      setRecoveryCode(code);
      setRecoveryCodeNote(note);
    },
    clearInputs: () => {
      setUnlockInput("");
      setPassword("");
      setTransferIdInput("");
    },
    setAccountUnlocked,
    setPasswordNeedsChange,
  };
  const onRecoveryMutated = () =>
    setRecoveryGeneration((generation) => generation + 1);

  // Keep the account's active wrappers listed by the service current: on
  // reconnect, after each recovery mutation (generation), and whenever the
  // area is opened so a long-idle tab doesn't act on a stale list.
  // A refresh triggered by a recovery generation bump must not clear the
  // alert the recovery handler just set (for example, a failed unlock);
  // reconnect and view-driven refreshes keep clearing stale alerts.
  const lastRecoveryGenerationRef = useRef(recoveryGeneration);

  useEffect(() => {
    const generationTriggered =
      recoveryGeneration !== lastRecoveryGenerationRef.current;
    lastRecoveryGenerationRef.current = recoveryGeneration;
    if (
      connection !== "online" ||
      recoveryActorKey === null ||
      !boundary.session.active
    ) {
      setRecoveryWrappers([]);
      setRecoveryLoaded(false);
      return;
    }
    const actor = recoveryActor ?? {
      origin: apiOrigin ?? boundary.profile.origin,
      deviceId: "",
    };
    let cancelled = false;
    void (async () => {
      try {
        const wrappers = await fetchAccountKeyWrappers(actor);
        if (cancelled) return;
        setRecoveryWrappers(wrappers);
        setRecoveryLoaded(true);
        if (!generationTriggered) setRecoveryError(null);
      } catch {
        if (cancelled) return;
        setRecoveryLoaded(false);
        setRecoveryError(
          "We couldn't load this account's recovery options. Retry, or check the connection.",
        );
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recoveryActor is derived from the depended-on keys (deviceId, api origin, device active) and is rebuilt each render
  }, [
    connection,
    recoveryActorKey,
    boundary.session.active,
    recoveryGeneration,
    view,
  ]);

  const recoveryWrapperId = recoveryWrappers.find(
    (wrapper) => wrapper.type === "recovery-code",
  )?.wrapperId;
  useEffect(() => {
    if (boundary.source !== "live" || !boundary.device.active) {
      setLocalDeviceReady(null);
      return;
    }
    let cancelled = false;
    setLocalDeviceReady(null);
    void loadDeviceSigningKey(boundary).then((key) => {
      if (!cancelled) setLocalDeviceReady(key !== null);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountScope keys the async storage probe to the selected account and Device; periodic boundary refreshes do not change that identity.
  }, [accountScope, boundary.device.active, boundary.source]);
  // Restore only after the server confirms which account and recovery wrapper
  // are active. A DB reset, account switch, or new device cannot reuse a stale
  // encrypted local copy as if it belonged to the newly signed-in account.
  useEffect(() => {
    if (
      boundary.source !== "live" ||
      !boundary.session.active ||
      localDeviceReady !== true ||
      !recoveryLoaded
    ) {
      setLocalKeyChecked(false);
      return;
    }
    let cancelled = false;
    setLocalKeyChecked(false);
    void (async () => {
      if (unlockedScopeRef.current !== accountScope) {
        accountMasterKeyRef.current = null;
        setAccountUnlocked(false);
        unlockedScopeRef.current = null;
      }
      if (!accountMasterKeyRef.current && recoveryWrapperId) {
        const restored = await restoreBrowserAccountKey(
          boundary,
          recoveryWrapperId,
        );
        if (!cancelled && restored) {
          accountMasterKeyRef.current = restored;
          unlockedScopeRef.current = accountScope;
          setAccountUnlocked(true);
          setRecoveryGeneration((generation) => generation + 1);
        }
      }
      if (!cancelled) setLocalKeyChecked(true);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountScope and wrapper id key the cache; a periodic boundary refresh must not restart an in-flight restore.
  }, [accountScope, recoveryLoaded, recoveryWrapperId, localDeviceReady]);

  useEffect(() => {
    const key = accountMasterKeyRef.current;
    if (
      boundary.source !== "live" ||
      !accountReady ||
      !key ||
      !recoveryWrapperId
    )
      return;
    void saveBrowserAccountKey(boundary, recoveryWrapperId, key).catch(() => {
      setRecoveryError(
        "This browser couldn't save its encryption key. Keep your recovery code safe; you'll need it again after a reload.",
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountScope and wrapper id identify this local cache entry; background boundary refreshes must not re-encrypt it.
  }, [accountReady, accountScope, recoveryWrapperId]);

  // Once the account is unlocked here, make sure this browser is on the
  // account's signed device list. Without it an owner can't share Project
  // keys with a new teammate who hasn't opened a Project yet. Once per
  // account and Device in this page; a failure is retried on the next load.
  const rosterPublishedRef = useRef(new Set<string>());
  useEffect(() => {
    const key = accountMasterKeyRef.current;
    if (
      boundary.source !== "live" ||
      !accountReady ||
      !key ||
      !recoveryActor ||
      rosterPublishedRef.current.has(accountScope)
    )
      return;
    rosterPublishedRef.current.add(accountScope);
    void publishOwnBrowserRoster(boundary, key, recoveryActor).catch(() => {
      rosterPublishedRef.current.delete(accountScope);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountScope identifies the account and Device; periodic boundary refreshes must not republish.
  }, [accountReady, accountScope, recoveryActor?.deviceId]);

  // The periodic boundary refresh also establishes the project's Account Key
  // Envelope after an in-session unlock or rotation, so it re-runs on
  // recovery generation changes too.

  // Sign out the account session. The session cookie is scoped to the API
  // origin (see apps/api/src/auth.ts), so the request goes there with
  // credentials, mirroring the sign-in button. A plain sign-out leaves the
  // workspace's local state (device keys, the sealed account key, trust
  // decisions) intact, exactly as it would be if the tab were closed, so the
  // next sign-in restores the same browser without re-enrolling. "Sign out
  // and forget this browser" also clears that state, for a shared computer
  // where the next person could sign in to the same GitHub account.
  const signOut = async (forget = false) => {
    const origin = resolveApiOrigin() ?? displayBoundary.profile.origin;
    try {
      const response = await fetch(`${origin}/api/auth/sign-out`, {
        method: "POST",
        credentials: "include",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      // The API is unreachable or rejected the request; the page that
      // follows offers sign-in either way.
    } finally {
      // Device proofs are bound to the session that just ended.
      forgetDeviceProofs();
      if (forget) {
        accountMasterKeyRef.current?.fill(0);
        accountMasterKeyRef.current = null;
        await forgetThisBrowser();
      }
      window.location.assign("/sign-in");
    }
  };

  const resetInvitationDialog = () => {
    setInviteLogin("");
    setInviteStep("form");
    setInviteResolved(null);
    setInviteBusy(false);
    setInviteError(null);
  };

  const openInvitationDialog = () => {
    resetInvitationDialog();
    setInvitationOpen(true);
  };

  // Resolve a familiar GitHub login to its stable subject on the acting
  // User's behalf. A failure keeps the dialog open on the form the user was
  // filling in, with an explanation of what to fix.
  const resolveInvitation = async () => {
    const login = inviteLogin.trim();
    if (!login || !apiOrigin || inviteBusy) return;
    setInviteBusy(true);
    setInviteError(null);
    const result = await resolveGitHubLogin(apiOrigin, login, browserDeviceId);
    setInviteBusy(false);
    if (result.ok) {
      setInviteResolved(result.data);
      setInviteStep("confirmed");
    } else {
      setInviteError(result.message);
    }
  };

  // Create the invitation only after the login has resolved. "Invitation
  // created" is never shown until the service confirms it, and a failure
  // keeps the resolved identity so the user can retry without re-resolving.
  const createInvitation = async () => {
    const resolved = inviteResolved;
    const selectedTeamId = selectedTeam?.id;
    if (!apiOrigin || !resolved || !selectedTeamId || inviteBusy) return;
    setInviteBusy(true);
    setInviteError(null);
    const result = await createTeamInvitation(
      apiOrigin,
      selectedTeamId,
      resolved.githubUserId,
      browserDeviceId,
    );
    setInviteBusy(false);
    if (result.ok) {
      setInvitationOpen(false);
      resetInvitationDialog();
      refreshTeamAdministration();
    } else {
      setInviteError(result.message);
    }
  };

  // Accepting an invitation creates the User's pending Membership; no Device
  // is required, since the member has not finished key provisioning yet.
  const acceptInvitation = async (invitationId: string) => {
    if (!apiOrigin || acceptingInvitationId) return;
    setAcceptingInvitationId(invitationId);
    setAcceptError(null);
    const result = await acceptTeamInvitation(apiOrigin, invitationId);
    setAcceptingInvitationId(null);
    if (result.ok) {
      refreshTeamAdministration();
    } else {
      setAcceptError(result.message);
    }
  };
  // The invitee turns the invitation down; the service then hides it from
  // both their list and the Team's pending invitations.
  const declineInvitation = async (target: InvitationTarget) => {
    setDeclineTarget(null);
    if (!apiOrigin || decliningInvitationId || acceptingInvitationId) return;
    setDecliningInvitationId(target.invitationId);
    setDeclineError(null);
    setAcceptError(null);
    const result = await declineTeamInvitation(apiOrigin, target.invitationId);
    setDecliningInvitationId(null);
    if (result.ok) {
      refreshTeamAdministration();
    } else {
      setDeclineError(result.message);
    }
  };
  // An owner or admin withdraws a pending invitation. A refusal stays on
  // the invitation's row.
  const cancelInvitation = async (target: InvitationTarget) => {
    setCancelInvitationTarget(null);
    const selectedTeamId = selectedTeam?.id;
    if (!apiOrigin || !selectedTeamId || cancellingInvitationId) return;
    setCancellingInvitationId(target.invitationId);
    setCancelInvitationError(null);
    const result = await revokeTeamInvitation(
      apiOrigin,
      selectedTeamId,
      target.invitationId,
      browserDeviceId,
    );
    setCancellingInvitationId(null);
    if (result.ok) {
      refreshTeamAdministration();
    } else {
      setCancelInvitationError({
        invitationId: target.invitationId,
        message: result.message,
      });
    }
  };
  // Changes the Member's role in the Team. The server withholds the owner
  // and admin rows from admins and enforces the last-owner guard, so the
  // row's controls mirror those bounds and a refusal stays visible on the
  // row the user acted on.
  const changeMemberRole = async (
    membershipId: string,
    role: MembershipRole,
  ) => {
    const selectedTeamId = selectedTeam?.id;
    if (!apiOrigin || !selectedTeamId || memberMutation) return;
    setMemberMutation({ membershipId, kind: "role" });
    setMemberMutationError(null);
    const result = await changeTeamMemberRole(
      apiOrigin,
      selectedTeamId,
      membershipId,
      role,
      browserDeviceId,
    );
    setMemberMutation(null);
    if (result.ok) {
      refreshTeamAdministration();
    } else {
      setMemberMutationError({ membershipId, message: result.message });
    }
  };

  // Removes the Member from the Team. A failure leaves the Membership in
  // place and shows the service's explanation on the row.
  const provisionMember = async (membershipId: string) => {
    if (!apiOrigin || !selectedTeam?.id || memberMutation) return;
    setMemberMutation({ membershipId, kind: "provision" });
    setMemberMutationError(null);
    try {
      await provisionTeamMember({
        apiOrigin,
        profileId,
        boundary: displayBoundary,
        teamId: selectedTeam.id,
        membershipId,
        accountMasterKey: accountMasterKeyRef.current,
        wrappers: recoveryWrappers,
      });
      refreshTeamAdministration();
    } catch (error) {
      setMemberMutationError({
        membershipId,
        message:
          error instanceof Error
            ? error.message
            : "We couldn't share this member's project keys. Try again.",
      });
    } finally {
      setMemberMutation(null);
    }
  };

  const revokeDevice = async (deviceId: string) => {
    setRevokeTarget(null);
    if (!apiOrigin || !browserDeviceId || revokingDevice) return;
    setRevokingDevice(deviceId);
    setRevokeDeviceError(null);
    try {
      const operationId = crypto.randomUUID();
      // The actor Device signs the exact command the service records, so a
      // copied session alone cannot claim a Device whose key it does not
      // hold.
      const command = new TextEncoder().encode(
        JSON.stringify({ action: "device.revoke", deviceId, operationId }),
      );
      const signingKey = await loadDeviceSigningKey(displayBoundary);
      if (!signingKey) throw new Error("device signing key unavailable");
      const signature = new Uint8Array(
        await crypto.subtle.sign("Ed25519", signingKey, command),
      );
      let binary = "";
      for (const byte of signature) binary += String.fromCharCode(byte);
      const response = await fetchWithDeviceProof(
        knownDeviceProof(apiOrigin, browserDeviceId),
        `${apiOrigin}/api/v1/devices/${deviceId}/revoke`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "X-DotRelay-Device-Id": browserDeviceId,
            "Idempotency-Key": operationId,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ signature: btoa(binary) }),
        },
      );
      if (!response.ok) throw new Error();
      accountMasterKeyRef.current?.fill(0);
      accountMasterKeyRef.current = null;
      // Every session was signed out. The revoked device still holds what
      // it downloaded, so the rotation guidance comes before sign-in.
      setDeviceRevoked(true);
    } catch {
      setRevokeDeviceError(
        "We couldn't revoke this device. Refresh and try again.",
      );
    } finally {
      setRevokingDevice(null);
    }
  };

  const removeMember = async ({ membershipId, label }: RemovalTarget) => {
    setRemovalTarget(null);
    const selectedTeamId = selectedTeam?.id;
    if (!apiOrigin || !selectedTeamId || memberMutation) return;
    setMemberMutation({ membershipId, kind: "remove" });
    setMemberMutationError(null);
    setRemovedNotice(null);
    const result = await removeTeamMember(
      apiOrigin,
      selectedTeamId,
      membershipId,
      browserDeviceId,
    );
    setMemberMutation(null);
    if (result.ok) {
      setRemovedNotice({ teamId: selectedTeamId, label });
      refreshTeamAdministration();
    } else {
      setMemberMutationError({ membershipId, message: result.message });
    }
  };

  // Archives or restores the selected Environment. The server persists the
  // change and reports the resulting lifecycle, so the state only flips when
  // the service confirms it; a refusal keeps the prior state and surfaces the
  // explanation instead of reverting silently.
  const persistEnvironmentLifecycle = async (action: "archive" | "restore") => {
    const target = selectedEnvironment?.id;
    // Self-hosted deployments may never declare an API origin at build time, so
    // fall back to the Server Profile origin the boundary already verified (the
    // same origin device bootstrap and key recovery use) instead of the
    // build-inlined value alone.
    const origin = apiOrigin ?? boundary.profile.origin;
    if (!origin || !target) return;
    setLifecycleError(null);
    const result = await changeEnvironmentLifecycle(
      origin,
      target,
      action,
      browserDeviceId,
    );
    if (result.ok) {
      setEnvironmentLifecycle(
        result.data.lifecycle === "archived" ? "ARCHIVED" : "ACTIVE",
      );
      // In a live deployment re-derive the boundary so the catalog (epoch,
      // device readiness) reflects the persisted change. The development
      // fixture is static, so only the confirmed reply updates it.
      if (!WORKSPACE_FIXTURE) reconnectNowRef.current?.();
    } else {
      setLifecycleError({ resource: "environment", message: result.message });
    }
  };

  // Archives or restores the selected Project, persisting through the service.
  const persistProjectLifecycle = async (action: "archive" | "restore") => {
    const target = selectedProject?.id;
    // Same self-hosted fallback as the environment handler and the device
    // bootstrap/recovery paths: use the verified profile origin when no
    // build-inlined API origin exists.
    const origin = apiOrigin ?? boundary.profile.origin;
    if (!origin || !target) return;
    setLifecycleError(null);
    const result = await changeProjectLifecycle(
      origin,
      target,
      action,
      browserDeviceId,
    );
    if (result.ok) {
      setProjectLifecycle(
        result.data.lifecycle === "archived" ? "ARCHIVED" : "ACTIVE",
      );
      if (!WORKSPACE_FIXTURE) reconnectNowRef.current?.();
    } else {
      setLifecycleError({ resource: "project", message: result.message });
    }
  };

  const unlockAccountHandler = (
    method: Parameters<typeof unlockAccount>[1],
    secret: string,
  ) =>
    void unlockAccount(
      recoveryInputs,
      method,
      secret,
      recoveryFeedback,
      onRecoveryMutated,
    );

  const setupAccountRecoveryHandler = () =>
    setupAccountRecovery(
      recoveryInputs,
      recoveryFeedback,
      onRecoveryMutated,
      recoveryCeremony,
    );

  const rotateRecoveryCodeHandler = () =>
    rotateRecoveryCode(
      recoveryInputs,
      recoveryFeedback,
      onRecoveryMutated,
      recoveryCeremony,
    );

  const confirmRecoveryCodeHandler = () =>
    commitPresentedRecoveryCode(
      recoveryInputs,
      recoveryFeedback,
      onRecoveryMutated,
      recoveryCeremony,
    );

  const dismissRecoveryCodeHandler = () =>
    discardPresentedRecoveryCode(recoveryCeremony, recoveryFeedback);

  const addEncryptionPasswordHandler = () =>
    addEncryptionPassword(
      recoveryInputs,
      addPassword,
      recoveryFeedback,
      onRecoveryMutated,
      () => {
        setAddPassword("");
        setAddPasswordOpen(false);
      },
    );

  const removeEncryptionPasswordHandler = () =>
    removeEncryptionPassword(
      recoveryInputs,
      recoveryFeedback,
      onRecoveryMutated,
      () => setRemovePasswordDialogOpen(false),
    );

  const addPasskeyHandler = () =>
    addPasskeyPrf(recoveryInputs, recoveryFeedback, onRecoveryMutated);

  const removePasskeyHandler = () =>
    removePasskeyPrf(recoveryInputs, recoveryFeedback, onRecoveryMutated, () =>
      setRemovePasskeyDialogOpen(false),
    );

  const sendAccountKeyTransferHandler = () =>
    sendAccountKeyTransfer(
      recoveryInputs,
      transferTarget,
      recoveryFeedback,
      onRecoveryMutated,
      (staged) => {
        setSentTransfer(staged);
        setTransferTarget(null);
      },
      transferFingerprintInput.trim() === "" ? null : transferFingerprintInput,
    );

  // A fingerprint typed for one Device never carries over to another.
  useEffect(() => {
    setTransferFingerprintInput("");
  }, [transferTarget]);

  useEffect(() => {
    const serverProfileId = boundary.profile.serverProfileId;
    const localDeviceId = boundary.device.id;
    if (!serverProfileId || !localDeviceId) {
      setDeviceFingerprint(null);
      return;
    }
    let cancelled = false;
    const pin = { serverProfileId, origin: boundary.profile.origin };
    void (async () => {
      try {
        const keys = await loadDeviceKeyMaterial(
          await createBrowserDeviceStorage(pin).load({
            pin,
            deviceId: uuidToBytes(localDeviceId),
          }),
        );
        if (!keys.encryptionPublicKey || !keys.signingPublicKey)
          throw new Error("device public keys are missing");
        const raw = async (key: CryptoKey) =>
          new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", key));
        const fingerprint = await deviceKeyFingerprint({
          encryptionPublicKey: await raw(keys.encryptionPublicKey),
          signingPublicKey: await raw(keys.signingPublicKey),
        });
        if (!cancelled) setDeviceFingerprint(fingerprint);
      } catch {
        if (!cancelled) setDeviceFingerprint(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    boundary.profile.serverProfileId,
    boundary.profile.origin,
    boundary.device.id,
  ]);

  // The unlock methods, in display order.
  const unlockMethodOffers = unlockMethods(recoveryWrappers, passkeyAvailable);

  const setupAction =
    profileTrust === "changed"
      ? {
          id: "server-check" as const,
          title: "DotRelay’s server identity changed",
          body: "This installation differs from the one this browser previously used. Your encrypted data and device keys are tied to the previous installation. Stop here unless the server was intentionally replaced or restored. Contact your server administrator before resetting this browser.",
          actionLabel: "Wait",
        }
      : profileTrust === "unavailable"
        ? {
            id: "server-check" as const,
            title: "Couldn’t save this server connection",
            body: "Allow site storage and reload to continue. DotRelay needs to remember this installation to detect a replacement later.",
            actionLabel: "Wait",
          }
        : nextSetupAction({
            sessionActive: displayBoundary.session.active,
            profileTrusted,
            cryptoAvailable: displayBoundary.crypto.available,
            deviceActive: displayBoundary.device.active,
            grantsReady: displayBoundary.grantsReady,
            resourceActive:
              projectLifecycle === "ACTIVE" &&
              environmentLifecycle === "ACTIVE",
            epochCurrent: displayBoundary.epochCurrent,
            rotationRequired: displayBoundary.rotationRequired,
          });
  const localDeviceBlockers =
    displayBoundary.device.active &&
    !protectedPreview &&
    !protocolSession &&
    !selectedSession &&
    settledSessionEnvironment === (environmentId ?? null);
  const protectedWorkflowAvailable =
    setupAction === null && !localDeviceBlockers;
  const cliSetupCommand =
    setupAction?.id === "crypto-unavailable" ||
    setupAction?.id === "enroll-device"
      ? cliCommand
      : undefined;
  const editorSetupAction = displayedSetupAction(setupAction, {
    localDeviceBlockers,
    inProgress: deviceSetupInProgress,
  });

  const removeSessionByKey = useCallback((key: string) => {
    setSessionsByKey((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }, []);
  const selectedEditorContext = (): RetainedEditorContext => ({
    identity: currentIdentity,
    session: selectedSession,
    available: protectedWorkflowAvailable,
    setupAction: editorSetupAction,
    setupCommand: cliSetupCommand,
    setupMessage: deviceSetupMessage,
  });

  // Commit a location to app state and to the URL. A push records a new
  // history entry for user-initiated navigation; anything else (hydration,
  // catalog reconciliation, browser Back/Forward) replaces the current
  // entry so the URL keeps normalizing to the visible state.
  const applySelection = (
    location: Readonly<
      WorkspaceLocation & {
        readonly missing?: WorkspaceMissingResource | null;
      }
    >,
    options: Readonly<{
      readonly push: boolean;
      readonly discard?: boolean;
    }>,
  ) => {
    if (
      sameWorkspaceLocation(location, {
        profileId,
        teamId,
        projectId,
        environmentId,
        view,
      })
    ) {
      // Keep the missing-resource notice an earlier commit reported: the
      // re-resolved location no longer names the dropped resource, so
      // `location.missing` is null here even though the page still shows
      // the fallback for a resource the user asked for.
      setMissingResource(location.missing ?? missingResource);
      // The location is unchanged, but resource state can still drift under
      // it: a reload of a shared link reaches this branch after the catalog
      // loads, so lifecycle is re-derived from the catalog instead of
      // keeping the initial defaults.
      const project = displayBoundary.catalog.projects.find(
        (candidate) => candidate.id === location.projectId,
      );
      const environment = project?.environments.find(
        (candidate) => candidate.id === location.environmentId,
      );
      setProjectLifecycle(project?.lifecycle ?? "ACTIVE");
      setEnvironmentLifecycle(environment?.lifecycle ?? "ACTIVE");
      // The URL entry can still carry stale params (a history entry written
      // before the catalog dropped a resource); rewrite it so the entry
      // matches the visible state.
      if (typeof window === "undefined") return;
      const search = serializeWorkspaceLocation(
        location,
        new URLSearchParams(window.location.search),
      );
      if (window.location.search === (search ? `?${search}` : "")) return;
      replaceHistoryEntry(search);
      return;
    }
    const rebinding = location.profileId !== profileId;
    const contextChanged =
      !rebinding &&
      (location.teamId !== teamId ||
        location.projectId !== projectId ||
        location.environmentId !== environmentId);
    const discard = options.discard ?? false;
    if (rebinding) {
      setRetainedEditors(new Map());
      setSessionsByKey(new Map());
      draftStateRef.current.clear();
      pendingEnrollmentRef.current.clear();
      durableBrowserDeviceRef.current.clear();
      setContextStale(true);
    } else if (contextChanged) {
      if (currentIdentity.environmentId) {
        setRetainedEditors((prev) => {
          const next = new Map(prev);
          if (discard) next.delete(currentKey);
          else next.set(currentKey, selectedEditorContext());
          return next;
        });
        if (discard) draftStateRef.current.delete(currentKey);
      }
      if (discard) removeSessionByKey(currentKey);
      removeSessionByKey(
        environmentContextKey(
          environmentContextIdentity({
            ...currentIdentity,
            teamId: location.teamId,
            projectId: location.projectId,
            environmentId: location.environmentId,
          }),
        ),
      );
      setContextStale(true);
    }
    // View-only commits keep the live session and editor state: Back/Forward
    // and sidebar view switches must not reload or reset the Environment the
    // user is working in.
    setPendingSwitch(null);
    promptRestoreRef.current = null;
    setMissingResource(location.missing ?? null);
    if (rebinding) {
      resetWorkspaceContext();
      setProfileId(location.profileId);
      const placeholder = emptyWorkspaceBoundary(location.profileId);
      setBoundary(placeholder);
      boundaryJsonRef.current = JSON.stringify(placeholder);
      setVerifiedAt(null);
      setConnection("loading");
      setLoadingStalled(false);
    }
    setTeamId(location.teamId);
    setProjectId(location.projectId);
    setEnvironmentId(location.environmentId);
    setView(location.view);
    const project = displayBoundary.catalog.projects.find(
      (candidate) => candidate.id === location.projectId,
    );
    const environment = project?.environments.find(
      (candidate) => candidate.id === location.environmentId,
    );
    setProjectLifecycle(project?.lifecycle ?? "ACTIVE");
    setEnvironmentLifecycle(environment?.lifecycle ?? "ACTIVE");
    if (typeof window === "undefined") return;
    const search = serializeWorkspaceLocation(
      location,
      new URLSearchParams(window.location.search),
    );
    // Raw history calls create the entry synchronously. Router-queued pushes
    // can be demoted to a replace when a follow-up URL write lands in the
    // same cycle (a profile rebind reloads the boundary and re-normalizes
    // the URL), which would swallow the entry and break Back/Forward.
    // Next's patched pushState/replaceState mirror the URL into its router
    // state, so the two stay in step.
    if (options.push) {
      const entries = workspaceHistoryBookkeeping.entries.slice(
        0,
        workspaceHistoryBookkeeping.index + 1,
      );
      entries.push(search);
      workspaceHistoryBookkeeping.entries = entries;
      workspaceHistoryBookkeeping.index += 1;
      window.history.pushState(null, "", urlForSearch(search));
    } else {
      replaceHistoryEntry(search);
    }
  };

  const applySelectionRef = useRef(applySelection);
  applySelectionRef.current = applySelection;

  const affectedEnvironmentLabels = (): string[] => {
    const labels: string[] = [];
    const seen = new Set<string>();
    const identities = [
      currentIdentity,
      ...[...retainedEditors.values()].map((entry) => entry.identity),
    ];
    for (const identity of identities) {
      if (identity.profileId !== profileId || !identity.environmentId) continue;
      if (seen.has(identity.environmentId)) continue;
      if (
        draftStateRef.current.get(environmentContextKey(identity))?.dirty !==
        true
      )
        continue;
      seen.add(identity.environmentId);
      const project = displayBoundary.catalog.projects.find(
        (candidate) => candidate.id === identity.projectId,
      );
      const environment = project?.environments.find(
        (candidate) => candidate.id === identity.environmentId,
      );
      labels.push(environmentDisplayLabel(environment, project));
    }
    return labels;
  };

  const requestSelection = (request: SelectionRequest) => {
    if (pendingSwitch) return;
    const target: WorkspaceLocation = {
      profileId: request.profileId ?? profileId,
      teamId: request.teamId,
      projectId: request.projectId,
      environmentId: request.environmentId,
      view: request.view,
    };
    const next = environmentContextIdentity({
      ...currentIdentity,
      profileId: target.profileId,
      teamId: target.teamId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    });
    const dirtyDraft = draftStateRef.current.get(currentKey)?.dirty === true;
    const anyDraftDirty =
      dirtyDraft ||
      [...draftStateRef.current.values()].some((state) => state.dirty);
    const decision = planContextSwitch({
      current: currentIdentity,
      next,
      dirtyDraft,
    });
    const promptSwitch = (rebinding: boolean) => {
      // A prompt opened by user navigation has no entry to restore to.
      promptRestoreRef.current = null;
      setPendingSwitch({
        target,
        rebinding,
        leavingLabel: rebinding
          ? workspaceProfileCatalog[profileId].name
          : selectedEnvironment
            ? environmentDisplayLabel(selectedEnvironment, selectedProject)
            : (selectedTeam?.name ?? "this team"),
        targetLabel:
          rebinding && request.profileId
            ? workspaceProfileCatalog[request.profileId].name
            : undefined,
        details: rebinding
          ? affectedEnvironmentLabels()
          : (draftStateRef.current.get(currentKey)?.changedVariableNames ?? []),
      });
    };
    if (decision.type === "rebind") {
      if (anyDraftDirty) promptSwitch(true);
      else applySelection(target, { push: true });
      return;
    }
    if (decision.type === "prompt") {
      promptSwitch(false);
      return;
    }
    // "noop" (same context, possibly a new view) and "switch" (no dirty
    // draft) both commit directly; drafts are kept for the later return.
    applySelection(target, { push: true });
  };

  const openProject = (project: WorkspaceProject) => {
    requestSelection({
      teamId: project.teamId,
      projectId: project.id,
      environmentId: project.environments[0]?.id ?? null,
      view: "environment",
    });
  };

  const openWorkspaceView = (nextView: WorkspaceView) => {
    requestSelection({ teamId, projectId, environmentId, view: nextView });
  };

  const pendingEnvironmentListed =
    pendingEnvironment !== null &&
    displayBoundary.catalog.projects.some(
      (project) =>
        project.id === pendingEnvironment.projectId &&
        project.environments.some(
          (environment) => environment.id === pendingEnvironment.environmentId,
        ),
    );
  useEffect(() => {
    if (!pendingEnvironment || !pendingEnvironmentListed) return;
    setPendingEnvironment(null);
    requestSelection({ ...pendingEnvironment, view: "environment" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- requestSelection is rebuilt each render; this runs once, when the created Environment first appears in the catalog.
  }, [pendingEnvironment, pendingEnvironmentListed]);

  const newEnvironmentControl = (project: WorkspaceProject) => {
    const origin = apiOrigin ?? boundary.profile.origin;
    if (!canAdminister || !origin || protectedPreview) return null;
    return (
      <NewEnvironmentDialog
        apiOrigin={origin}
        deviceId={browserDeviceId}
        existingLabels={project.environments.map(
          (environment) => environment.label,
        )}
        onCreated={(created) => {
          setPendingEnvironment({
            teamId: project.teamId,
            projectId: project.id,
            environmentId: created.environmentId,
          });
          reconnectNowRef.current?.();
        }}
        projectId={project.id}
        projectName={projectDisplayName(project)}
      />
    );
  };

  // Hydrate the location the URL names. Profile and view are validated up
  // front; team/project/environment ids are validated against the catalog by
  // the reconciliation effect once the boundary loads. A live deployment is
  // bound to its own Server Profile, so the URL's profile parameter only
  // takes effect in the development fixture.
  useEffect(() => {
    setBrowserCrypto(
      typeof globalThis.crypto?.subtle?.importKey === "function",
    );
    const params = new URLSearchParams(window.location.search);
    // The preview parameter is a development-fixture affordance. A live
    // deployment must never honor it: asserting device readiness, role, or
    // crypto state that the verified boundary does not support would make
    // the UI lie about the workspace it is showing.
    const nextPreview = WORKSPACE_FIXTURE ? params.get("preview") : null;
    setPreview(nextPreview);
    const parsed = parseWorkspaceLocation(params);
    const initialProfileId = WORKSPACE_FIXTURE
      ? parsed.profileId
      : DEPLOYMENT_PROFILE_ID;
    if (initialProfileId !== DEPLOYMENT_PROFILE_ID) {
      setProfileId(initialProfileId);
      const placeholder = emptyWorkspaceBoundary(initialProfileId);
      setBoundary(placeholder);
      boundaryJsonRef.current = JSON.stringify(placeholder);
    }
    const initialView: WorkspaceView =
      parsed.view ??
      (parsed.projectId || nextPreview === "protected"
        ? "environment"
        : "projects");
    setTeamId(parsed.teamId);
    setProjectId(parsed.projectId);
    setEnvironmentId(parsed.environmentId);
    setView(initialView);
    const search = serializeWorkspaceLocation(
      {
        profileId: initialProfileId,
        teamId: parsed.teamId,
        projectId: parsed.projectId,
        environmentId: parsed.environmentId,
        view: initialView,
      },
      params,
    );
    // A full load starts with empty bookkeeping and anchors on this URL. A
    // remount within the tab re-anchors on the entry the tab already wrote,
    // so Back/Forward prompts opened after the remount still restore the
    // entry the user left.
    const anchored = workspaceHistoryBookkeeping.entries.indexOf(search);
    if (anchored === -1) {
      workspaceHistoryBookkeeping.entries = [search];
      workspaceHistoryBookkeeping.index = 0;
    } else {
      workspaceHistoryBookkeeping.index = anchored;
    }
    replaceHistoryEntry(search);
  }, []);

  useEffect(() => {
    const guardUnload = (event: BeforeUnloadEvent) => {
      for (const state of draftStateRef.current.values()) {
        if (!state.dirty) continue;
        event.preventDefault();
        event.returnValue = "";
        return "";
      }
    };
    window.addEventListener("beforeunload", guardUnload);
    return () => window.removeEventListener("beforeunload", guardUnload);
  }, []);

  useEffect(() => {
    installArgon2Worker();
  }, []);

  const viewFallback = useCallback(
    (hasProject: boolean): WorkspaceView =>
      hasProject || preview === "protected" ? "environment" : "projects",
    [preview],
  );

  // Reconcile the app's location against the loaded catalog: default to the
  // first Team, drop resources the catalog no longer knows (with a recovery
  // notice), and open the first Project for the protected preview when no
  // Project is open. The location comes from app state, never from the URL:
  // the URL can still lag a user-initiated navigation, and re-reading it
  // here would undo the navigation that just committed. Skipped until a
  // catalog is verified so a fresh offline load never treats the empty
  // placeholder as the real workspace.
  useEffect(() => {
    // A prompt is waiting on the user's decision; never reconcile
    // behind its back or the prompt gets committed away.
    if (pendingSwitch) return;
    if (teams.length === 0 && connection !== "online") return;
    const target = resolveWorkspaceLocation(
      { profileId, teamId, projectId, environmentId, view },
      displayBoundary.catalog,
      viewFallback,
    );
    if (
      sameWorkspaceLocation(target, {
        profileId,
        teamId,
        projectId,
        environmentId,
        view,
      })
    ) {
      if (preview !== "protected") {
        // Commit through applySelection so the same-location path re-derives
        // resource lifecycle from the catalog and normalizes the URL entry;
        // a reload of a shared link lands here.
        applySelectionRef.current(target, { push: false });
        return;
      }
      if (!target.teamId) return;
      // A Project is already open, so the user's Team/Project/Environment
      // choice stands; never re-point it at the first Project.
      if (target.projectId) return;
      const firstProject = displayBoundary.catalog.projects.find(
        (project) => project.teamId === target.teamId,
      );
      if (!firstProject) return;
      applySelectionRef.current(
        {
          ...target,
          projectId: firstProject.id,
          environmentId: firstProject.environments[0]?.id ?? null,
          view: "environment",
        },
        { push: false },
      );
      return;
    }
    applySelectionRef.current(target, { push: false });
  }, [
    displayBoundary.catalog,
    teams,
    connection,
    preview,
    viewFallback,
    pendingSwitch,
    profileId,
    teamId,
    projectId,
    environmentId,
    view,
  ]);

  // Browser Back/Forward: the URL of the history entry is the source of
  // truth, so reconcile app state to it. Same-Profile moves keep any dirty
  // drafts (they stay retained for the forward trip); a Profile rebind with
  // dirty drafts prompts, and dismissing the prompt restores the entry the
  // user left.
  const handlePopState = () => {
    // A Back/Forward that leaves the workspace page navigates away from it;
    // only entries under /workspace are owned by this shell.
    if (window.location.pathname !== "/workspace") return;
    const fromIndex = workspaceHistoryBookkeeping.index;
    const entries = workspaceHistoryBookkeeping.entries;
    // The stored entries carry no leading "?" while location.search does.
    // Back/Forward lands on the entry next to the one left, so match the
    // adjacent entries first; a search string that repeats on both sides
    // names the same location, so either side keeps the visible state
    // correct. Anything else is an entry the app never wrote, which can
    // only sit below the first entry the shell committed.
    const search = window.location.search.replace(/^\?/, "");
    let toIndex: number;
    if (fromIndex > 0 && entries[fromIndex - 1] === search) {
      toIndex = fromIndex - 1;
    } else if (
      fromIndex < entries.length - 1 &&
      entries[fromIndex + 1] === search
    ) {
      toIndex = fromIndex + 1;
    } else {
      const found = entries.indexOf(search);
      toIndex = found === -1 ? 0 : found;
    }
    workspaceHistoryBookkeeping.index = toIndex;
    const restore = fromIndex - toIndex;
    if (pendingSwitch) {
      // The browser moved again; the open prompt describes the entry left
      // behind, so drop it (and any restore it would have run).
      setPendingSwitch(null);
      promptRestoreRef.current = null;
    }
    const parsed = parseWorkspaceLocation(
      new URLSearchParams(window.location.search),
    );
    // A live deployment's history entries all belong to its own Server
    // Profile; the entry's profile parameter is authoritative only in the
    // development fixture.
    const entry = WORKSPACE_FIXTURE
      ? parsed
      : { ...parsed, profileId: DEPLOYMENT_PROFILE_ID };
    const target =
      teams.length > 0 || connection === "online"
        ? resolveWorkspaceLocation(entry, displayBoundary.catalog, viewFallback)
        : {
            profileId: entry.profileId,
            teamId: entry.teamId,
            projectId: entry.projectId,
            environmentId: entry.environmentId,
            view: entry.view ?? viewFallback(entry.projectId !== null),
            missing: null,
          };
    if (
      sameWorkspaceLocation(target, {
        profileId,
        teamId,
        projectId,
        environmentId,
        view,
      })
    ) {
      // Same location, but the entry's URL can still need normalizing.
      applySelection(target, { push: false });
      return;
    }
    const rebinding = target.profileId !== profileId;
    if (rebinding) {
      const anyDraftDirty = [...draftStateRef.current.values()].some(
        (state) => state.dirty,
      );
      if (anyDraftDirty) {
        promptRestoreRef.current = restore;
        setPendingSwitch({
          target,
          rebinding: true,
          restore,
          leavingLabel: workspaceProfileCatalog[profileId].name,
          targetLabel: workspaceProfileCatalog[target.profileId].name,
          details: affectedEnvironmentLabels(),
        });
        return;
      }
      applySelection(target, { push: false, discard: true });
      return;
    }
    applySelection(target, { push: false });
  };
  const handlePopStateRef = useRef(handlePopState);
  handlePopStateRef.current = handlePopState;
  useEffect(() => {
    const listener = () => handlePopStateRef.current();
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  }, []);

  const commitBoundary = (next: WorkspaceBoundary) => {
    boundaryJsonRef.current = JSON.stringify(next);
    setBoundary(next);
    setVerifiedAt(Date.now());
    setConnection("online");
  };

  const requestRetry = () => reconnectNowRef.current?.();

  const renameCurrentDevice = useCallback(async () => {
    const name = deviceRenameValue.trim();
    if (!apiOrigin || !browserDeviceId || name.length === 0) return;
    setDeviceRenameBusy(true);
    setDeviceRenameError(null);
    try {
      const response = await fetchWithDeviceProof(
        knownDeviceProof(apiOrigin, browserDeviceId),
        `${apiOrigin}/api/v1/devices/self`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "X-DotRelay-Device-Id": browserDeviceId,
          },
          body: JSON.stringify({ displayName: name }),
        },
      );
      if (!response.ok) {
        setDeviceRenameError("Could not rename this Device");
        return;
      }
      const body = (await response.json()) as {
        name?: unknown;
        clientKind?: unknown;
        osName?: unknown;
        clientSummary?: unknown;
      };
      const next = {
        ...boundary,
        device: {
          ...boundary.device,
          ...(typeof body.name === "string" && body.name
            ? { name: body.name }
            : {}),
          ...(typeof body.clientKind === "string"
            ? { clientKind: body.clientKind }
            : {}),
          ...(typeof body.osName === "string" ? { osName: body.osName } : {}),
          ...(typeof body.clientSummary === "string"
            ? { clientSummary: body.clientSummary }
            : {}),
        },
      };
      boundaryJsonRef.current = JSON.stringify(next);
      setBoundary(next);
      setDeviceRenameOpen(false);
      setDeviceRenameValue("");
    } catch {
      setDeviceRenameError("Could not rename this Device");
    } finally {
      setDeviceRenameBusy(false);
    }
  }, [apiOrigin, browserDeviceId, boundary, deviceRenameValue]);

  useEffect(() => {
    const loop = createWorkspaceRefreshLoop({
      profileId,
      teamId,
      projectId,
      environmentId,
      boundary,
      recoveryWrappers,
      accountUnlocked,
      apiOrigin,
      boundaryJson: {
        get: () => boundaryJsonRef.current,
        set: (value) => {
          boundaryJsonRef.current = value;
        },
      },
      accountMasterKey: {
        get: () => accountMasterKeyRef.current,
      },
      refreshMs: boundaryRefreshMs,
      reconnectNowRef,
      setConnection,
      setVerifiedAt,
      setBoundary,
      removeSessionByKey,
    });
    return () => loop.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountUnlocked mirrors accountMasterKeyRef, which the effect reads; recoveryGeneration is re-run state
  }, [
    profileId,
    teamId,
    projectId,
    environmentId,
    removeSessionByKey,
    recoveryGeneration,
    boundaryRefreshMs,
  ]);

  // A background tab throttles the poll, so coming back to this tab refreshes
  // immediately. That covers every unfinished step, not only the team created
  // by init (which also restarts the loop by changing the selection).
  useEffect(() => {
    if (!setupPending) return;
    const refreshOnReturn = () => {
      if (document.visibilityState !== "visible") return;
      reconnectNowRef.current?.();
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () =>
      document.removeEventListener("visibilitychange", refreshOnReturn);
  }, [setupPending]);

  // Bound the open-ended loading state: a healthy load of a profile resolves
  // in well under a second, so if it is still unverified after the stall
  // threshold the fetch has hung. A profile change rebinds the shell and
  // restarts the episode; key the timer on it so a slow-but-healthy load of
  // the new profile is not reported as stalled by the previous episode.
  // profileId re-keys the stall timer on profile change and is intentionally not read inside the effect
  useEffect(() => {
    if (connection !== "loading" || verifiedAt !== null) {
      setLoadingStalled(false);
      return;
    }
    const timer = setTimeout(() => setLoadingStalled(true), LOADING_STALL_MS);
    return () => clearTimeout(timer);
  }, [connection, verifiedAt, profileId]);

  useEffect(() => {
    const cancellation = { current: false };
    void loadWorkspaceSession(
      {
        boundary,
        profileId,
        teamId,
        projectId,
        environmentId,
        recoveryWrappers,
        recoveryActor,
        accountMasterKey: {
          get: () => accountMasterKeyRef.current,
        },
        durableBrowserDevice: durableBrowserDeviceRef.current,
        removeSessionByKey,
        setSessionsByKey,
        setContextStale: (stale: boolean) => {
          setContextStale(stale);
          if (!stale) setSettledSessionEnvironment(environmentId ?? null);
        },
        setTrustProblem,
      },
      cancellation,
    );
    return () => {
      cancellation.current = true;
    };
    // The Account Master Key lives in a ref: an in-session unlock or
    // rotation (recoveryGeneration) re-derives the project's shared value
    // secret through the envelope, so the loader runs whenever that state
    // changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recoveryActor and the verification helpers are derived from the depended-on boundary keys and read fresh, so each boundary commit already re-runs the loader with current values
  }, [
    boundary,
    profileId,
    teamId,
    projectId,
    environmentId,
    removeSessionByKey,
    accountUnlocked,
    recoveryGeneration,
    // Confirming a teammate can make a key they shared usable here.
    memberTrustTick,
  ]);

  const provisioningContext = {
    apiOrigin: resolveApiOrigin() ?? boundary.profile.origin,
    profileId,
    boundary,
    selectedProjectId: selectedProject?.id ?? null,
    selectedTeamId: selectedTeam?.id ?? null,
    selectedTeamName: selectedTeam?.name ?? null,
    selectedEnvironmentId: selectedEnvironment?.id ?? null,
    environmentId,
    pendingEnrollment: {
      get: (key: string) => pendingEnrollmentRef.current.get(key),
      set: (key: string, value: PendingEnrollment) =>
        pendingEnrollmentRef.current.set(key, value),
      delete: (key: string) => pendingEnrollmentRef.current.delete(key),
    },
    durableBrowserDevice: {
      add: (key: string) => durableBrowserDeviceRef.current.add(key),
    },
    onMessage: setDeviceSetupMessage,
    onInProgress: setDeviceSetupInProgress,
    onCommit: commitBoundary,
    onOffline: () => setConnection("offline"),
  };

  const provisionBrowserDevice = () =>
    provisionBrowserDeviceFlow(provisioningContext);

  const autoEnrollmentKey = `${boundary.profile.origin}:${boundary.profile.serverProfileId}:${boundary.session.userId}`;
  const autoEnrollmentEligible =
    boundary.source === "live" &&
    boundary.session.active &&
    Boolean(boundary.session.userId) &&
    !boundary.device.active &&
    connection === "online" &&
    profileTrusted &&
    browserCrypto &&
    boundary.crypto.available &&
    Boolean(boundary.profile.serverProfileId) &&
    storedBrowserDeviceIds(
      boundary.profile.origin,
      boundary.profile.serverProfileId ?? "",
      boundary.session.userId,
    ).length === 0;
  // A new browser needs no input to create its device keys. Never silently
  // re-enroll a browser that remembers a stale or revoked Device; its manual
  // recovery path stays available. The ref also guards StrictMode effects.
  useEffect(() => {
    if (
      !autoEnrollmentEligible ||
      autoEnrollmentAttemptedRef.current.has(autoEnrollmentKey)
    )
      return;
    autoEnrollmentAttemptedRef.current.add(autoEnrollmentKey);
    void provisionBrowserDevice();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- primitive identity and trust fields key one automatic attempt; boundary refreshes must not restart it.
  }, [autoEnrollmentEligible, autoEnrollmentKey]);

  const gettingStartedGuide = gettingStarted.visible ? (
    <GettingStartedGuide
      deviceSetupInProgress={deviceSetupInProgress}
      deviceSetupMessage={deviceSetupMessage}
      githubAppInstallUrl={boundary.profile.githubAppInstallUrl}
      invited={(myInvitations?.invitations.length ?? 0) > 0}
      model={gettingStarted}
      onContinue={
        teams.length > 0 &&
        recoveryWrappers.some((wrapper) => wrapper.type === "recovery-code")
          ? dismissGettingStarted
          : null
      }
      onEnroll={() => {
        void provisionBrowserDevice();
      }}
      onRecovery={() => setView("recovery")}
      setupCommand={cliCommand}
      standalone={teams.length === 0}
    />
  ) : null;
  // No selected Team means the membership request is never sent. The members
  // table treats a null record as "still loading", so a fresh account with an
  // empty catalog would spin forever. Show the same next step as Projects.
  const accountSetupRequired =
    sessionActive && boundary.source === "live" && !accountReady;
  const recoveryArea = (
    <RecoveryArea
      accountUnlocked={accountReady}
      addPassword={addPassword}
      addPasswordOpen={addPasswordOpen}
      connection={connection}
      deviceActive={boundary.device.active && localDeviceReady !== false}
      deviceSetupInProgress={
        deviceSetupInProgress || (autoEnrollmentEligible && !deviceSetupMessage)
      }
      accountExistsElsewhere={deviceSetupMessage === ACCOUNT_EXISTS_MESSAGE}
      setupMode={accountSetupRequired}
      onAddPassword={setAddPassword}
      onAddPasswordOpen={setAddPasswordOpen}
      passwordNeedsChange={passwordNeedsChange}
      onAddEncryptionPassword={addEncryptionPasswordHandler}
      onAddPasskey={addPasskeyHandler}
      onDeviceSetup={provisionBrowserDevice}
      onPassword={setPassword}
      password={password}
      onRemovePasskeyDialogOpen={setRemovePasskeyDialogOpen}
      onRemovePasswordDialogOpen={setRemovePasswordDialogOpen}
      onRetry={requestRetry}
      onRotateRecoveryCode={rotateRecoveryCodeHandler}
      onSendTransfer={sendAccountKeyTransferHandler}
      onSetupRecovery={setupAccountRecoveryHandler}
      onTransferIdInput={setTransferIdInput}
      onTransferTarget={setTransferTarget}
      onUnlock={unlockAccountHandler}
      onUnlockInput={setUnlockInput}
      onUnlockMethodSelected={(method) => {
        setUnlockMethod(method);
        setRecoveryError(null);
      }}
      passkeyAvailable={passkeyAvailable}
      peerDevices={boundary.peerDevices}
      recoveryBusy={recoveryBusy}
      recoveryLoaded={recoveryLoaded}
      recoveryError={recoveryError}
      recoveryMessage={recoveryMessage}
      recoveryWrappers={recoveryWrappers}
      sentTransfer={sentTransfer}
      deviceId={boundary.device.id}
      deviceFingerprint={deviceFingerprint}
      transferFingerprintInput={transferFingerprintInput}
      onTransferFingerprintInput={setTransferFingerprintInput}
      sessionActive={sessionActive}
      transferIdInput={transferIdInput}
      transferTarget={transferTarget}
      unlockInput={unlockInput}
      unlockMethod={unlockMethod}
      unlockMethodOffers={unlockMethodOffers}
    />
  );

  const signInRequired = (
    <section className="mx-auto max-w-xl py-24" data-testid="sign-in-required">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <LockKeyhole className="size-5 text-amber-300" aria-hidden="true" />
            <h1 className="font-heading text-3xl font-semibold tracking-tight">
              Sign in
            </h1>
          </CardTitle>
          <CardDescription>
            GitHub only identifies you. Sign in to see your teams, projects, and
            environments.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <a
            className="inline-flex h-8 items-center rounded-lg bg-primary px-2.5 text-sm font-medium text-primary-foreground"
            href="/sign-in"
          >
            Sign in
          </a>
        </CardFooter>
      </Card>
    </section>
  );
  const noTeamsEmpty = gettingStartedGuide ?? (
    <div className="mb-6" data-testid="no-teams-empty">
      <h1 className="font-heading text-3xl font-semibold tracking-tight">
        No teams yet
      </h1>
      <p className="mt-2 max-w-2xl text-muted-foreground">
        A Team is where the projects that share your environment variables live.
        Run this in a GitHub repository to create your first Team, Project, and
        Environment: <InlineCommand value="dotrelay init" />.
      </p>
      <GitHubAppAccessHint installUrl={boundary.profile.githubAppInstallUrl} />
    </div>
  );

  const repairStaleEpoch = () =>
    repairStaleEpochFlow({
      apiOrigin: resolveApiOrigin() ?? boundary.profile.origin,
      profileId,
      boundary,
      selectedEnvironmentId: selectedEnvironment?.id ?? null,
      environmentId,
      selectedTeamName: selectedTeam?.name ?? null,
      onMessage: setDeviceSetupMessage,
      onInProgress: setDeviceSetupInProgress,
      onCommit: commitBoundary,
      onOffline: () => setConnection("offline"),
      onReplacementNeeded: () => setReplacementDialogOpen(true),
    });

  const handleSetupAction = () => {
    if (!editorSetupAction) return;
    if (editorSetupAction.id === "stale-epoch") {
      void repairStaleEpoch();
      return;
    }

    if (editorSetupAction.id === "enroll-device") {
      void provisionBrowserDevice();
      return;
    }
    if (editorSetupAction.id === "pending-grants") {
      // The fix lives in the Recovery area: unlock the account key there
      // (recovery code, password, or a transfer from another Device) and
      // the session reads the project's key from its Account Key Envelope.
      setDeviceSetupMessage(null);
      setView("recovery");
      return;
    }
    if (editorSetupAction.id === "crypto-unavailable") {
      void copyText(cliCommand).then(() =>
        setDeviceSetupMessage("Copied the setup command."),
      );
      return;
    }
    if (editorSetupAction.id === "archived") {
      setEnvironmentLifecycle("ACTIVE");
      return;
    }
    if (editorSetupAction.id === "rotation") {
      requestRetry();
    }
  };

  const resetWorkspaceContext = () => {
    // The in-memory Account Master Key is bound to the User on the profile
    // being left; a rebind must never carry it to another server.
    accountMasterKeyRef.current = null;
    unlockedScopeRef.current = null;
    setAccountUnlocked(false);
    setRecoveryWrappers([]);
    setRecoveryCode(null);
    setRecoveryCodeNote(null);
    setRecoveryMessage(null);
    setRecoveryError(null);
    setUnlockInput("");
    setPassword("");
    setAddPassword("");
    setAddPasswordOpen(false);
    setTransferIdInput("");
    setTransferTarget(null);
    setSentTransfer(null);
    setRemovePasswordDialogOpen(false);
    setEnvironmentLifecycle("ACTIVE");
    setProjectLifecycle("ACTIVE");
    setLifecycleError(null);
    setInvitationOpen(false);
    resetInvitationDialog();
    setMembershipState(null);
    setMembershipError(null);
    setAcceptError(null);
    setProfileTrust("unknown");
    setReplacementDialogOpen(false);
    setProjectId(null);
    setEnvironmentId(null);
    setView("projects");
  };

  const requestProfileChange = (nextProfileId: ProfileId) => {
    if (nextProfileId === profileId) return;
    requestSelection({
      profileId: nextProfileId,
      teamId: null,
      projectId: null,
      environmentId: null,
      view: "projects",
    });
  };

  const handleTeamChange = (nextTeamId: string) => {
    requestSelection({
      teamId: nextTeamId,
      projectId: null,
      environmentId: null,
      view: "projects",
    });
  };

  const closeMobile = () => setMobileOpen(false);

  const restoreHistoryEntry = (delta: number) => {
    if (delta !== 0 && typeof window !== "undefined") {
      window.history.go(delta);
    }
  };
  const switchRebinding = pendingSwitch?.rebinding === true;
  const envVisible =
    view === "environment" &&
    selectedProject !== null &&
    selectedEnvironment !== null;
  const selectedEntry: RetainedEditorContext | null =
    currentIdentity.environmentId ? selectedEditorContext() : null;
  // Revision authors are named from the selected Team's membership record,
  // which the Team view already loads; other Teams' editors get no names.
  const memberNames = new Map(
    (membershipState?.memberships ?? []).map(
      (member) => [member.userId, memberLabel(member)] as const,
    ),
  );
  const environmentLabelFor = (identity: EnvironmentContextIdentity) =>
    displayBoundary.catalog.projects
      .find((project) => project.id === identity.projectId)
      ?.environments.find(
        (environment) => environment.id === identity.environmentId,
      )?.label;
  const editorEntries: readonly RetainedEditorContext[] = selectedEntry
    ? [
        selectedEntry,
        ...[...retainedEditors.values()].filter(
          (entry) => environmentContextKey(entry.identity) !== currentKey,
        ),
      ]
    : [...retainedEditors.values()];

  return (
    <div className="min-h-screen bg-background">
      {profileTrust === "changed" ? (
        <div
          className="fixed inset-x-4 top-4 z-[110] mx-auto max-w-2xl rounded-lg border border-destructive bg-background p-5 shadow-xl"
          role="alert"
        >
          <h2 className="font-semibold">DotRelay’s server identity changed</h2>
          <p className="mt-2 text-sm">
            This installation differs from the one this browser previously used.
            Your encrypted data and device keys are tied to the previous
            installation. Stop here unless the server was intentionally replaced
            or restored. Contact your server administrator before resetting this
            browser.
          </p>
        </div>
      ) : null}
      {profileTrust === "unavailable" ? (
        <div
          className="fixed inset-x-4 top-4 z-[110] mx-auto max-w-2xl rounded-lg border bg-background p-5 shadow-xl"
          role="alert"
        >
          <h2 className="font-semibold">
            Couldn’t save this server connection
          </h2>
          <p className="mt-2 text-sm">
            Allow site storage and reload to continue.
          </p>
        </div>
      ) : null}
      <a
        className="fixed left-4 top-4 z-[100] -translate-y-24 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus:translate-y-0"
        href="#workspace-content"
      >
        Skip to workspace
      </a>

      <aside
        className={cn(
          "fixed inset-y-0 left-0 hidden w-64 border-r bg-sidebar lg:flex lg:flex-col",
          accountSetupRequired && "lg:hidden",
        )}
      >
        <div className="flex h-14 items-center border-b px-4">
          <BrandLink />
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3">
          {teams.length > 0 ? (
            <div>
              <Label
                className="px-3 text-xs text-muted-foreground"
                htmlFor="team-switcher"
              >
                Team
              </Label>
              <select
                aria-label="Team"
                className="mt-1 h-9 w-full rounded-lg border border-input bg-input/30 px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id="team-switcher"
                onChange={(event) => handleTeamChange(event.target.value)}
                value={selectedTeam?.id ?? ""}
              >
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {teamsWithProjects.has(team.id)
                      ? team.name
                      : `${team.name} (no projects)`}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <NavLinks
            onOpenProject={openProject}
            onSetView={openWorkspaceView}
            selectedProjectId={selectedProject?.id ?? null}
            teamProjects={teamProjects}
            view={view}
          />
        </div>
        <div className="mt-auto border-t p-4">
          {displayBoundary.session.active ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label={`Account menu: ${displayBoundary.session.displayName ?? "Account"}`}
                    className="h-auto w-full justify-start gap-3 rounded-lg px-2 py-1.5"
                    variant="ghost"
                  />
                }
              >
                <Avatar size="sm">
                  {displayBoundary.session.image && (
                    <AvatarImage
                      alt=""
                      referrerPolicy="no-referrer"
                      src={displayBoundary.session.image}
                    />
                  )}
                  <AvatarFallback>
                    {(displayBoundary.session.displayName ?? "DR")
                      .slice(0, 2)
                      .toUpperCase()}
                  </AvatarFallback>
                </Avatar>
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate text-sm font-medium">
                    {displayBoundary.session.displayName ?? "Signed out"}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    Signed in
                  </span>
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem
                  data-testid="account-sign-out"
                  onClick={() => void signOut()}
                >
                  <LogOut aria-hidden="true" />
                  Sign out
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-testid="account-sign-out-forget"
                  onClick={() => void signOut(true)}
                >
                  <LogOut aria-hidden="true" />
                  Sign out and forget this browser
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <div className="flex items-center gap-3">
              <Avatar size="sm">
                <AvatarFallback>
                  {(displayBoundary.session.displayName ?? "DR")
                    .slice(0, 2)
                    .toUpperCase()}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">
                  {displayBoundary.session.displayName ?? "Signed out"}
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  Sign in required
                </p>
              </div>
            </div>
          )}
        </div>
      </aside>

      <div className={accountSetupRequired ? undefined : "lg:pl-64"}>
        <header
          className={cn(
            "sticky top-0 z-40 border-b bg-background/90 backdrop-blur-xl",
            !WORKSPACE_FIXTURE && !accountSetupRequired && "lg:border-b-0",
          )}
        >
          <div
            className={cn(
              "flex min-h-14 items-center gap-3 px-4 sm:px-6",
              !WORKSPACE_FIXTURE && !accountSetupRequired && "lg:hidden",
            )}
          >
            <Sheet onOpenChange={setMobileOpen} open={mobileOpen}>
              <SheetTrigger
                render={
                  <Button
                    aria-label="Open navigation"
                    className={cn(
                      "lg:hidden",
                      accountSetupRequired && "hidden",
                    )}
                    size="icon"
                    variant="outline"
                  />
                }
              >
                <Menu aria-hidden="true" />
              </SheetTrigger>
              <SheetContent className="bg-sidebar" side="left">
                <SheetHeader className="border-b">
                  <SheetTitle className="flex items-center gap-2">
                    <Braces className="size-4 text-primary" /> DotRelay
                  </SheetTitle>
                  <SheetDescription>Workspace navigation</SheetDescription>
                </SheetHeader>
                <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3">
                  {teams.length > 0 ? (
                    <>
                      <Label htmlFor="team-switcher-mobile">Team</Label>
                      <select
                        aria-label="Team"
                        className="h-9 w-full rounded-lg border border-input bg-input/30 px-3 text-sm"
                        id="team-switcher-mobile"
                        onChange={(event) => {
                          handleTeamChange(event.target.value);
                          closeMobile();
                        }}
                        value={selectedTeam?.id ?? ""}
                      >
                        {teams.map((team) => (
                          <option key={team.id} value={team.id}>
                            {teamsWithProjects.has(team.id)
                              ? team.name
                              : `${team.name} (no projects)`}
                          </option>
                        ))}
                      </select>
                    </>
                  ) : null}
                  <NavLinks
                    onNavigate={closeMobile}
                    onOpenProject={openProject}
                    onSetView={openWorkspaceView}
                    selectedProjectId={selectedProject?.id ?? null}
                    teamProjects={teamProjects}
                    view={view}
                  />
                </div>
                {displayBoundary.session.active ? (
                  <div className="mt-auto border-t p-3">
                    <Button
                      data-testid="mobile-sign-out"
                      onClick={() => void signOut()}
                      className="w-full justify-start gap-2"
                      variant="ghost"
                    >
                      <LogOut aria-hidden="true" />
                      Sign out
                    </Button>
                    <Button
                      data-testid="mobile-sign-out-forget"
                      onClick={() => void signOut(true)}
                      className="w-full justify-start gap-2"
                      variant="ghost"
                    >
                      <LogOut aria-hidden="true" />
                      Sign out and forget this browser
                    </Button>
                  </div>
                ) : null}
              </SheetContent>
            </Sheet>

            {selectedTeam && !accountSetupRequired ? (
              <div className="flex min-w-0 items-center gap-2 text-sm lg:hidden">
                <span className="truncate font-medium">
                  {view === "environment" && selectedProject
                    ? projectDisplayName(selectedProject)
                    : view === "team"
                      ? "Members"
                      : view === "devices" ||
                          view === "recovery" ||
                          view === "account"
                        ? "Devices and recovery"
                        : "Projects"}
                </span>
                <span className="truncate text-muted-foreground">
                  {selectedTeam.name}
                </span>
              </div>
            ) : null}

            {/* The header offers a server switch only in the development
                fixture, where it previews hosted and self-hosted deployments.
                A live deployment is bound to the backend it is served from,
                so the browser offers no choice of server. */}
            {accountSetupRequired ? <BrandLink /> : null}
            {accountSetupRequired ? (
              <Button
                className="ml-auto"
                onClick={() => void signOut()}
                size="sm"
                variant="outline"
              >
                <LogOut aria-hidden="true" /> Sign out
              </Button>
            ) : null}
            {WORKSPACE_FIXTURE && !accountSetupRequired ? (
              <div className="ml-auto flex items-center gap-2">
                <Label className="sr-only" htmlFor="server-profile">
                  Server
                </Label>
                <select
                  aria-label="Server"
                  className="h-9 max-w-44 rounded-lg border border-input bg-input/30 px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id="server-profile"
                  onChange={(event) =>
                    requestProfileChange(event.target.value as ProfileId)
                  }
                  value={profileId}
                >
                  {(Object.keys(workspaceProfileCatalog) as ProfileId[]).map(
                    (id) => (
                      <option key={id} value={id}>
                        {workspaceProfileCatalog[id].name}
                      </option>
                    ),
                  )}
                </select>
              </div>
            ) : null}
          </div>
        </header>

        <main
          className="mx-auto max-w-6xl px-4 pt-6 pb-32 sm:px-8 sm:pt-8"
          id="workspace-content"
          tabIndex={-1}
        >
          {connection === "loading" ? (
            <section
              aria-live="polite"
              className="py-24 text-center text-sm text-muted-foreground"
              data-testid="workspace-loading"
            >
              {loadingStalled ? (
                <div className="mx-auto flex max-w-xl flex-col items-center gap-4 py-6">
                  <p className="text-base font-medium text-foreground">
                    Still connecting to the server
                  </p>
                  <p className="text-sm text-muted-foreground">
                    This is taking longer than usual. You can try again, or
                    check that the DotRelay server is reachable.
                  </p>
                  <Button data-testid="workspace-retry" onClick={requestRetry}>
                    Try again
                  </Button>
                </div>
              ) : (
                "Loading workspace…"
              )}
            </section>
          ) : connection === "offline" && verifiedAt === null ? (
            <section
              className="mx-auto max-w-xl py-24"
              data-testid="workspace-offline"
            >
              <Alert className="border-destructive/40">
                <WifiOff aria-hidden="true" />
                <AlertTitle>Couldn't reach your server</AlertTitle>
                <AlertDescription>
                  We couldn't verify your account, teams, or projects, so we
                  haven't shown any of them. We'll keep trying to connect. You
                  can also try again now.
                </AlertDescription>
              </Alert>
              <div className="mt-4">
                <Button data-testid="workspace-retry" onClick={requestRetry}>
                  Try again
                </Button>
              </div>
            </section>
          ) : accountSetupRequired ? (
            <section
              className="mx-auto max-w-2xl"
              data-testid="account-key-gate"
            >
              <h1 className="font-heading text-2xl font-semibold tracking-tight">
                {recoveryLoaded && recoveryWrappers.length > 0
                  ? "Unlock your account"
                  : "Set up your account"}
              </h1>
              {boundary.device.active &&
              (localDeviceReady === null ||
                (localDeviceReady === true &&
                  recoveryLoaded &&
                  !localKeyChecked)) ? (
                <p role="status">Checking this browser's encryption keys…</p>
              ) : (
                recoveryArea
              )}
              {!boundary.device.active && deviceSetupMessage ? (
                <p role="status">{deviceSetupMessage}</p>
              ) : null}
            </section>
          ) : (
            <>
              {connection === "offline" && verifiedAt !== null ? (
                <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <Alert
                    className="flex-1 border-amber-300/30 bg-amber-300/5"
                    data-testid="workspace-connection-error"
                  >
                    <WifiOff aria-hidden="true" className="text-amber-300" />
                    <AlertTitle>
                      Connection lost. This data may be out of date.
                    </AlertTitle>
                    <AlertDescription>
                      Last verified at{" "}
                      {new Date(verifiedAt).toLocaleTimeString()}. We'll keep
                      trying to reconnect. You can also try again now.
                    </AlertDescription>
                  </Alert>
                  <Button
                    className="shrink-0"
                    data-testid="workspace-retry"
                    onClick={requestRetry}
                    variant="outline"
                  >
                    Try again
                  </Button>
                </div>
              ) : null}
              {trustProblem && sessionActive ? (
                <Alert
                  className="mb-4 border-destructive/40"
                  data-testid="workspace-trust-problem"
                >
                  <AlertTitle>
                    This browser refused the server's keys
                  </AlertTitle>
                  <AlertDescription>{trustProblem}</AlertDescription>
                </Alert>
              ) : null}
              {missingResource && sessionActive ? (
                <Alert
                  className="mb-4 border-amber-300/30 bg-amber-300/5"
                  data-testid="workspace-missing-resource"
                >
                  <AlertTitle>
                    {missingResourceCopy[missingResource.kind].title}
                  </AlertTitle>
                  <AlertDescription>
                    {missingResource.kind === "environment" &&
                    selectedProject &&
                    selectedProject.environments.length === 0
                      ? "The project has no environments. Run this in the project's repository to create the first one: dotrelay init."
                      : missingResource.kind === "team" && teams.length === 0
                        ? "It may have been deleted, or you may have lost access. There is no team to open yet."
                        : missingResourceCopy[missingResource.kind].description}
                  </AlertDescription>
                </Alert>
              ) : null}
              {apiOrigin &&
              sessionActive &&
              myInvitations &&
              (myInvitations.invitations.length > 0 ||
                myInvitations.pendingMemberships.length > 0) ? (
                <Card
                  className="mb-4 border-primary/30"
                  data-testid="my-invitations-card"
                >
                  <CardHeader>
                    <CardTitle>
                      {myInvitations.invitations.length > 0
                        ? "Invitations for you"
                        : "Waiting to join"}
                    </CardTitle>
                    {myInvitations.invitations.length > 0 ? (
                      <CardDescription>
                        After you accept, a team owner or admin shares the
                        team&apos;s keys with you. You&apos;ll see its values
                        once they have.
                      </CardDescription>
                    ) : null}
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {myInvitations.invitations.map((invitation) => (
                      <div
                        key={invitation.invitationId}
                        className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div>
                          <div className="font-medium">
                            {invitation.teamName}
                          </div>
                          <div className="text-sm text-muted-foreground">
                            Expires {formatDate(invitation.expiresAt)}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            disabled={
                              acceptingInvitationId !== null ||
                              decliningInvitationId !== null
                            }
                            onClick={() =>
                              acceptInvitation(invitation.invitationId)
                            }
                          >
                            {acceptingInvitationId === invitation.invitationId
                              ? "Accepting…"
                              : "Accept invitation"}
                          </Button>
                          <Button
                            aria-label={`Decline invitation to ${invitation.teamName}`}
                            disabled={
                              acceptingInvitationId !== null ||
                              decliningInvitationId !== null
                            }
                            onClick={() =>
                              setDeclineTarget({
                                invitationId: invitation.invitationId,
                                label: invitation.teamName,
                              })
                            }
                            variant="outline"
                          >
                            {decliningInvitationId === invitation.invitationId
                              ? "Declining…"
                              : "Decline"}
                          </Button>
                        </div>
                      </div>
                    ))}
                    {myInvitations.pendingMemberships.map((pending) => (
                      <div
                        key={pending.teamId}
                        className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div>
                          <div className="font-medium">{pending.teamName}</div>
                          <div className="text-sm text-muted-foreground">
                            You&apos;ve joined. An owner or admin of{" "}
                            {pending.teamName || "the team"} now needs to share
                            the project keys with you from their Members page.
                            This page updates by itself once they have. If you
                            use the CLI, run{" "}
                            <InlineCommand value="dotrelay pull" /> after that.
                          </div>
                        </div>
                        <Badge
                          className="border-amber-300/25 text-amber-200"
                          variant="outline"
                        >
                          Waiting for encryption keys
                        </Badge>
                      </div>
                    ))}
                    {acceptError ? (
                      <Alert className="border-destructive/30 bg-destructive/10">
                        <AlertTitle>Couldn't accept that invitation</AlertTitle>
                        <AlertDescription>{acceptError}</AlertDescription>
                      </Alert>
                    ) : null}
                    {declineError ? (
                      <Alert className="border-destructive/30 bg-destructive/10">
                        <AlertTitle>
                          Couldn't decline that invitation
                        </AlertTitle>
                        <AlertDescription>{declineError}</AlertDescription>
                      </Alert>
                    ) : null}
                    <DeclineInvitationDialog
                      onCancel={() => setDeclineTarget(null)}
                      onConfirm={(target) => void declineInvitation(target)}
                      target={declineTarget}
                    />
                  </CardContent>
                </Card>
              ) : null}
              {view === "projects" ? (
                <section>
                  {!sessionActive ? (
                    signInRequired
                  ) : teams.length === 0 ? (
                    (myInvitations?.pendingMemberships.length ?? 0) > 0 ||
                    (myInvitations?.invitations.length ?? 0) > 0 ? null : (
                      noTeamsEmpty
                    )
                  ) : (
                    <>
                      {gettingStartedGuide}
                      {gettingStarted.resumable ? (
                        <GettingStartedResume onShow={resumeGettingStarted} />
                      ) : null}
                      <div className="mx-auto mb-6 max-w-3xl">
                        <h1 className="font-heading text-2xl font-semibold tracking-tight">
                          {selectedTeam
                            ? `Projects in ${selectedTeam.name}`
                            : "Choose a team"}
                        </h1>
                        <p className="mt-1 text-muted-foreground">
                          Each project is one GitHub repository. Open one to see
                          and edit its variables.
                        </p>
                      </div>
                      {!gettingStarted.visible &&
                      setupAction &&
                      (setupAction.id === "sign-in" ||
                        setupAction.id === "server-check" ||
                        setupAction.id === "crypto-unavailable") ? (
                        <div className="mb-6">
                          <EnvironmentEditor
                            available={false}
                            contextIdentity={currentIdentity}
                            onSetupAction={handleSetupAction}
                            role={teamRoleFor(currentIdentity.teamId)}
                            setupAction={setupAction}
                            setupBusy={deviceSetupInProgress}
                            setupCommand={cliSetupCommand}
                            setupMessage={deviceSetupMessage}
                          />
                        </div>
                      ) : null}
                      {teamProjects.length === 0 ? (
                        <div className="mx-auto max-w-3xl rounded-xl border border-dashed px-6 py-10 text-center">
                          <p className="font-medium">No projects yet</p>
                          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                            Run <InlineCommand value="dotrelay init" /> in a
                            GitHub repository to add one. It shows up here once
                            it&apos;s created.
                          </p>
                        </div>
                      ) : (
                        <ul className="mx-auto max-w-3xl divide-y overflow-hidden rounded-xl border bg-card">
                          {teamProjects.map((project) => (
                            <li
                              className="relative flex items-center gap-3 px-4 py-3.5 transition-colors focus-within:bg-muted/30 hover:bg-muted/30"
                              key={project.id}
                            >
                              <FolderGit2
                                aria-hidden="true"
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                              <div className="min-w-0 flex-1">
                                <h2 className="truncate font-medium">
                                  <button
                                    className="text-left after:absolute after:inset-0 focus-visible:outline-none"
                                    onClick={() => openProject(project)}
                                    type="button"
                                  >
                                    {projectDisplayName(project)}
                                  </button>
                                </h2>
                                <p className="truncate text-sm text-muted-foreground">
                                  {project.environments
                                    .map((environment) => environment.label)
                                    .join(", ") || "No environments yet"}
                                </p>
                              </div>
                              <ChevronRight
                                aria-hidden="true"
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </section>
              ) : null}

              {view === "environment" &&
              selectedProject &&
              selectedEnvironment ? (
                <section>
                  <div className="mb-5">
                    <h1 className="font-heading text-2xl font-semibold tracking-tight">
                      {projectDisplayName(selectedProject)}
                    </h1>
                    {/* The team is worth naming only when the repository's
                        owner doesn't already say it. */}
                    {selectedTeam &&
                    !projectDisplayName(selectedProject).startsWith(
                      `${selectedTeam.name} /`,
                    ) ? (
                      <p className="mt-0.5 text-sm text-muted-foreground">
                        Team {selectedTeam.name}
                      </p>
                    ) : null}
                  </div>
                  <div className="mb-5 flex flex-wrap items-end gap-x-3 gap-y-2 border-b">
                    <Tabs
                      onValueChange={(nextId) => {
                        if (typeof nextId !== "string") return;
                        requestSelection({
                          teamId: selectedTeam?.id ?? null,
                          projectId: selectedProject.id,
                          environmentId: nextId,
                          view: "environment",
                        });
                      }}
                      value={selectedEnvironment.id}
                    >
                      <TabsList
                        aria-label="Environments"
                        className="-mb-px h-auto gap-0 p-0"
                        variant="line"
                      >
                        {selectedProject.environments.map((environment) => (
                          <TabsTrigger
                            className="h-10 flex-none rounded-none px-3 after:bg-primary group-data-horizontal/tabs:after:bottom-0"
                            key={environment.id}
                            value={environment.id}
                          >
                            {environment.label}
                          </TabsTrigger>
                        ))}
                      </TabsList>
                    </Tabs>
                    <div className="mb-1.5 flex items-center gap-1">
                      {newEnvironmentControl(selectedProject)}
                    </div>
                    <div className="mb-1.5 ml-auto flex items-center gap-2">
                      {lifecycleError?.resource === "environment" ? (
                        <p
                          role="alert"
                          className="text-xs font-medium text-destructive"
                        >
                          {lifecycleError.message}
                        </p>
                      ) : null}
                      {canAdminister ? (
                        <LifecycleDialog
                          lifecycle={environmentLifecycle}
                          onConfirm={() =>
                            void persistEnvironmentLifecycle(
                              environmentLifecycle === "ACTIVE"
                                ? "archive"
                                : "restore",
                            )
                          }
                          resource="Environment"
                        />
                      ) : null}
                    </div>
                  </div>
                  {rotationOwed ? (
                    <Alert
                      className="mb-6 border-amber-300/30 bg-amber-300/5"
                      data-testid="rotation-owed"
                    >
                      <KeyRound aria-hidden="true" className="text-amber-300" />
                      <AlertTitle>
                        {rotationOwedCause(rotationOwed)} since{" "}
                        {shortDate(rotationOwed.since)}
                      </AlertTitle>
                      <AlertDescription className="space-y-3">
                        <p>
                          They may still hold this project's key. Rotate it by
                          running this in the project's repository, so new
                          values use a key they never had. Then change any
                          secrets they could already read. Publishing keeps
                          working meanwhile.
                        </p>
                        <CopyableCommand
                          data-testid="rotation-owed-command"
                          value={PROJECT_ROTATE_COMMAND}
                        />
                      </AlertDescription>
                    </Alert>
                  ) : null}
                </section>
              ) : null}

              {view === "environment" &&
              selectedProject &&
              !selectedEnvironment ? (
                <section>
                  <div className="mb-5">
                    <p className="text-sm text-muted-foreground">
                      {selectedTeam?.name}
                    </p>
                    <h1 className="font-heading text-3xl font-semibold tracking-tight">
                      {projectDisplayName(selectedProject)}
                    </h1>
                  </div>
                  <Card data-testid="no-environments-empty">
                    <CardHeader>
                      <CardTitle>No environments yet</CardTitle>
                      <CardDescription>
                        A project starts without an environment. Run{" "}
                        <InlineCommand value="dotrelay init" /> in this
                        repository to create its first environment
                        {canAdminister ? ", or create one here" : ""}.
                      </CardDescription>
                      {canAdminister ? (
                        <CardAction>
                          {newEnvironmentControl(selectedProject)}
                        </CardAction>
                      ) : null}
                    </CardHeader>
                  </Card>
                </section>
              ) : null}

              {view === "team" ? (
                !sessionActive ? (
                  signInRequired
                ) : !selectedTeam ? (
                  noTeamsEmpty
                ) : (
                  <section className="mx-auto max-w-4xl" id="administration">
                    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                      <div>
                        <h1 className="font-heading text-2xl font-semibold tracking-tight">
                          Members of {selectedTeam?.name ?? "this team"}
                        </h1>
                        <p className="mt-1 max-w-2xl text-muted-foreground">
                          Everyone here can see the team values in all of the
                          team&apos;s projects. {roleDisclosure[effectiveRole]}
                        </p>
                      </div>
                      {displayBoundary.source === "fixture" ||
                      preview === "admin" ? (
                        <div className="flex items-center gap-2">
                          <Label htmlFor="preview-role">Preview role</Label>
                          <select
                            aria-label="Preview role"
                            className="h-9 rounded-lg border border-input bg-input/30 px-3 text-sm"
                            id="preview-role"
                            onChange={(event) =>
                              setRole(event.target.value as MembershipRole)
                            }
                            value={role}
                          >
                            <option value="OWNER">Owner</option>
                            <option value="ADMIN">Admin</option>
                            <option value="MEMBER">Member</option>
                          </select>
                        </div>
                      ) : null}
                    </div>
                    {removedNotice &&
                    removedNotice.teamId === selectedTeam?.id ? (
                      <MemberRemovedNotice
                        label={removedNotice.label}
                        onDismiss={() => setRemovedNotice(null)}
                      />
                    ) : null}
                    <ConfirmFingerprintDialog
                      onCancel={() => setFingerprintTarget(null)}
                      onConfirm={(target) =>
                        void trustMemberKey(target.userId, target.membershipId)
                      }
                      target={fingerprintTarget}
                    />
                    <RemoveMemberDialog
                      onCancel={() => setRemovalTarget(null)}
                      onConfirm={(target) => void removeMember(target)}
                      target={removalTarget}
                      teamName={selectedTeam?.name ?? "this team"}
                    />
                    <CancelInvitationDialog
                      onCancel={() => setCancelInvitationTarget(null)}
                      onConfirm={(target) => void cancelInvitation(target)}
                      target={cancelInvitationTarget}
                    />
                    <RoleChangeDialog
                      onCancel={() => setRoleChangeTarget(null)}
                      onConfirm={(target) => {
                        setRoleChangeTarget(null);
                        void changeMemberRole(target.membershipId, target.to);
                      }}
                      target={roleChangeTarget}
                    />
                    <Card data-testid="members-card">
                      <CardHeader>
                        <CardTitle>Members and invites</CardTitle>
                        <CardDescription>
                          {canAdminister
                            ? "Invite people by their GitHub username. Invites expire after seven days."
                            : "Only owners and admins can invite people. Ask one of them to add someone."}
                        </CardDescription>
                        {canAdminister ? (
                          <CardAction>
                            <Button
                              data-testid="invite-member"
                              onClick={openInvitationDialog}
                            >
                              <Users aria-hidden="true" /> Invite member
                            </Button>
                          </CardAction>
                        ) : null}
                      </CardHeader>
                      <CardContent>
                        {!apiOrigin ? (
                          <Alert className="bg-card/60">
                            <AlertTitle>Team data unavailable</AlertTitle>
                            <AlertDescription>
                              This deployment doesn't expose a team service, so
                              the member list can't be loaded.
                            </AlertDescription>
                          </Alert>
                        ) : membershipError ? (
                          <Alert className="border-destructive/30 bg-destructive/10">
                            <AlertTitle>Couldn't load team members</AlertTitle>
                            <AlertDescription>
                              {membershipError}
                            </AlertDescription>
                            <AlertAction>
                              <Button
                                data-testid="retry-members"
                                size="sm"
                                type="button"
                                variant="outline"
                                onClick={refreshTeamAdministration}
                              >
                                Try again
                              </Button>
                            </AlertAction>
                          </Alert>
                        ) : membershipState === null ? (
                          <p className="py-6 text-center text-sm text-muted-foreground">
                            Loading members…
                          </p>
                        ) : (
                          <Table>
                            <TableHeader>
                              <TableRow>
                                <TableHead>User</TableHead>
                                {canAdminister ? (
                                  <TableHead>Role</TableHead>
                                ) : null}
                                <TableHead>Status</TableHead>
                                {canAdminister ? (
                                  <TableHead>Actions</TableHead>
                                ) : null}
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {membershipState.memberships.map((member) => {
                                const label = memberLabel(member);
                                const isSelf =
                                  member.userId ===
                                  displayBoundary.session.userId;
                                const canManageRow =
                                  member.lifecycle !== "REMOVED" &&
                                  !isSelf &&
                                  (effectiveRole === "OWNER" ||
                                    member.role === "MEMBER");
                                return (
                                  <TableRow
                                    key={member.membershipId}
                                    data-testid={`member-row-${member.membershipId}`}
                                  >
                                    <TableCell className="min-w-56 whitespace-normal">
                                      <div className="font-medium">
                                        {label}
                                        {isSelf ? (
                                          <span className="font-normal text-muted-foreground">
                                            {" "}
                                            (you)
                                          </span>
                                        ) : null}
                                      </div>
                                      {member.githubLogin && !member.deleted ? (
                                        <div className="text-xs text-muted-foreground">
                                          @{member.githubLogin}
                                        </div>
                                      ) : null}
                                      <MemberAccountTrust
                                        trust={
                                          // A removed member gets nothing
                                          // from this Team any more, so
                                          // there is nothing to confirm.
                                          member.lifecycle === "REMOVED"
                                            ? undefined
                                            : memberTrust.get(member.userId)
                                        }
                                        self={isSelf}
                                        onTrust={() =>
                                          requestMemberTrust(
                                            member.userId,
                                            member.membershipId,
                                            label,
                                          )
                                        }
                                      />
                                    </TableCell>
                                    {canAdminister ? (
                                      <TableCell>
                                        {roleLabel(member.role)}
                                      </TableCell>
                                    ) : null}
                                    <TableCell>
                                      {member.lifecycle === "ACTIVE" ? (
                                        <Badge variant="outline">Active</Badge>
                                      ) : member.lifecycle === "REMOVED" ? (
                                        <Badge variant="secondary">
                                          Removed
                                        </Badge>
                                      ) : canAdminister ? (
                                        <div className="flex max-w-56 flex-col gap-1">
                                          <Badge
                                            className="border-amber-300/25 text-amber-200"
                                            variant="outline"
                                          >
                                            Action needed: share project keys
                                          </Badge>
                                          <p className="text-xs whitespace-normal text-muted-foreground">
                                            They joined but can't read any
                                            values yet. Use Share project keys
                                            while this browser is set up and
                                            unlocked.
                                          </p>
                                        </div>
                                      ) : (
                                        <Badge
                                          className="border-amber-300/25 text-amber-200"
                                          variant="outline"
                                        >
                                          Waiting for encryption keys
                                        </Badge>
                                      )}
                                    </TableCell>
                                    {canAdminister ? (
                                      <TableCell>
                                        {canManageRow ? (
                                          <div className="flex flex-col gap-2">
                                            <Button
                                              aria-label={`Share project keys with ${label}`}
                                              size="sm"
                                              variant={
                                                member.lifecycle ===
                                                "PENDING_KEY_GRANT"
                                                  ? "default"
                                                  : "outline"
                                              }
                                              disabled={
                                                memberMutation !== null ||
                                                !browserDeviceId
                                              }
                                              onClick={() =>
                                                void provisionMember(
                                                  member.membershipId,
                                                )
                                              }
                                            >
                                              {memberMutation?.kind ===
                                                "provision" &&
                                              memberMutation.membershipId ===
                                                member.membershipId
                                                ? "Sharing keys…"
                                                : "Share project keys"}
                                            </Button>
                                          </div>
                                        ) : null}
                                        {member.lifecycle === "ACTIVE" &&
                                        canManageRow ? (
                                          <div className="mt-2 flex items-center gap-2">
                                            {effectiveRole === "OWNER" ? (
                                              <select
                                                aria-label={`Role for ${label}`}
                                                className="h-8 rounded-lg border border-input bg-input/30 px-2 text-sm"
                                                disabled={
                                                  memberMutation !== null
                                                }
                                                value={member.role ?? "MEMBER"}
                                                onChange={(event) => {
                                                  const to = event.target
                                                    .value as MembershipRole;
                                                  const from =
                                                    member.role ?? "MEMBER";
                                                  if (to === from) return;
                                                  setRoleChangeTarget({
                                                    membershipId:
                                                      member.membershipId,
                                                    label,
                                                    from,
                                                    to,
                                                  });
                                                }}
                                              >
                                                <option value="OWNER">
                                                  Owner
                                                </option>
                                                <option value="ADMIN">
                                                  Admin
                                                </option>
                                                <option value="MEMBER">
                                                  Member
                                                </option>
                                              </select>
                                            ) : null}
                                            <Button
                                              aria-label={`Remove member ${label}`}
                                              size="sm"
                                              variant="outline"
                                              disabled={memberMutation !== null}
                                              onClick={() =>
                                                setRemovalTarget({
                                                  membershipId:
                                                    member.membershipId,
                                                  label,
                                                })
                                              }
                                            >
                                              {memberMutation?.kind ===
                                                "remove" &&
                                              memberMutation.membershipId ===
                                                member.membershipId
                                                ? "Removing…"
                                                : "Remove member"}
                                            </Button>
                                          </div>
                                        ) : null}
                                        {memberMutationError?.membershipId ===
                                        member.membershipId ? (
                                          <p
                                            className="mt-2 text-xs text-destructive"
                                            role="alert"
                                          >
                                            {memberMutationError.message}
                                          </p>
                                        ) : null}
                                      </TableCell>
                                    ) : null}
                                  </TableRow>
                                );
                              })}
                              {membershipState.invitations.map((invitation) => (
                                <TableRow
                                  data-testid={`invitation-row-${invitation.invitationId}`}
                                  key={invitation.invitationId}
                                >
                                  <TableCell>
                                    <div className="font-medium">
                                      {invitationLabel(invitation)}
                                    </div>
                                    <div className="text-xs text-muted-foreground">
                                      Hasn&apos;t accepted yet
                                    </div>
                                  </TableCell>
                                  {canAdminister ? (
                                    <TableCell>Member</TableCell>
                                  ) : null}
                                  <TableCell>
                                    <Badge
                                      className="border-amber-300/25 text-amber-200"
                                      variant="outline"
                                    >
                                      Invited, expires{" "}
                                      {formatDate(invitation.expiresAt)}
                                    </Badge>
                                  </TableCell>
                                  {canAdminister ? (
                                    <TableCell>
                                      <Button
                                        aria-label={`Cancel invitation for ${invitationLabel(invitation)}`}
                                        disabled={
                                          cancellingInvitationId !== null
                                        }
                                        onClick={() =>
                                          setCancelInvitationTarget({
                                            invitationId:
                                              invitation.invitationId,
                                            label: invitationLabel(invitation),
                                          })
                                        }
                                        size="sm"
                                        variant="outline"
                                      >
                                        {cancellingInvitationId ===
                                        invitation.invitationId
                                          ? "Cancelling…"
                                          : "Cancel invitation"}
                                      </Button>
                                      {cancelInvitationError?.invitationId ===
                                      invitation.invitationId ? (
                                        <p
                                          className="mt-2 text-xs text-destructive"
                                          role="alert"
                                        >
                                          {cancelInvitationError.message}
                                        </p>
                                      ) : null}
                                    </TableCell>
                                  ) : null}
                                </TableRow>
                              ))}
                              {membershipState.memberships.length === 0 &&
                              membershipState.invitations.length === 0 ? (
                                <TableRow>
                                  <TableCell
                                    colSpan={canAdminister ? 4 : 2}
                                    className="text-muted-foreground"
                                  >
                                    No members yet.
                                  </TableCell>
                                </TableRow>
                              ) : null}
                            </TableBody>
                          </Table>
                        )}
                      </CardContent>
                    </Card>
                    {selectedProject && canAdminister ? (
                      <>
                        <h2 className="mt-10 font-heading text-lg font-semibold">
                          Project
                        </h2>
                        <p className="mt-1 text-sm text-muted-foreground">
                          Archiving a project frees its GitHub repository for
                          another project.
                        </p>
                        <Card className="mt-3" size="sm">
                          <CardContent className="flex items-center justify-between gap-4">
                            <span className="flex min-w-0 items-center gap-2.5">
                              <FolderGit2
                                aria-hidden="true"
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                              <span className="truncate font-medium">
                                {projectDisplayName(selectedProject)}
                              </span>
                              <Badge
                                data-testid="project-lifecycle"
                                variant={
                                  projectLifecycle === "ACTIVE"
                                    ? "default"
                                    : "secondary"
                                }
                              >
                                {projectLifecycle === "ACTIVE"
                                  ? "Active"
                                  : "Archived"}
                              </Badge>
                            </span>
                            <LifecycleDialog
                              lifecycle={projectLifecycle}
                              onConfirm={() =>
                                void persistProjectLifecycle(
                                  projectLifecycle === "ACTIVE"
                                    ? "archive"
                                    : "restore",
                                )
                              }
                              resource="Project"
                            />
                          </CardContent>
                        </Card>
                        {lifecycleError?.resource === "project" ? (
                          <p
                            role="alert"
                            className="mt-2 text-xs font-medium text-destructive"
                          >
                            {lifecycleError.message}
                          </p>
                        ) : null}
                      </>
                    ) : null}
                    {apiOrigin && selectedTeam?.id ? (
                      <TeamLifecycleCard
                        apiOrigin={apiOrigin}
                        deviceId={browserDeviceId}
                        onChanged={() => {
                          setView("projects");
                          reconnectNowRef.current?.();
                        }}
                        role={effectiveRole}
                        teamId={selectedTeam.id}
                        teamName={selectedTeam.name}
                      />
                    ) : null}
                  </section>
                )
              ) : null}

              {view === "devices" ||
              view === "recovery" ||
              view === "account" ? (
                <div className="mx-auto max-w-4xl space-y-12">
                  <section id="devices">
                    <h1 className="font-heading text-2xl font-semibold tracking-tight">
                      Devices and recovery
                    </h1>
                    <p className="mt-1 max-w-2xl text-muted-foreground">
                      A device is a browser, or a computer with the CLI. Each
                      one has its own keys and can decrypt your values.
                    </p>
                    {thisBrowserEnrolled ? (
                      <p
                        className="mt-4 flex items-center gap-2 text-sm text-primary"
                        role="status"
                      >
                        <Check aria-hidden="true" className="size-4" />
                        <span>This browser is set up</span>
                      </p>
                    ) : null}
                    <h2 className="mt-8 font-heading text-lg font-semibold">
                      Your devices
                    </h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                      To add a computer, install the CLI and run{" "}
                      <InlineCommand
                        data-testid="cli-setup-command"
                        value={cliCommand}
                      />{" "}
                      on it.
                    </p>
                    {enrolledDevices.length > 0 ? (
                      <ul
                        aria-label="Your devices"
                        className="mt-4 divide-y overflow-hidden rounded-xl border bg-card"
                      >
                        {enrolledDevices.map((device) => {
                          const deviceLabel =
                            device.name ??
                            (device.current ? "This browser" : "Device");
                          return (
                            <li
                              className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center"
                              data-testid={`enrolled-device-${device.id}`}
                              key={device.id}
                            >
                              <MonitorSmartphone
                                aria-hidden="true"
                                className="hidden size-4 shrink-0 text-muted-foreground sm:block"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-medium">
                                    {deviceLabel}
                                  </span>
                                  {device.current ? (
                                    <Badge
                                      className="border-primary/30 bg-primary/10 text-primary"
                                      variant="outline"
                                    >
                                      This browser
                                    </Badge>
                                  ) : null}
                                  {device.hasEpochGrant ? null : (
                                    <Badge
                                      className="border-amber-300/25 text-amber-200"
                                      variant="outline"
                                    >
                                      Waiting for project keys
                                    </Badge>
                                  )}
                                </div>
                                {device.clientSummary ? (
                                  // The client's own description already
                                  // names the OS when it has one ("Chrome
                                  // 126 on Windows 10/11"), so the row never
                                  // appends it a second time.
                                  <div className="text-xs text-muted-foreground">
                                    {device.clientSummary}
                                  </div>
                                ) : null}
                                {device.current && deviceRenameOpen ? (
                                  <div className="mt-2 flex max-w-sm flex-wrap items-center gap-2">
                                    <Input
                                      aria-label="Device name"
                                      className="h-8 min-w-0 flex-1"
                                      data-testid="device-rename-input"
                                      maxLength={64}
                                      value={deviceRenameValue}
                                      onChange={(event) =>
                                        setDeviceRenameValue(event.target.value)
                                      }
                                      onKeyDown={(event) => {
                                        if (event.key === "Enter")
                                          void renameCurrentDevice();
                                        if (event.key === "Escape")
                                          setDeviceRenameOpen(false);
                                      }}
                                    />
                                    <Button
                                      disabled={
                                        deviceRenameBusy ||
                                        deviceRenameValue.trim().length === 0
                                      }
                                      size="sm"
                                      type="button"
                                      data-testid="device-rename-save"
                                      onClick={() => void renameCurrentDevice()}
                                    >
                                      Save
                                    </Button>
                                    <Button
                                      disabled={deviceRenameBusy}
                                      size="sm"
                                      type="button"
                                      variant="ghost"
                                      onClick={() => {
                                        setDeviceRenameOpen(false);
                                        setDeviceRenameError(null);
                                      }}
                                    >
                                      Cancel
                                    </Button>
                                    {deviceRenameError ? (
                                      <p className="w-full text-xs text-destructive">
                                        {deviceRenameError}
                                      </p>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                {device.current && !deviceRenameOpen ? (
                                  <Button
                                    size="sm"
                                    type="button"
                                    variant="ghost"
                                    data-testid="device-rename-open"
                                    onClick={() => {
                                      setDeviceRenameValue(device.name ?? "");
                                      setDeviceRenameError(null);
                                      setDeviceRenameOpen(true);
                                    }}
                                  >
                                    Rename
                                  </Button>
                                ) : null}
                                <Button
                                  aria-label={`Revoke device ${
                                    device.name ??
                                    (device.current
                                      ? "This browser"
                                      : device.id)
                                  }`}
                                  className="text-destructive hover:text-destructive"
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    revokingDevice !== null ||
                                    !browserDeviceId ||
                                    protectedPreview
                                  }
                                  onClick={() =>
                                    setRevokeTarget({
                                      id: device.id,
                                      label:
                                        device.name ??
                                        (device.current
                                          ? "this browser"
                                          : "this device"),
                                    })
                                  }
                                >
                                  {revokingDevice === device.id
                                    ? "Revoking…"
                                    : "Revoke"}
                                </Button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                    {revokeDeviceError ? (
                      <p className="mt-2 text-sm text-destructive" role="alert">
                        {revokeDeviceError}
                      </p>
                    ) : null}
                    <RevokeDeviceDialog
                      onCancel={() => setRevokeTarget(null)}
                      onConfirm={(deviceId) => void revokeDevice(deviceId)}
                      target={revokeTarget}
                    />
                    <DeviceRevokedDialog
                      onContinue={() => window.location.assign("/sign-in")}
                      open={deviceRevoked}
                    />
                    {deviceSetupMessage ? (
                      <p className="mt-3 text-sm text-muted-foreground">
                        <CommandText text={deviceSetupMessage} />
                      </p>
                    ) : null}
                  </section>
                  {recoveryArea}
                  {!sessionActive ? (
                    signInRequired
                  ) : apiOrigin && displayBoundary.session.userId ? (
                    <AccountSettingsSection
                      apiOrigin={apiOrigin}
                      device={
                        browserDeviceId
                          ? {
                              deviceId: browserDeviceId,
                              signingKey: () =>
                                loadDeviceSigningKey(displayBoundary),
                            }
                          : undefined
                      }
                      onDeleted={() => {
                        // The deleted account's keys and Device are useless
                        // now, but another account may use this browser too.
                        forgetDeviceProofs();
                        void forgetDeletedAccount({
                          origin: displayBoundary.profile.origin,
                          serverProfileId:
                            displayBoundary.profile.serverProfileId ?? "",
                          userId: displayBoundary.session.userId ?? "",
                          deviceId: browserDeviceId,
                        }).finally(() => window.location.assign("/sign-in"));
                      }}
                      userId={displayBoundary.session.userId}
                    />
                  ) : null}
                </div>
              ) : null}

              <section
                aria-hidden={envVisible ? undefined : true}
                className={envVisible ? undefined : "hidden"}
              >
                {editorEntries.map((entry) => {
                  const entryKey = environmentContextKey(entry.identity);
                  const isCurrent =
                    selectedEntry !== null && entryKey === currentKey;
                  return (
                    <div
                      className={isCurrent ? undefined : "hidden"}
                      data-testid={
                        isCurrent
                          ? "editor-context-active"
                          : "editor-context-retained"
                      }
                      key={entryKey}
                    >
                      <EnvironmentEditor
                        active={envVisible && isCurrent}
                        available={
                          isCurrent
                            ? entry.available && !contextStale
                            : entry.available
                        }
                        contextIdentity={entry.identity}
                        environmentLabel={environmentLabelFor(entry.identity)}
                        loading={isCurrent && contextStale}
                        memberNames={
                          entry.identity.teamId === selectedTeam?.id
                            ? memberNames
                            : undefined
                        }
                        role={teamRoleFor(entry.identity.teamId)}
                        onDraftDirtyChange={(dirty, changedVariableNames) => {
                          draftStateRef.current.set(entryKey, {
                            dirty,
                            changedVariableNames,
                          });
                        }}
                        onSetupAction={handleSetupAction}
                        onOpenMembers={() => setView("team")}
                        protocolSession={entry.session ?? protocolSession}
                        setupAction={entry.setupAction}
                        setupBusy={isCurrent ? deviceSetupInProgress : false}
                        setupCommand={entry.setupCommand}
                        setupMessage={entry.setupMessage}
                      />
                    </div>
                  );
                })}
              </section>
            </>
          )}
        </main>
      </div>

      <Dialog
        onOpenChange={(open) => {
          if (!open) resetInvitationDialog();
          setInvitationOpen(open);
        }}
        open={invitationOpen}
      >
        <DialogContent data-testid="invitation-dialog">
          <DialogHeader>
            <DialogTitle>Invite a member</DialogTitle>
            <DialogDescription>
              Invite someone by their GitHub username. They&apos;ll see the
              invitation when they open DotRelay. It expires after seven days.
            </DialogDescription>
          </DialogHeader>
          {inviteError ? (
            <Alert className="border-destructive/30 bg-destructive/10">
              <AlertTitle>
                {inviteStep === "confirmed"
                  ? "Couldn't create the invitation"
                  : "Couldn't find that GitHub user"}
              </AlertTitle>
              <AlertDescription>{inviteError}</AlertDescription>
            </Alert>
          ) : null}
          {inviteStep === "form" ? (
            <>
              <div className="space-y-2">
                <Label htmlFor="github-login">GitHub username</Label>
                <Input
                  autoComplete="off"
                  disabled={inviteBusy}
                  id="github-login"
                  onChange={(event) => setInviteLogin(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      inviteLogin.trim() &&
                      !inviteBusy
                    ) {
                      event.preventDefault();
                      void resolveInvitation();
                    }
                  }}
                  placeholder="octocat"
                  spellCheck={false}
                  value={inviteLogin}
                />
                <p className="text-sm text-muted-foreground">
                  After they accept, you share the project keys with them from
                  this page so they can read values.
                </p>
              </div>
              <DialogFooter>
                <DialogClose render={<Button variant="outline" />}>
                  Cancel
                </DialogClose>
                <Button
                  data-testid="resolve-login"
                  disabled={!inviteLogin.trim() || inviteBusy}
                  onClick={() => void resolveInvitation()}
                >
                  {inviteBusy ? "Looking up…" : "Continue"}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <div className="rounded-lg border border-input bg-input/30 p-3">
                <div className="font-medium">@{inviteResolved?.login}</div>
                <div className="font-mono text-[10px] text-muted-foreground">
                  GitHub ID {inviteResolved?.githubUserId}
                </div>
                <div className="mt-1 text-sm text-muted-foreground">
                  Check this is the right person before you invite them.
                </div>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  disabled={inviteBusy}
                  onClick={() => {
                    setInviteStep("form");
                    setInviteResolved(null);
                    setInviteError(null);
                  }}
                >
                  Back
                </Button>
                <Button
                  data-testid="create-invitation"
                  disabled={inviteBusy}
                  onClick={() => void createInvitation()}
                >
                  {inviteBusy
                    ? "Inviting…"
                    : `Invite @${inviteResolved?.login ?? ""}`}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (open) return;
          const restore = promptRestoreRef.current;
          promptRestoreRef.current = null;
          setPendingSwitch(null);
          // Dismissing via the close control or Escape counts as staying, so
          // a prompt opened by Back/Forward returns to the entry left behind.
          if (restore) restoreHistoryEntry(restore);
        }}
        open={pendingSwitch !== null}
      >
        <DialogContent data-testid="switch-draft-prompt">
          <DialogHeader>
            <DialogTitle>
              {switchRebinding ? "Switch servers?" : "Keep unsaved changes?"}
            </DialogTitle>
            <DialogDescription>
              {pendingSwitch
                ? switchRebinding
                  ? `You have unsaved changes in ${
                      pendingSwitch.details.length === 1
                        ? pendingSwitch.details[0]
                        : `${pendingSwitch.details.length} environments in ${pendingSwitch.leavingLabel}`
                    }. Switching to ${pendingSwitch.targetLabel ?? "another server"} discards them and cancels any operations still in progress.`
                  : `You have unsaved changes in ${pendingSwitch.leavingLabel}${pendingSwitch.details.length > 0 ? ` (${pendingSwitch.details.join(", ")})` : ""}. Keep them to find the draft again when you return, or discard them. Discarding throws away those changes and cancels any operations still in progress for this environment.`
                : "You have unsaved changes in the current environment."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                const restore = promptRestoreRef.current;
                promptRestoreRef.current = null;
                setPendingSwitch(null);
                if (restore) restoreHistoryEntry(restore);
              }}
            >
              {switchRebinding ? "Stay" : "Cancel"}
            </Button>
            {!switchRebinding ? (
              <Button
                data-testid="switch-keep-draft"
                onClick={() => {
                  if (pendingSwitch)
                    applySelection(pendingSwitch.target, {
                      // A prompt opened by Back/Forward already sits on the
                      // target entry; pushing again would duplicate it.
                      push: pendingSwitch.restore === undefined,
                      discard: false,
                    });
                }}
              >
                Keep draft
              </Button>
            ) : null}
            <Button
              data-testid="switch-discard-draft"
              variant="destructive"
              onClick={() => {
                if (pendingSwitch)
                  applySelection(pendingSwitch.target, {
                    push: pendingSwitch.restore === undefined,
                    discard: true,
                  });
              }}
            >
              {switchRebinding ? "Discard and switch" : "Discard changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        onOpenChange={(open) => setReplacementDialogOpen(open)}
        open={replacementDialogOpen}
      >
        <DialogContent data-testid="replace-device-dialog" role="alertdialog">
          <DialogHeader>
            <DialogTitle>Replace this browser's device?</DialogTitle>
            <DialogDescription>
              This browser's stored keys can't restore the project's current
              keys. Replacing the Device creates a new set of keys on this
              machine and discards the stored keys for the current Device. The
              current Device stays active on the server.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button
              data-testid="replace-device-confirm"
              disabled={deviceSetupInProgress}
              onClick={() => {
                setReplacementDialogOpen(false);
                void provisionBrowserDevice();
              }}
            >
              {deviceSetupInProgress ? "Setting up…" : "Replace device"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <RecoveryCodeDialog
        key={recoveryCode ?? "closed"}
        busy={recoveryBusy}
        code={recoveryCode}
        error={recoveryError}
        note={recoveryCodeNote}
        onConfirm={confirmRecoveryCodeHandler}
        onDismiss={dismissRecoveryCodeHandler}
      />

      <RemovePasswordDialog
        busy={recoveryBusy}
        onConfirm={removeEncryptionPasswordHandler}
        onDialogOpen={setRemovePasswordDialogOpen}
        open={removePasswordDialogOpen}
      />

      <RemovePasskeyDialog
        busy={recoveryBusy}
        onConfirm={removePasskeyHandler}
        onDialogOpen={setRemovePasskeyDialogOpen}
        open={removePasskeyDialogOpen}
      />
    </div>
  );
};
