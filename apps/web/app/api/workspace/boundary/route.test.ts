import { expect, test } from "bun:test";
import { GET } from "./route";

type BoundaryBody = {
  source?: unknown;
  connection?: unknown;
  catalog?: { readonly teams?: unknown; readonly projects?: unknown };
  session?: {
    readonly active?: unknown;
    readonly alphaAdmissionRequired?: unknown;
    readonly displayName?: unknown;
    readonly image?: unknown;
    readonly userId?: unknown;
  };
  profile?: {
    readonly id?: unknown;
    readonly origin?: unknown;
    readonly serverProfileId?: unknown;
    readonly githubAppInstallUrl?: unknown;
  };
  device?: { readonly active?: unknown };
};

const boundaryRequest = (profile = "hosted"): Request =>
  new Request(`http://web.local/api/workspace/boundary?profile=${profile}`);

const stubUpstream = (
  handler: (url: string) => Response | undefined,
): (() => void) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const response = handler(url);
    if (response === undefined) throw new TypeError("fetch failed");
    return response;
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
};

const withoutWorkspaceEnv = (): (() => void) => {
  const previous = {
    fixture: process.env.DOTRELAY_WORKSPACE_FIXTURE,
    nextPublic: process.env.NEXT_PUBLIC_DOTRELAY_API_ORIGIN,
    api: process.env.DOTRELAY_API_ORIGIN,
    profile: process.env.SERVER_PROFILE_ORIGIN,
    webProfile: process.env.NEXT_PUBLIC_DOTRELAY_WEB_PROFILE,
  };
  delete process.env.DOTRELAY_WORKSPACE_FIXTURE;
  delete process.env.NEXT_PUBLIC_DOTRELAY_API_ORIGIN;
  delete process.env.DOTRELAY_API_ORIGIN;
  delete process.env.SERVER_PROFILE_ORIGIN;
  delete process.env.NEXT_PUBLIC_DOTRELAY_WEB_PROFILE;
  return () => {
    if (previous.fixture === undefined)
      delete process.env.DOTRELAY_WORKSPACE_FIXTURE;
    else process.env.DOTRELAY_WORKSPACE_FIXTURE = previous.fixture;
    if (previous.nextPublic === undefined)
      delete process.env.NEXT_PUBLIC_DOTRELAY_API_ORIGIN;
    else process.env.NEXT_PUBLIC_DOTRELAY_API_ORIGIN = previous.nextPublic;
    if (previous.api === undefined) delete process.env.DOTRELAY_API_ORIGIN;
    else process.env.DOTRELAY_API_ORIGIN = previous.api;
    if (previous.profile === undefined)
      delete process.env.SERVER_PROFILE_ORIGIN;
    else process.env.SERVER_PROFILE_ORIGIN = previous.profile;
    if (previous.webProfile === undefined)
      delete process.env.NEXT_PUBLIC_DOTRELAY_WEB_PROFILE;
    else process.env.NEXT_PUBLIC_DOTRELAY_WEB_PROFILE = previous.webProfile;
  };
};

