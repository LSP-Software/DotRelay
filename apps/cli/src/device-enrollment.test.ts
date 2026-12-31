import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProblem, type ProblemCode } from "@dotrelay/contracts";
import type { CredentialStore } from "./credentials";
import { answerDeviceProofRoute } from "./device-proof-testing";
import { deviceMetadataPath, readDeviceId } from "./device-storage";
import { run } from "./index";
import type { NetworkPolicy } from "./network";
import type { FetchFunction } from "./profile";

const origin = "https://relay.example";
const serverProfileId = "00000000-0000-4000-8000-000000000042";
const pin = { origin, serverProfileId };
const ada = "22222222-2222-4222-8222-222222222222";
const grace = "33333333-3333-4333-8333-333333333333";

const instantPolicy: NetworkPolicy = {
  requestDeadlineMs: 10_000,
  maxAttempts: 1,
  retryBaseDelayMs: 1,
  retryMaxDelayMs: 2,
  sleep: async () => undefined,
  now: Date.now,
};

const problem = (code: ProblemCode): Response => {
  const body = createProblem(code);
  return Response.json(body, { status: body.status });
};

// A server with several accounts that keeps the rules the CLI depends on:
// bootstrap creates only an account's first active Device, and a Device
// counts only for the account it belongs to.
const createServer = () => {
  const devices = new Map<string, { userId: string; active: boolean }>();
  const wrappers = new Map<string, Array<Record<string, unknown>>>();
  const posts: string[] = [];
  let user = ada;
  let signingKey = "";
  let loseBootstrapReply = false;
  const fetch: FetchFunction = async (input, init) => {
    const request = new Request(input as never, init);
    const proof = await answerDeviceProofRoute(request.clone() as never);
    if (proof) return proof;
    const { pathname } = new URL(request.url);
    const body =
      request.method === "POST"
        ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
        : {};
    if (request.method === "POST") posts.push(pathname);
    if (pathname === "/api/auth/device/code")
      return Response.json({
        device_code: "device-code",
        user_code: "KITE-MOSS",
        verification_uri: `${origin}/device`,
        interval: 1,
        expires_in: 600,
      });
    if (pathname === "/api/auth/device/token")
      return Response.json({ access_token: "session-token" });
    if (pathname === "/api/v1/session")
      return Response.json({ authenticated: true, user: { id: user } });
    if (pathname === "/api/v1/account-keys/wrappers") {
      const own = wrappers.get(user) ?? [];
      if (request.method === "GET") return Response.json({ wrappers: own });
      wrappers.set(user, [
        ...own,
        {
          wrapperId: body.wrapperId,
          type: "recovery-code",
          object: body.object,
          creatorPublicKey: signingKey,
        },
      ]);
      return Response.json({ wrapperId: body.wrapperId, idempotent: false });
    }
    if (pathname === "/api/v1/devices/bootstrap") {
      if (
        !body.recovery &&
        [...devices.values()].some((d) => d.userId === user && d.active)
      )
        return problem("state_conflict");
      devices.set(String(body.deviceId), { userId: user, active: true });
      signingKey = String(body.ed25519PublicKey);
      if (loseBootstrapReply) {
        loseBootstrapReply = false;
        throw new TypeError("fetch failed");
      }
      return Response.json(
        { deviceId: body.deviceId, identityGeneration: 1, active: true },
        { status: 201 },
      );
    }
    if (pathname === "/api/v1/devices/enrollments") {
      devices.set(String(body.deviceId), { userId: user, active: false });
      return Response.json(
        { enrollmentId: body.enrollmentId },
        { status: 201 },
      );
    }
    if (/^\/api\/v1\/devices\/enrollments\/[^/]+\/complete$/.test(pathname))
      return Response.json(
        {
          deviceId: request.headers.get("X-DotRelay-Device-Id"),
          active: true,
          idempotent: false,
        },
        { status: 201 },
      );
    if (pathname === "/api/v1/workspace/boundary") {
      const id = request.headers.get("X-DotRelay-Device-Id");
      const device = id ? devices.get(id) : undefined;
      return Response.json({
        environment: { headRevision: "empty-environment" },
        session: { active: true, userId: user },
        device:
          device?.active && device.userId === user
            ? { active: true, label: "Active Device", id }
            : { active: false, label: "No active Device" },
      });
    }
    return problem("resource_not_found");
  };
  return {
    fetch,
    posts,
    signInAs: (next: string) => {
      user = next;
    },
    loseNextBootstrapReply: () => {
      loseBootstrapReply = true;
    },
    addDevice: (userId: string) =>
      devices.set(crypto.randomUUID(), { userId, active: true }),
    activate: (deviceId: string) =>
      devices.set(deviceId, { userId: user, active: true }),
  };
};

