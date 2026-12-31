import type { ServerProfilePin } from "@dotrelay/contracts";
import type { CredentialStore } from "./credentials";
import { alphaAdmissionDetail, CliError } from "./errors";
import {
  defaultNetworkPolicy,
  fetchWithDeadline,
  fetchWithinBudget,
  NetworkAttemptError,
  type NetworkPolicy,
  networkFailureCliError,
  type RetryListener,
  type RetryReason,
  retryAfterMsFromResponse,
  retryDelay,
  transientResponseVerdict,
} from "./network";
import type { FetchFunction } from "./profile";

export const AUTH_CLIENT_ID = "dotrelay-cli" as const;
export const DEVICE_GRANT_TYPE =
  "urn:ietf:params:oauth:grant-type:device_code" as const;
const SESSION_SERVICE = "dotrelay-session";

export type DeviceAuthorization = Readonly<{
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly intervalSeconds: number;
  readonly expiresInSeconds: number;
}>;

export type DeviceLoginResult = Readonly<{
  readonly profile: ServerProfilePin;
  readonly userCode: string;
  readonly verificationUri: string;
}>;

export type LoginProgress =
  | Readonly<{
      readonly kind: "retry";
      /** One-based attempt or poll that could not complete. */
      readonly attempt: number;
      /** Present when the retry itself is bounded (a code-fetch budget). */
      readonly maxAttempts?: number;
      readonly reason: RetryReason;
      readonly nextDelayMs: number;
    }>
  | Readonly<{ readonly kind: "resumed" }>;

export type LoginOptions = Readonly<{
  readonly fetch?: FetchFunction;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly open?: (url: string) => Promise<void>;
  readonly noOpen?: boolean;
  readonly maxPolls?: number;
  readonly networkPolicy?: NetworkPolicy;
  readonly onAuthorization?: (
    authorization: DeviceAuthorization,
    verificationUrl: string,
  ) => Promise<void> | void;
  readonly onOpenFailed?: () => Promise<void> | void;
  readonly onProgress?: (progress: LoginProgress) => Promise<void> | void;
}>;

const sessionAccount = (profile: ServerProfilePin): string =>
  `v1:${encodeURIComponent(`${profile.origin}\0${profile.serverProfileId}`)}`;

export const createSessionStore = (credentials: CredentialStore) =>
  Object.freeze({
    get: async (profile: ServerProfilePin): Promise<string | null> => {
      const token = await credentials.get(
        SESSION_SERVICE,
        sessionAccount(profile),
      );
      return token ? new TextDecoder().decode(token).trimEnd() : null;
    },
    save: async (profile: ServerProfilePin, token: string): Promise<void> => {
      if (token.length === 0)
        throw new CliError(
          "authentication",
          "The server sent back an empty session. Run dotrelay login to try again.",
          {},
          "session_invalid",
        );
      await credentials.set(
        SESSION_SERVICE,
        sessionAccount(profile),
        new TextEncoder().encode(token),
      );
    },
    remove: async (profile: ServerProfilePin): Promise<void> => {
      await credentials.delete(SESSION_SERVICE, sessionAccount(profile));
    },
  });

const readObject = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new CliError(
      "authentication",
      "The server sent a sign-in response this CLI can't read. Run dotrelay login to try again.",
      {},
      "auth_response_invalid",
    );
  return value as Record<string, unknown>;
};

const stringField = (
  object: Record<string, unknown>,
  ...names: string[]
): string => {
  const value = names
    .map((name) => object[name])
    .find((candidate) => typeof candidate === "string");
  if (typeof value !== "string" || value.length === 0)
    throw new CliError(
      "authentication",
      "The server sent a sign-in response this CLI can't read. Run dotrelay login to try again.",
      {},
      "auth_response_invalid",
    );
  return value;
};

const numberField = (
  object: Record<string, unknown>,
  fallback: number,
  ...names: string[]
): number => {
  const value = names
    .map((name) => object[name])
    .find((candidate) => candidate !== undefined);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new CliError(
      "authentication",
      "The server sent a sign-in polling interval this CLI can't use. Run dotrelay login to try again.",
      {},
      "auth_response_invalid",
    );
  return value;
};

// Device authorization user codes are short codes a person reads off the
// terminal and types into a browser: letters and digits, optionally grouped
// with hyphens. Anything else (including terminal control sequences) is
// rejected rather than printed.
const USER_CODE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;

