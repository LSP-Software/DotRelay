import { parseGitHubAppDocument } from "@dotrelay/contracts";
import { isAlphaAdmissionResponse } from "@/lib/alpha-admission";
import {
  BROWSER_DEVICE_ID_HEADER,
  BROWSER_DEVICE_PROOF_HEADER,
  e2eWorkspaceBoundary,
  emptyWorkspaceBoundary,
  parsePeerDevices,
  parseRotationOwed,
  parseSigningTrustDevices,
  parseWorkspaceCatalog,
  isWorkspaceFixtureEnabled,
  resolveLiveApiOrigin,
  resolveWorkspaceProfileId,
  type WorkspaceBoundary,
  type WorkspaceProfileId,
  workspaceProfileCatalog,
} from "@/lib/workspace-boundary";

const isProfileId = (value: string | null): value is WorkspaceProfileId =>
  value === "hosted" || value === "self-hosted";

// The service refused the Device proof the browser sent (ADR 0020). The
// browser must get a new proof, so this never turns into a session view.
const DEVICE_PROOF_REFUSED = "device_proof_required";

// Older servers and servers without GITHUB_APP_SLUG answer 404: no link.
const fetchGitHubAppInstallUrl = async (
  apiOrigin: string,
): Promise<string | undefined> => {
  try {
    // A stalled lookup must not hold up the workspace; it only adds a link.
    const response = await fetch(`${apiOrigin}/api/v1/github-app`, {
      cache: "no-store",
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return undefined;
    return parseGitHubAppDocument(await response.json()).installUrl;
  } catch {
    return undefined;
  }
};

const fetchLiveBoundary = async (
  profileId: WorkspaceProfileId,
  request: Request,
  apiOrigin: string | undefined,
): Promise<WorkspaceBoundary | typeof DEVICE_PROOF_REFUSED> => {
  if (!apiOrigin) return emptyWorkspaceBoundary(profileId);
  const profile = workspaceProfileCatalog[profileId];
  const cookie = request.headers.get("cookie");
  const deviceId = request.headers.get(BROWSER_DEVICE_ID_HEADER);
  const deviceProof = request.headers.get(BROWSER_DEVICE_PROOF_HEADER);
  const apiHeaders = {
    ...(cookie ? { cookie } : {}),
    ...(deviceId ? { [BROWSER_DEVICE_ID_HEADER]: deviceId } : {}),
    ...(deviceProof ? { [BROWSER_DEVICE_PROOF_HEADER]: deviceProof } : {}),
  };
  const sessionResponse = await fetch(`${apiOrigin}/api/v1/session`, {
    headers: apiHeaders,
    cache: "no-store",
  }).catch(() => undefined);
  if (!sessionResponse)
    return emptyWorkspaceBoundary(profileId, { origin: apiOrigin });
  // Signed in, but outside the alpha list: an answer, not an outage, so the
  // shell moves to the private alpha page instead of retrying.
  if (await isAlphaAdmissionResponse(sessionResponse))
    return emptyWorkspaceBoundary(profileId, {
      origin: apiOrigin,
      connection: "online",
      session: { active: false, alphaAdmissionRequired: true },
    });
  // A 5xx from identity lookup is an unavailable service, not proof that
  // the browser signed out. Keep the retry state instead of a sign-in loop.
  if (!sessionResponse.ok && sessionResponse.status !== 401)
    return emptyWorkspaceBoundary(profileId, { origin: apiOrigin });
  const sessionActive = sessionResponse.ok;
  const sessionBody = sessionActive
    ? ((await sessionResponse.json().catch(() => undefined)) as
        | {
            user?: { id?: string; name?: string; image?: unknown };
          }
        | undefined)
    : undefined;
  const session: WorkspaceBoundary["session"] = {
    active: sessionActive,
    ...(sessionBody?.user?.name ? { displayName: sessionBody.user.name } : {}),
    ...(sessionBody?.user?.id ? { userId: sessionBody.user.id } : {}),
    ...(typeof sessionBody?.user?.image === "string" && sessionBody.user.image
      ? { image: sessionBody.user.image }
      : {}),
  };
  const [capabilitiesResponse, githubAppInstallUrl] = await Promise.all([
    fetch(`${apiOrigin}/api/v1/capabilities`, {
      cache: "no-store",
    }).catch(() => undefined),
    sessionActive ? fetchGitHubAppInstallUrl(apiOrigin) : undefined,
  ]);
  const capabilities = capabilitiesResponse?.ok
    ? ((await capabilitiesResponse.json().catch(() => undefined)) as
        | {
            serverProfileId?: unknown;
          }
        | undefined)
    : undefined;
  const profileWithServerProfile: WorkspaceBoundary["profile"] = {
    id: profileId,
    ...profile,
    origin: apiOrigin,
    ...(typeof capabilities?.serverProfileId === "string"
      ? { serverProfileId: capabilities.serverProfileId }
      : {}),
    ...(githubAppInstallUrl ? { githubAppInstallUrl } : {}),
  };
  const environmentId = new URL(request.url).searchParams.get("environment");
  const workspaceUrl = new URL(`${apiOrigin}/api/v1/workspace/boundary`);
  if (environmentId)
    workspaceUrl.searchParams.set("environment", environmentId);
  const workspaceResponse = await fetch(workspaceUrl, {
    headers: apiHeaders,
    cache: "no-store",
  }).catch(() => undefined);
  if (deviceProof && workspaceResponse?.status === 401) {
    const problem = (await workspaceResponse
      .clone()
      .json()
      .catch(() => undefined)) as { code?: unknown } | undefined;
    if (problem?.code === DEVICE_PROOF_REFUSED) return DEVICE_PROOF_REFUSED;
  }
  // A busy or unavailable service hasn't said that the browser has no Device.
  // Reporting it as online would offer to set up a browser that already is.
  if (workspaceResponse?.status === 429 || workspaceResponse?.status === 503)
    return {
      ...emptyWorkspaceBoundary(profileId, { origin: apiOrigin, session }),
      profile: profileWithServerProfile,
    };
  const workspaceBody = workspaceResponse?.ok
    ? ((await workspaceResponse.json().catch(() => undefined)) as
        | {
            environment?: {
              headRevision?: unknown;
              id?: unknown;
              label?: unknown;
              projectId?: unknown;
              teamId?: unknown;
              headHash?: unknown;
              projectEpoch?: unknown;
              rotationOwed?: unknown;
            };
            device?: {
              id?: unknown;
              active?: unknown;
              label?: unknown;
              name?: unknown;
              clientKind?: unknown;
              osName?: unknown;
              clientSummary?: unknown;
              encryptionPublicKey?: unknown;
              signingPublicKey?: unknown;
            };
            grantsReady?: unknown;
            epochCurrent?: unknown;
            rotationRequired?: unknown;
            catalog?: unknown;
            signingTrustKeys?: unknown;
            signingTrustDevices?: unknown;
            epochGrant?: unknown;
            accountKeyEnvelope?: unknown;
            userValueKeyEnvelope?: unknown;
            epochKeyLinks?: unknown;
            accountRosters?: unknown;
            peerDevices?: unknown;
          }
        | undefined)
    : undefined;
  if (!workspaceBody) {
    return {
      ...emptyWorkspaceBoundary(profileId, {
        origin: apiOrigin,
        session,
        connection: "online",
      }),
      profile: profileWithServerProfile,
    };
  }
  const headRevision =
    typeof workspaceBody.environment?.headRevision === "string"
      ? workspaceBody.environment.headRevision
      : "unknown";
  const deviceActive = workspaceBody.device?.active === true;
  return {
    source: "live",
    connection: "online",
    catalog: parseWorkspaceCatalog(workspaceBody.catalog),
    environment: {
      headRevision,
      ...(typeof workspaceBody.environment?.id === "string"
        ? { id: workspaceBody.environment.id }
        : {}),
      ...(typeof workspaceBody.environment?.label === "string"
        ? { label: workspaceBody.environment.label }
        : {}),
      ...(typeof workspaceBody.environment?.projectId === "string"
        ? { projectId: workspaceBody.environment.projectId }
        : {}),
      ...(typeof workspaceBody.environment?.teamId === "string"
        ? { teamId: workspaceBody.environment.teamId }
        : {}),
      ...(typeof workspaceBody.environment?.headHash === "string" ||
      workspaceBody.environment?.headHash === null
        ? { headHash: workspaceBody.environment.headHash }
        : {}),
      ...(typeof workspaceBody.environment?.projectEpoch === "string"
        ? { projectEpoch: workspaceBody.environment.projectEpoch }
        : {}),
      rotationOwed: parseRotationOwed(workspaceBody.environment?.rotationOwed),
    },
    session,
    profile: profileWithServerProfile,
    device: {
      active: deviceActive,
      label:
        typeof workspaceBody.device?.label === "string"
          ? workspaceBody.device.label
          : "No active Device",
      ...(typeof workspaceBody.device?.id === "string"
        ? { id: workspaceBody.device.id }
        : {}),
      ...(typeof workspaceBody.device?.name === "string"
        ? { name: workspaceBody.device.name }
        : {}),
      ...(typeof workspaceBody.device?.clientKind === "string"
        ? { clientKind: workspaceBody.device.clientKind }
        : {}),
      ...(typeof workspaceBody.device?.osName === "string"
        ? { osName: workspaceBody.device.osName }
        : {}),
      ...(typeof workspaceBody.device?.clientSummary === "string"
        ? { clientSummary: workspaceBody.device.clientSummary }
        : {}),
      ...(typeof workspaceBody.device?.encryptionPublicKey === "string"
        ? { encryptionPublicKey: workspaceBody.device.encryptionPublicKey }
        : {}),
      ...(typeof workspaceBody.device?.signingPublicKey === "string"
        ? { signingPublicKey: workspaceBody.device.signingPublicKey }
        : {}),
    },
    grantsReady: workspaceBody.grantsReady === true,
    epochCurrent: workspaceBody.epochCurrent === true,
    rotationRequired: workspaceBody.rotationRequired === true,
    ...(Array.isArray(workspaceBody.signingTrustKeys)
      ? {
          signingTrustKeys: workspaceBody.signingTrustKeys.filter(
            (key): key is string => typeof key === "string",
          ),
        }
      : {}),
    signingTrustDevices: parseSigningTrustDevices(
      workspaceBody.signingTrustDevices,
    ),
    ...(typeof workspaceBody.epochGrant === "string"
      ? { epochGrant: workspaceBody.epochGrant }
      : {}),
    ...(typeof workspaceBody.accountKeyEnvelope === "string"
      ? { accountKeyEnvelope: workspaceBody.accountKeyEnvelope }
      : {}),
    ...(typeof workspaceBody.userValueKeyEnvelope === "string"
      ? { userValueKeyEnvelope: workspaceBody.userValueKeyEnvelope }
      : {}),
    ...(workspaceBody.accountRosters !== null &&
    typeof workspaceBody.accountRosters === "object" &&
    !Array.isArray(workspaceBody.accountRosters)
      ? {
          accountRosters: Object.fromEntries(
            Object.entries(workspaceBody.accountRosters).filter(
              (entry): entry is [string, string | null] =>
                typeof entry[1] === "string" || entry[1] === null,
            ),
          ),
        }
      : {}),
    ...(Array.isArray(workspaceBody.epochKeyLinks)
      ? {
          epochKeyLinks: workspaceBody.epochKeyLinks.filter(
            (link): link is string => typeof link === "string",
          ),
        }
      : {}),
    peerDevices: parsePeerDevices(workspaceBody.peerDevices),
    crypto: { available: true },
  };
};

export const GET = async (request: Request) => {
  const url = new URL(request.url);
  // A live deployment is bound to the Server Profile behind it, so the
  // request's profile parameter is honored only by the development fixture.
  const deploymentProfileId = resolveWorkspaceProfileId();
  const profileParam = url.searchParams.get("profile");
  const fixture = isWorkspaceFixtureEnabled();
  const profileId = fixture
    ? isProfileId(profileParam)
      ? profileParam
      : deploymentProfileId
    : deploymentProfileId;
  const apiOrigin = resolveLiveApiOrigin();
  const environmentParam = url.searchParams.get("environment");
  const deviceId = request.headers.get(BROWSER_DEVICE_ID_HEADER);
  const boundary = fixture
    ? e2eWorkspaceBoundary(profileId, {
        ...(environmentParam ? { environmentId: environmentParam } : {}),
        ...(deviceId ? { deviceId } : {}),
      })
    : await fetchLiveBoundary(profileId, request, apiOrigin);
  if (boundary === DEVICE_PROOF_REFUSED)
    return Response.json(
      { code: DEVICE_PROOF_REFUSED },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  const localBoundary =
    boundary.source === "fixture" && apiOrigin
      ? {
          ...boundary,
          profile: { ...boundary.profile, origin: apiOrigin },
        }
      : boundary;
  return Response.json(localBoundary satisfies WorkspaceBoundary, {
    headers: { "Cache-Control": "no-store" },
  });
};