const createMachine = async (server: ReturnType<typeof createServer>) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "dotrelay-enroll-"));
  const profilePath = join(stateDirectory, "profiles.json");
  await Bun.write(
    profilePath,
    JSON.stringify({
      version: 1,
      selected: "relay",
      profiles: [{ name: "relay", origin, pin }],
    }),
  );
  const secrets = new Map<string, Uint8Array>();
  const key = (service: string, account: string) => `${service}\n${account}`;
  const credentials: CredentialStore = Object.freeze({
    get: async (service, account) => {
      const value = secrets.get(key(service, account));
      return value ? new Uint8Array(value) : null;
    },
    set: async (service, account, secret) => {
      secrets.set(key(service, account), new Uint8Array(secret));
    },
    delete: async (service, account) => {
      secrets.delete(key(service, account));
    },
  });
  return {
    run: async (...command: string[]) => {
      const result = await run([...command, "--no-input", "--json"], {
        profilePath,
        stateDirectory,
        credentials,
        fetch: server.fetch,
        networkPolicy: instantPolicy,
      });
      return {
        ...result,
        value: result.stdout
          ? (JSON.parse(result.stdout) as Record<string, unknown>)
          : {},
      };
    },
    recordedDevice: () => readDeviceId(deviceMetadataPath(stateDirectory, pin)),
    path: (name: string) => join(stateDirectory, name),
    // The keychain entries are gone, but the person is still signed in.
    loseDeviceKeys: () => {
      for (const name of secrets.keys())
        if (name.includes("device")) secrets.delete(name);
    },
    [Symbol.asyncDispose]: () =>
      rm(stateDirectory, { recursive: true, force: true }),
  };
};