const userCodeField = (object: Record<string, unknown>): string => {
  const value = stringField(object, "user_code", "userCode");
  if (!USER_CODE.test(value))
    throw new CliError(
      "authentication",
      "The server sent a sign-in response this CLI can't read. Run dotrelay login to try again.",
      {},
      "auth_response_invalid",
    );
  return value;
};

const parseAuthorization = (value: unknown): DeviceAuthorization => {
  const object = readObject(value);
  return Object.freeze({
    deviceCode: stringField(object, "device_code", "deviceCode"),
    userCode: userCodeField(object),
    verificationUri: stringField(object, "verification_uri", "verificationUri"),
    ...(typeof object.verification_uri_complete === "string" ||
    typeof object.verificationUriComplete === "string"
      ? {
          verificationUriComplete: stringField(
            object,
            "verification_uri_complete",
            "verificationUriComplete",
          ),
        }
      : {}),
    intervalSeconds: numberField(object, 5, "interval", "intervalSeconds"),
    expiresInSeconds: numberField(
      object,
      600,
      "expires_in",
      "expiresInSeconds",
    ),
  });
};

const requireProfileUrl = (value: string, profile: ServerProfilePin): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliError(
      "authentication",
      "The server sent a sign-in link that isn't a valid URL. Run dotrelay login to try again.",
      {},
      "auth_response_invalid",
    );
  }
  if (url.origin !== profile.origin || url.username || url.password)
    throw new CliError(
      "authentication",
      "The server sent a sign-in link for a different site, so the CLI didn't show or open it. Check that this server profile points at the server you expect.",
      {},
      "auth_response_invalid",
    );
  return url;
};

const parseResponseBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    throw new CliError(
      "authentication",
      "The server's sign-in response wasn't valid JSON. Run dotrelay login to try again.",
      {},
      "auth_response_invalid",
    );
  }
};

// Obtaining the code is safe to repeat: a retry that the service answers
// starts a fresh authorization, and nothing is shown to the operator until
// one succeeds.
const requestDeviceCode = async (
  origin: string,
  fetcher: FetchFunction,
  policy: NetworkPolicy,
  onRetry: RetryListener,
): Promise<DeviceAuthorization> => {
  let response: Response;
  try {
    response = (
      await fetchWithinBudget(
        fetcher,
        `${origin}/api/auth/device/code`,
        {
          method: "POST",
          redirect: "error",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ client_id: AUTH_CLIENT_ID }),
        },
        {
          policy,
          retry: {
            verdict: (candidate) =>
              transientResponseVerdict(candidate, policy.now),
            onRetry,
          },
        },
      )
    ).response;
  } catch (error) {
    if (!(error instanceof NetworkAttemptError)) throw error;
    throw networkFailureCliError(
      error,
      `the server at ${origin}`,
      "device_authorization_unavailable",
    );
  }
  if (!response.ok)
    throw new CliError(
      "authentication",
      "The server couldn't start a sign-in. Run dotrelay login to try again.",
      {},
      "device_authorization_failed",
    );
  return parseAuthorization(await parseResponseBody(response));
};