test("an unreachable API renders an honest offline boundary, not the e2e fixture", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const restoreFetch = stubUpstream(() => undefined);
  try {
    const response = await GET(boundaryRequest());
    expect(response.status).toBe(200);
    const body = (await response.json()) as BoundaryBody;
    expect(body.source).toBe("live");
    expect(body.connection).toBe("offline");
    expect(body.catalog).toEqual({ teams: [], projects: [] });
    expect(body.session).toEqual({ active: false });
    expect(body.session?.displayName).toBeUndefined();
    expect(body.device?.active).toBe(false);
    expect(body.profile?.origin).toBe("http://localhost:3001");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("a session service error is unavailable rather than signed out", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const restoreFetch = stubUpstream((url) =>
    url.includes("/api/v1/session")
      ? new Response("unavailable", { status: 503 })
      : undefined,
  );
  try {
    const response = await GET(boundaryRequest());
    const body = (await response.json()) as BoundaryBody;
    expect(body.connection).toBe("offline");
    expect(body.session).toEqual({ active: false });
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("a session outside the alpha list is an online answer, not an outage", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const requested: string[] = [];
  const restoreFetch = stubUpstream((url) => {
    requested.push(url);
    return url.includes("/api/v1/session")
      ? Response.json(
          { code: "alpha_admission_required", status: 403 },
          { status: 403 },
        )
      : undefined;
  });
  try {
    const response = await GET(boundaryRequest());
    const body = (await response.json()) as BoundaryBody;
    expect(body.connection).toBe("online");
    expect(body.session).toEqual({
      active: false,
      alphaAdmissionRequired: true,
    });
    expect(body.catalog).toEqual({ teams: [], projects: [] });
    // Nothing past the session check is asked for.
    expect(requested).toHaveLength(1);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("explicit dev fixture mode still serves the e2e boundary", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  process.env.DOTRELAY_WORKSPACE_FIXTURE = "1";
  try {
    const response = await GET(boundaryRequest());
    expect(response.status).toBe(200);
    const body = (await response.json()) as BoundaryBody;
    expect(body.source).toBe("fixture");
    expect(body.connection).toBe("online");
    expect(body.session?.displayName).toBe("Ari Stone");
  } finally {
    restoreEnv();
  }
});

test.each([429, 503])(
  "a workspace endpoint answering %d is unavailable, not a browser without a Device",
  async (status) => {
    const restoreEnv = withoutWorkspaceEnv();
    const restoreFetch = stubUpstream((url) => {
      if (url.includes("/api/v1/session"))
        return Response.json({ user: { id: "user-1", name: "Real Person" } });
      if (url.includes("/api/v1/capabilities"))
        return Response.json({ serverProfileId: "profile-1" });
      if (url.includes("/api/v1/workspace/boundary"))
        return new Response("busy", { status });
      return undefined;
    });
    try {
      const response = await GET(boundaryRequest());
      const body = (await response.json()) as BoundaryBody;
      expect(body.connection).toBe("offline");
      expect(body.session?.userId).toBe("user-1");
    } finally {
      restoreFetch();
      restoreEnv();
    }
  },
);

test("a failed workspace endpoint keeps a verified session but no resources", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const restoreFetch = stubUpstream((url) => {
    if (url.includes("/api/v1/session"))
      return Response.json({ user: { id: "user-1", name: "Real Person" } });
    if (url.includes("/api/v1/capabilities"))
      return Response.json({ serverProfileId: "profile-1" });
    if (url.includes("/api/v1/workspace/boundary"))
      return new Response("boom", { status: 500 });
    return undefined;
  });
  try {
    const response = await GET(boundaryRequest());
    const body = (await response.json()) as BoundaryBody;
    expect(body.source).toBe("live");
    expect(body.connection).toBe("online");
    expect(body.catalog).toEqual({ teams: [], projects: [] });
    expect(body.session?.active).toBe(true);
    expect(body.session?.displayName).toBe("Real Person");
    expect(body.session?.userId).toBe("user-1");
    expect(body.profile?.serverProfileId).toBe("profile-1");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test.each([
  "https://avatars.githubusercontent.com/u/123",
  null,
  undefined,
  "",
  123,
])(
  "passes through only a non-empty profile image string: %p",
  async (image) => {
    const restoreEnv = withoutWorkspaceEnv();
    const restoreFetch = stubUpstream((url) => {
      if (url.includes("/api/v1/session"))
        return Response.json({ user: { id: "user-1", name: "Ari", image } });
      if (url.includes("/api/v1/capabilities"))
        return Response.json({ serverProfileId: "profile-1" });
      if (url.includes("/api/v1/workspace/boundary")) return Response.json({});
      return undefined;
    });
    try {
      const response = await GET(boundaryRequest());
      const body = (await response.json()) as BoundaryBody;
      expect(body.session?.image).toBe(
        typeof image === "string" && image ? image : undefined,
      );
      expect(body.session?.active).toBe(true);
    } finally {
      restoreFetch();
      restoreEnv();
    }
  },
);

test.each([
  [
    Response.json({
      installUrl: "https://github.com/apps/dotrelay-dev/installations/new",
    }),
    "https://github.com/apps/dotrelay-dev/installations/new",
  ],
  [Response.json({ code: "resource_not_found" }, { status: 404 }), undefined],
  [
    Response.json({ installUrl: "https://evil.example/installations/new" }),
    undefined,
  ],
  [undefined, undefined],
])(
  "passes through only a valid GitHub App install link %#",
  async (githubApp, expected) => {
    const restoreEnv = withoutWorkspaceEnv();
    const restoreFetch = stubUpstream((url) => {
      if (url.includes("/api/v1/session"))
        return Response.json({ user: { id: "user-1", name: "Ari" } });
      if (url.includes("/api/v1/capabilities"))
        return Response.json({ serverProfileId: "profile-1" });
      if (url.includes("/api/v1/github-app")) return githubApp;
      if (url.includes("/api/v1/workspace/boundary")) return Response.json({});
      return undefined;
    });
    try {
      const response = await GET(boundaryRequest());
      const body = (await response.json()) as BoundaryBody;
      expect(body.profile?.githubAppInstallUrl).toBe(expected);
      expect(body.profile?.serverProfileId).toBe("profile-1");
    } finally {
      restoreFetch();
      restoreEnv();
    }
  },
);

test("a malformed workspace endpoint body is treated as unavailable", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const restoreFetch = stubUpstream((url) => {
    if (url.includes("/api/v1/session"))
      return Response.json({ user: { id: "user-1", name: "Real Person" } });
    if (url.includes("/api/v1/capabilities"))
      return Response.json({ serverProfileId: "profile-1" });
    if (url.includes("/api/v1/workspace/boundary"))
      return new Response("not-json", {
        headers: { "Content-Type": "application/json" },
        status: 200,
      });
    return undefined;
  });
  try {
    const response = await GET(boundaryRequest());
    const body = (await response.json()) as BoundaryBody;
    expect(body.connection).toBe("online");
    expect(body.catalog).toEqual({ teams: [], projects: [] });
    expect(body.session?.displayName).toBe("Real Person");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("a live deployment declaring hosted ignores a request for another profile", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  process.env.NEXT_PUBLIC_DOTRELAY_WEB_PROFILE = "hosted";
  const restoreFetch = stubUpstream(() => undefined);
  try {
    const response = await GET(boundaryRequest("self-hosted"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as BoundaryBody;
    expect(body.source).toBe("live");
    expect(body.profile?.id).toBe("hosted");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("an undeclared live deployment stays self-hosted despite the request", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const restoreFetch = stubUpstream(() => undefined);
  try {
    const response = await GET(boundaryRequest("hosted"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as BoundaryBody;
    expect(body.source).toBe("live");
    expect(body.profile?.id).toBe("self-hosted");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("the development fixture keeps honoring the profile parameter", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  process.env.DOTRELAY_WORKSPACE_FIXTURE = "1";
  try {
    const response = await GET(boundaryRequest("self-hosted"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as BoundaryBody;
    expect(body.source).toBe("fixture");
    expect(body.profile?.id).toBe("self-hosted");
  } finally {
    restoreEnv();
  }
});

test("Membership periods and an owed rotation reach the browser", async () => {
  const restoreEnv = withoutWorkspaceEnv();
  const restoreFetch = stubUpstream((url) => {
    if (url.includes("/api/v1/session"))
      return Response.json({ user: { id: "user-1", name: "Ari" } });
    if (url.includes("/api/v1/capabilities"))
      return Response.json({ serverProfileId: "profile-1" });
    if (url.includes("/api/v1/workspace/boundary"))
      return Response.json({
        environment: {
          headRevision: "rev-1",
          rotationOwed: {
            since: "2026-11-12T09:30:00.000Z",
            sinceEpoch: "3",
            membershipRemovals: 1,
            deviceRevocations: 0,
          },
        },
        signingTrustDevices: [
          {
            deviceId: "device-1",
            userId: "user-2",
            signingPublicKey: "aa",
            deviceActiveFromMs: 0,
            deviceActiveUntilMs: null,
            memberSinceMs: 500,
            memberUntilMs: null,
            membershipPeriods: [
              { sinceMs: 100, untilMs: 200 },
              { sinceMs: 500, untilMs: null },
            ],
          },
        ],
      });
    return undefined;
  });
  try {
    const response = await GET(boundaryRequest());
    const body = (await response.json()) as {
      environment?: { rotationOwed?: unknown };
      signingTrustDevices?: { membershipPeriods?: unknown }[];
    };
    expect(body.environment?.rotationOwed).toEqual({
      since: "2026-11-12T09:30:00.000Z",
      sinceEpoch: "3",
      membershipRemovals: 1,
      deviceRevocations: 0,
    });
    expect(body.signingTrustDevices?.[0]?.membershipPeriods).toEqual([
      { sinceMs: 100, untilMs: 200 },
      { sinceMs: 500, untilMs: null },
    ]);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});