describe.concurrent("enrolling this machine", () => {
  test("a lost bootstrap reply doesn't lock a new account out", async () => {
    const server = createServer();
    await using machine = await createMachine(server);
    server.loseNextBootstrapReply();
    expect((await machine.run("login")).exitCode).not.toBe(0);

    const second = await machine.run("login");
    expect(second.stderr).not.toContain('"ok":false');
    expect(second.exitCode).toBe(0);
    expect(second.value.recoveryCode).toBeString();
    expect(second.value.deviceId).toBe(await machine.recordedDevice());
  });

  test("a refused bootstrap keeps the Device that waits for approval", async () => {
    const server = createServer();
    server.addDevice(ada);
    await using machine = await createMachine(server);
    await machine.run("login");
    expect(await machine.recordedDevice()).toBeNull();
    const pending = await machine.run("device", "enroll");
    expect(pending.value.active).toBe(false);

    expect((await machine.run("login")).exitCode).not.toBe(0);
    expect(await machine.recordedDevice()).toBe(String(pending.value.deviceId));
  });

  test("device enroll leaves a working Device alone", async () => {
    const server = createServer();
    await using machine = await createMachine(server);
    const login = await machine.run("login");

    const enroll = await machine.run("device", "enroll");
    expect(enroll.exitCode).toBe(0);
    expect(enroll.value).toMatchObject({
      active: true,
      deviceId: login.value.deviceId,
    });
    const begin = await machine.run("device", "begin");
    expect(begin.exitCode).toBe(4);
    expect(begin.stderr).toContain("already an active device");
    expect(server.posts).not.toContain("/api/v1/devices/enrollments");
    expect(await machine.recordedDevice()).toBe(String(login.value.deviceId));
  });

  test("device begin asks for approval when the recorded keys are gone", async () => {
    const server = createServer();
    await using machine = await createMachine(server);
    const login = await machine.run("login");
    machine.loseDeviceKeys();
    const begun = await machine.run(
      "device",
      "begin",
      "--output",
      machine.path("request.json"),
    );
    expect(begun.stderr).not.toContain('"ok":false');
    expect(begun.exitCode).toBe(0);
    expect(begun.value.deviceId).not.toBe(login.value.deviceId);
  });

  test("signing back in to the first account finds its Device again", async () => {
    const server = createServer();
    await using machine = await createMachine(server);
    const first = await machine.run("login");
    server.signInAs(grace);
    const second = await machine.run("login");
    expect(second.value.deviceId).not.toBe(first.value.deviceId);

    server.signInAs(ada);
    const back = await machine.run("login");
    expect(back.exitCode).toBe(0);
    expect(back.value.deviceId).toBe(first.value.deviceId);
    expect(await machine.recordedDevice()).toBe(String(first.value.deviceId));
  });

  test("signing back in prefers the Device that holds the account key", async () => {
    const server = createServer();
    await using first = await createMachine(server);
    const login = await first.run("login");
    await using machine = await createMachine(server);
    await machine.run("login");
    // Approved requests leave Devices without the account key here. Files are
    // listed in no fixed order, so some are made before the Device that gets
    // the key and some after it.
    const requests: string[] = [];
    const request = async () => {
      const name = `request-${requests.length}.json`;
      const begun = await machine.run(
        "device",
        "begin",
        "--output",
        machine.path(name),
      );
      expect(begun.exitCode).toBe(0);
      requests.push(String(begun.value.deviceId));
    };
    await request();
    await request();
    const code = machine.path("code.txt");
    await writeFile(code, String(login.value.recoveryCode), { mode: 0o600 });
    const recovered = await machine.run(
      "device",
      "recover",
      "--recovery-code-file",
      code,
    );
    expect(recovered.exitCode).toBe(0);
    await rm(deviceMetadataPath(machine.path("."), pin));
    await request();
    await request();
    for (const deviceId of requests) server.activate(deviceId);

    server.signInAs(grace);
    await machine.run("login");
    server.signInAs(ada);
    await machine.run("login");
    expect(await machine.recordedDevice()).toBe(
      String(recovered.value.deviceId),
    );
  }, 30_000);

  test("an approved request completes after a newer one replaced it", async () => {
    const server = createServer();
    server.addDevice(ada);
    await using machine = await createMachine(server);
    await machine.run("login");
    const earlier = machine.path("earlier-request.json");
    const first = await machine.run("device", "enroll", "--output", earlier);
    await machine.run("device", "enroll");
    server.activate(String(first.value.deviceId));

    const complete = await machine.run("device", "complete", "--from", earlier);
    expect(complete.stderr).toBe("");
    expect(complete.exitCode).toBe(0);
    expect(await machine.recordedDevice()).toBe(String(first.value.deviceId));
  });

  test("an old request doesn't replace a Device recovered since", async () => {
    const server = createServer();
    await using first = await createMachine(server);
    const login = await first.run("login");
    await using machine = await createMachine(server);
    await machine.run("login");
    const request = machine.path("request.json");
    const begun = await machine.run("device", "enroll", "--output", request);
    const code = machine.path("code.txt");
    await writeFile(code, String(login.value.recoveryCode), { mode: 0o600 });
    const recovered = await machine.run(
      "device",
      "recover",
      "--recovery-code-file",
      code,
    );
    expect(recovered.exitCode).toBe(0);
    server.activate(String(begun.value.deviceId));

    const complete = await machine.run("device", "complete", "--from", request);
    expect(complete.exitCode).toBe(4);
    expect(complete.stderr).toContain("already works as another device");
    expect(await machine.recordedDevice()).toBe(
      String(recovered.value.deviceId),
    );
  });

  test("a machine that gets the account key joins the signed roster", async () => {
    const rosters = "/api/v1/account-keys/rosters";
    const server = createServer();
    await using first = await createMachine(server);
    const login = await first.run("login");
    expect(server.posts).toContain(rosters);

    server.posts.length = 0;
    await using second = await createMachine(server);
    await second.run("login");
    const code = second.path("code.txt");
    await writeFile(code, String(login.value.recoveryCode), { mode: 0o600 });
    const recovered = await second.run(
      "device",
      "recover",
      "--recovery-code-file",
      code,
    );
    expect(recovered.stderr).toBe("");
    expect(recovered.exitCode).toBe(0);
    expect(server.posts).toContain(rosters);
  });
});