export const loginWithDeviceAuthorization = async (
  profile: ServerProfilePin,
  sessions: ReturnType<typeof createSessionStore>,
  options: LoginOptions = {},
): Promise<DeviceLoginResult> => {
  const fetcher = options.fetch ?? fetch;
  const policy = options.networkPolicy ?? defaultNetworkPolicy;
  const emitProgress = async (progress: LoginProgress): Promise<void> => {
    if (options.onProgress) await options.onProgress(progress);
  };
  const reportRetry: RetryListener = (event) =>
    void emitProgress({
      kind: "retry",
      attempt: event.attempt,
      maxAttempts: policy.maxAttempts,
      reason: event.reason,
      nextDelayMs: event.nextDelayMs,
    });
  const authorization = await requestDeviceCode(
    profile.origin,
    fetcher,
    policy,
    reportRetry,
  );
  const verificationUri = requireProfileUrl(
    authorization.verificationUri,
    profile,
  );
  const verificationUrl = authorization.verificationUriComplete
    ? requireProfileUrl(
        authorization.verificationUriComplete,
        profile,
      ).toString()
    : (() => {
        verificationUri.searchParams.set("user_code", authorization.userCode);
        return verificationUri.toString();
      })();
  if (options.onAuthorization)
    await options.onAuthorization(authorization, verificationUrl);
  if (!options.noOpen && options.open) {
    let openSucceeded = true;
    try {
      await options.open(verificationUrl);
    } catch {
      openSucceeded = false;
    }
    if (!openSucceeded) {
      try {
        if (options.onOpenFailed) await options.onOpenFailed();
      } catch {
        // Surfacing the manual path must never abort the login.
      }
    }
  }
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const maxPolls =
    options.maxPolls ??
    Math.max(
      1,
      Math.ceil(authorization.expiresInSeconds / authorization.intervalSeconds),
    );
  // The code stays valid until its expiry; the loop is bounded in both poll
  // count and wall-clock time so it always ends.
  const expiresAtMs = policy.now() + authorization.expiresInSeconds * 1000;
  const deviceAuthorizationTimeout = (): CliError =>
    new CliError(
      "authentication",
      "Sign-in timed out before the code was approved in the browser. Run dotrelay login to get a new code.",
      {},
      "device_authorization_timeout",
    );
  let intervalSeconds = authorization.intervalSeconds;
  let poll = 0;
  let outage = false;
  for (;;) {
    if (poll >= maxPolls || policy.now() >= expiresAtMs)
      throw deviceAuthorizationTimeout();
    await sleep(intervalSeconds * 1000);
    poll += 1;
    if (policy.now() >= expiresAtMs) throw deviceAuthorizationTimeout();
    let response: Response;
    try {
      // A single deadline-bounded attempt: the loop itself carries the
      // retry guidance (slow-down, retry-after, outage backoff) while the
      // current code stays valid.
      const remainingMs = Math.max(1, expiresAtMs - policy.now());
      response = await fetchWithDeadline(
        fetcher,
        `${profile.origin}/api/auth/device/token`,
        {
          method: "POST",
          redirect: "error",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            client_id: AUTH_CLIENT_ID,
            device_code: authorization.deviceCode,
            grant_type: DEVICE_GRANT_TYPE,
          }),
        },
        {
          ...policy,
          requestDeadlineMs: Math.min(policy.requestDeadlineMs, remainingMs),
        },
      );
    } catch (error) {
      if (!(error instanceof NetworkAttemptError)) throw error;
      // A transient failure (offline or stalled) must not force a new code
      // while the current one is still valid: report it and keep polling.
      if (policy.now() >= expiresAtMs) throw deviceAuthorizationTimeout();
      outage = true;
      const nextDelayMs = Math.min(
        retryDelay(poll, policy),
        Math.max(0, expiresAtMs - policy.now()),
      );
      await emitProgress({
        kind: "retry",
        attempt: poll,
        reason: error.failure.kind,
        nextDelayMs,
      });
      if (nextDelayMs > 0) await sleep(nextDelayMs);
      continue;
    }
    // A rate limit or a 5xx answer asks to be retried; it does not reject
    // the code. The status checks run before body parsing so a proxy's
    // non-JSON 429 or an HTML 504 is still treated as transient.
    const waitTransientResponse = async (
      fallbackDelayMs: number,
    ): Promise<void> => {
      if (policy.now() >= expiresAtMs) throw deviceAuthorizationTimeout();
      const retryAfterMs = retryAfterMsFromResponse(response, policy.now);
      const nextDelayMs = Math.min(
        retryAfterMs ?? fallbackDelayMs,
        Math.max(0, expiresAtMs - policy.now()),
      );
      outage = true;
      await emitProgress({
        kind: "retry",
        attempt: poll,
        reason: "server",
        nextDelayMs,
      });
      if (nextDelayMs > 0) await sleep(nextDelayMs);
    };
    if (response.status === 429) {
      await waitTransientResponse((intervalSeconds + 5) * 1000);
      continue;
    }
    if (response.status >= 500) {
      await waitTransientResponse(retryDelay(poll, policy));
      continue;
    }
    const body = readObject(await parseResponseBody(response));
    if (response.ok) {
      const token = stringField(body, "access_token", "accessToken", "token");
      await sessions.save(profile, token);
      return Object.freeze({
        profile,
        userCode: authorization.userCode,
        verificationUri: verificationUrl,
      });
    }
    const error = typeof body.error === "string" ? body.error : "";
    if (error === "authorization_pending") {
      if (outage) {
        outage = false;
        await emitProgress({ kind: "resumed" });
      }
      continue;
    }
    if (error === "slow_down") {
      intervalSeconds += 5;
      if (outage) {
        outage = false;
        await emitProgress({ kind: "resumed" });
      }
      continue;
    }
    if (error === "expired_token")
      throw new CliError(
        "authentication",
        "The sign-in code expired. Run dotrelay login to get a new one.",
        {},
        "device_authorization_expired",
      );
    if (error === "access_denied")
      throw new CliError(
        "authentication",
        "The sign-in was denied in the browser. Run dotrelay login to try again.",
        {},
        "device_authorization_denied",
      );
    // The browser that opened the code is signed in with a GitHub account
    // outside the server's alpha list, so the code can never be allowed.
    if (body.code === "alpha_admission_required")
      throw new CliError(
        "authentication",
        alphaAdmissionDetail(profile.origin),
        {},
        "alpha_admission_required",
      );
    if (typeof body.code === "string" && body.code === "rate_limited") {
      await waitTransientResponse((intervalSeconds + 5) * 1000);
      continue;
    }
    throw new CliError(
      "authentication",
      "The server didn't approve the sign-in. Run dotrelay login to try again.",
      {},
      "device_authorization_failed",
    );
  }
};

export const verificationPageCommand = (
  platform: NodeJS.Platform,
  url: string,
): readonly string[] =>
  platform === "darwin"
    ? ["open", url]
    : platform === "win32"
      ? ["explorer.exe", url]
      : ["xdg-open", url];

export const browserOpenFailure = (detail: string): CliError =>
  new CliError("local-io", detail, {}, "browser_open_failed");

const BROWSER_OPEN_FAILED_DETAIL =
  "Couldn't open a browser. Open the link shown above yourself.";

export type VerificationPageProcess = Readonly<{
  readonly exited: Promise<number>;
}>;

export type VerificationPageSpawner = (
  command: readonly string[],
) => VerificationPageProcess;

const OPEN_GRACE_PERIOD_MS = 5000;

export const openVerificationPage = async (
  url: string,
  spawn: VerificationPageSpawner = (command) =>
    Bun.spawn([...command], { stdout: "ignore", stderr: "ignore" }),
  gracePeriodMs: number = OPEN_GRACE_PERIOD_MS,
  platform: NodeJS.Platform = process.platform,
): Promise<void> => {
  const command = verificationPageCommand(platform, url);
  let child: VerificationPageProcess;
  try {
    child = spawn(command);
  } catch {
    throw browserOpenFailure(BROWSER_OPEN_FAILED_DETAIL);
  }
  let grace: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitOutcome = child.exited
      .then((exitCode) => ({ kind: "exited" as const, exitCode }))
      .catch(() => ({ kind: "spawn-failed" as const }));
    const outcome = await Promise.race([
      exitOutcome,
      new Promise<Readonly<{ readonly kind: "grace-expired" }>>((resolve) => {
        grace = setTimeout(
          () => resolve({ kind: "grace-expired" }),
          gracePeriodMs,
        );
      }),
    ]);
    if (outcome.kind === "grace-expired") return;
    if (outcome.kind === "spawn-failed")
      throw browserOpenFailure(BROWSER_OPEN_FAILED_DETAIL);
    // explorer.exe exits with 1 after it has opened the page.
    if (outcome.exitCode !== 0 && platform !== "win32")
      throw browserOpenFailure(BROWSER_OPEN_FAILED_DETAIL);
  } finally {
    if (grace !== undefined) clearTimeout(grace);
  }
};

export type SessionRevocation = "revoked" | "already-ended" | "unreachable";

// Ends the bearer session on the Server Profile (Better Auth sign-out) so a
// copied token stops working too. Best effort: the caller deletes the local
// copy whatever this returns, and reports which of the two happened.
export const revokeServerSession = async (
  profile: ServerProfilePin,
  token: string,
  options: Readonly<{
    readonly fetch?: FetchFunction;
    readonly networkPolicy?: NetworkPolicy;
  }> = {},
): Promise<SessionRevocation> => {
  try {
    const response = await fetchWithDeadline(
      options.fetch ?? fetch,
      `${profile.origin}/api/auth/sign-out`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
      },
      options.networkPolicy ?? defaultNetworkPolicy,
    );
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return "revoked";
    // An expired or already revoked session is rejected as unauthenticated:
    // there is nothing left to end on the server.
    if (response.status === 401) return "already-ended";
    return "unreachable";
  } catch {
    return "unreachable";
  }
};
