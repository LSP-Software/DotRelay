import { describe, expect, test } from "bun:test";
import {
  createApiObservability,
  createConsoleDiagnosticSink,
  createInMemoryDiagnosticSink,
  createServerCorrelationId,
  endpointTemplateFor,
} from "./observability";

describe("API observability boundary", () => {
  test("writes only allowlisted diagnostic fields to the server log", () => {
    const lines: string[] = [];
    const diagnostics = createConsoleDiagnosticSink((line) => lines.push(line));
    const correlationId = createServerCorrelationId();

    diagnostics.emit({
      schemaVersion: 1,
      eventName: "api.request.completed",
      correlationId,
      durationMs: 12,
      outcome: "failure",
      problemCode: "service_unavailable",
    });

    expect(lines).toEqual([
      JSON.stringify({
        schemaVersion: 1,
        eventName: "api.request.completed",
        correlationId,
        durationMs: 12,
        outcome: "failure",
        problemCode: "service_unavailable",
      }),
    ]);
  });
  test("sanitizes direct sink input before retaining it", () => {
    const diagnostics = createInMemoryDiagnosticSink(() => 0);
    const event = {
      schemaVersion: 1,
      eventName: "api.request.completed",
      correlationId: createServerCorrelationId(),
      retryAfterSeconds: 5,
    } as const;
    diagnostics.emit(event);
    expect(diagnostics.records()).toEqual([
      expect.objectContaining({ retryAfterSeconds: 5 }),
    ]);

    diagnostics.emit({
      ...event,
      // @ts-expect-error adversarial fields are rejected at runtime
      secret: "plaintext",
    });
    diagnostics.emit({
      ...event,
      // @ts-expect-error event names are closed at the type boundary
      eventName: "api.request.unallowlisted",
    });
    diagnostics.emit({
      ...event,
      // @ts-expect-error cryptographic problem codes are closed at the type boundary
      problemCode: "invalid_crypto_object",
    });
    diagnostics.emit({
      ...event,
      // @ts-expect-error Correlation IDs are issued by the server factory
      correlationId: "00000000-0000-4000-8000-000000000042",
    });
    expect(diagnostics.records()).toHaveLength(1);
  });

  test("creates opaque Correlation IDs and maps paths to templates", () => {
    expect(createServerCorrelationId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(
      endpointTemplateFor(
        "/api/v1/operations/00000000-0000-4000-8000-000000000001/begin",
      ),
    ).toBe("/api/v1/operations/:operationId/begin");
    expect(endpointTemplateFor("/api/v1/unknown?secret=value")).toBeNull();
    expect(endpointTemplateFor("/health")).toBeNull();
    expect(endpointTemplateFor("/api/v1/capabilities")).toBeNull();
  });

  test("does not write Security Request Logs for anonymous probes", async () => {
    const writes: unknown[] = [];
    const observability = createApiObservability(
      {
        $executeRaw: async (...input: unknown[]) => {
          writes.push(input);
          return 1;
        },
      } as never,
      {
        diagnostics: createInMemoryDiagnosticSink(() => 0),
        resolveClientIp: () => "192.0.2.10",
      },
    );
    for (const path of ["/health", "/api/v1/capabilities"])
      observability.recordRequest({
        request: new Request(`https://relay.example${path}`),
        path,
        status: 200,
        correlationId: createServerCorrelationId(),
        durationMs: 1,
      });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writes).toHaveLength(0);
  });

  // A-7: anonymous requests write a bounded number of Security Request Log
  // rows, per address and overall; requests from signed-in sessions are all
  // recorded.
  test("bounds anonymous Security Request Log writes per address and overall", async () => {
    let time = Date.parse("2026-01-01T00:00:00.000Z");
    const writes: unknown[][] = [];
    const observability = createApiObservability(
      {
        $executeRaw: async (
          _strings: TemplateStringsArray,
          ...values: unknown[]
        ) => {
          writes.push(values);
          return 1;
        },
      } as never,
      {
        diagnostics: createInMemoryDiagnosticSink(() => time),
        now: () => new Date(time),
        resolveClientIp: (request) =>
          request.headers.get("X-Forwarded-For") ?? null,
        anonymousLogBudget: { perAddress: 5, total: 12, windowMs: 60_000 },
      },
    );
    const record = (address: string, authenticated: boolean) =>
      observability.recordRequest({
        request: new Request("https://relay.example/api/auth/get-session", {
          headers: { "X-Forwarded-For": address },
        }),
        path: "/api/auth/get-session",
        status: 401,
        correlationId: createServerCorrelationId(),
        durationMs: 1,
        authenticated,
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (let index = 0; index < 100; index += 1) record("192.0.2.10", false);
    await settle();
    expect(writes).toHaveLength(5);
    // Signed-in requests are budgeted by the per-User limiter instead.
    for (let index = 0; index < 20; index += 1) record("192.0.2.10", true);
    await settle();
    expect(writes).toHaveLength(25);
    // Many addresses together stop at the overall cap.
    for (let address = 1; address <= 50; address += 1)
      record(`198.51.100.${address}`, false);
    await settle();
    expect(writes).toHaveLength(32);
    // A new window starts a new budget.
    time += 60_001;
    for (let index = 0; index < 10; index += 1) record("192.0.2.10", false);
    await settle();
    expect(writes).toHaveLength(37);
  });

  test("retention cleanup expires staging and logs, reporting failures", async () => {
    const diagnostics = createInMemoryDiagnosticSink(() => 0);
    const calls: string[] = [];
    const transaction = {
      operation: {
        findMany: async () => {
          calls.push("operations");
          throw new Error("staging unavailable");
        },
      },
      securityRequestLog: {
        deleteMany: async () => {
          calls.push("security-logs");
          return { count: 3 };
        },
      },
      $executeRaw: async (query: TemplateStringsArray) => {
        if (!query.join("").includes("set_config")) calls.push("short-lived");
        return 0;
      },
    };
    const observability = createApiObservability(
      {
        $transaction: async (callback: (value: unknown) => unknown) =>
          callback(transaction),
        team: {
          findMany: async () => {
            calls.push("deleted-teams");
            return [];
          },
        },
      } as never,
      { diagnostics },
    );

    await expect(observability.runRetentionCleanup()).rejects.toThrow(
      "staging unavailable",
    );
    // Sessions, device codes, verifications, enrollments, invitations, then
    // Teams deleted long enough ago to purge.
    expect(calls).toEqual([
      "operations",
      "security-logs",
      ...Array.from({ length: 5 }, () => "short-lived"),
      "deleted-teams",
    ]);
    expect(diagnostics.records()).toEqual([
      expect.objectContaining({
        eventName: "api.staging.expiry_failed",
        outcome: "failure",
      }),
      expect.objectContaining({
        eventName: "api.retention.cleanup_completed",
        outcome: "failure",
      }),
    ]);
  });

  test("retention cleanup reports a failed short-lived record expiry", async () => {
    const diagnostics = createInMemoryDiagnosticSink(() => 0);
    const transaction = {
      operation: { findMany: async () => [] },
      stagedObject: { deleteMany: async () => ({ count: 0 }) },
      securityRequestLog: { deleteMany: async () => ({ count: 0 }) },
      $executeRaw: async (query: TemplateStringsArray) => {
        if (query.join("").includes("set_config")) return 1;
        throw new Error("auth tables unavailable");
      },
    };
    const observability = createApiObservability(
      {
        $transaction: async (callback: (value: unknown) => unknown) =>
          callback(transaction),
      } as never,
      { diagnostics },
    );
    await expect(observability.runRetentionCleanup()).rejects.toThrow(
      "auth tables unavailable",
    );
    expect(diagnostics.records()).toContainEqual(
      expect.objectContaining({
        eventName: "api.retention.expiry_failed",
        outcome: "failure",
      }),
    );
  });

  test("evicts diagnostic entries together with their retention timers", () => {
    const activeTimers = new Set<number>();
    let nextTimer = 0;
    const timer = {
      set: (callback: () => void, _delayMs: number) => {
        void callback;
        const timerId = ++nextTimer;
        activeTimers.add(timerId);
        return timerId as unknown as ReturnType<typeof setTimeout>;
      },
      clear: (timerId: ReturnType<typeof setTimeout>) => {
        activeTimers.delete(timerId as unknown as number);
      },
    };
    const diagnostics = createInMemoryDiagnosticSink(() => 0, timer);
    const correlationId = createServerCorrelationId();
    for (let index = 0; index <= 10_000; index += 1)
      diagnostics.emit({
        schemaVersion: 1,
        eventName: "api.request.completed",
        correlationId,
      });
    expect(diagnostics.records()).toHaveLength(10_000);
    expect(activeTimers.size).toBe(10_000);
  });

  test("emits bounded diagnostics and separately records approved request metadata", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const diagnostics = createInMemoryDiagnosticSink(() => now.getTime());
    const securityRows: unknown[] = [];
    const database = {
      $executeRaw: async (
        _strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        securityRows.push(values);
        return 1;
      },
      $transaction: async (callback: (database: unknown) => unknown) =>
        callback({
          $executeRaw: async () => 1,
          securityRequestLog: {
            deleteMany: async () => ({ count: 2 }),
          },
        }),
    } as never;
    const observability = createApiObservability(database, {
      diagnostics,
      now: () => now,
      sampleRate: 1,
      resolveClientIp: (request) =>
        request.headers.get("X-Forwarded-For")?.split(",", 1)[0]?.trim() ??
        null,
    });
    const correlationId = createServerCorrelationId();

    observability.recordRequest({
      request: new Request("https://relay.example/api/v1/session", {
        headers: {
          "X-Forwarded-For": "192.0.2.10",
          "Content-Length": "17",
        },
      }),
      path: "/api/v1/session",
      status: 401,
      correlationId,
      durationMs: 4.4,
      problemCode: "authentication_required",
      retryAfterSeconds: 60,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(diagnostics.records()).toEqual([
      expect.objectContaining({
        eventName: "api.request.completed",
        correlationId,
        durationMs: 4,
        outcome: "failure",
        problemCode: "authentication_required",
        retryAfterSeconds: 60,
      }),
    ]);
    expect(JSON.stringify(diagnostics.records())).not.toContain("192.0.2.10");
    expect(securityRows).toHaveLength(1);
    expect(securityRows[0]).toEqual([
      expect.any(String),
      "192.0.2.10",
      "/api/v1/session",
      401,
      17n,
      now,
      expect.any(Date),
    ]);
    await expect(observability.expireSecurityRequestLogs(now)).resolves.toBe(2);
  });

  test("always emits failures when successful requests are sampled out", () => {
    const diagnostics = createInMemoryDiagnosticSink(() => 0);
    const observability = createApiObservability({} as never, {
      diagnostics,
      random: () => 1,
      sampleRate: 0,
    });

    observability.recordRequest({
      request: new Request("https://relay.example/health"),
      path: "/health",
      status: 503,
      correlationId: createServerCorrelationId(),
      durationMs: 1,
    });

    expect(diagnostics.records()).toHaveLength(1);
    expect(diagnostics.records()[0]?.outcome).toBe("failure");
  });

  test("does not let a diagnostic or security sink failure affect requests", () => {
    const observability = createApiObservability({} as never, {
      diagnostics: {
        emit: () => {
          throw new Error("sink unavailable");
        },
      },
    });
    expect(() =>
      observability.recordRequest({
        request: new Request("https://relay.example/health"),
        path: "/health",
        status: 200,
        correlationId: createServerCorrelationId(),
        durationMs: 0,
      }),
    ).not.toThrow();
  });

  test("records security log write failures without exposing database errors", async () => {
    const diagnostics = createInMemoryDiagnosticSink(() => 0);
    const observability = createApiObservability(
      {
        $executeRaw: async () => {
          throw new Error("database password and SQL details");
        },
      } as never,
      {
        diagnostics,
        sampleRate: 0,
        resolveClientIp: () => "192.0.2.10",
      },
    );

    observability.recordRequest({
      request: new Request("https://relay.example/api/v1/session"),
      path: "/api/v1/session",
      status: 200,
      correlationId: createServerCorrelationId(),
      durationMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(diagnostics.records()).toEqual([
      expect.objectContaining({
        eventName: "api.security_request_log.write_failed",
        outcome: "failure",
      }),
    ]);
    expect(JSON.stringify(diagnostics.records())).not.toContain(
      "database password",
    );
  });

  test("records security log expiry failures and preserves the rejection", async () => {
    const diagnostics = createInMemoryDiagnosticSink(() => 0);
    const observability = createApiObservability(
      {
        $transaction: async () => {
          throw new Error("database password and SQL details");
        },
      } as never,
      { diagnostics },
    );

    await expect(observability.expireSecurityRequestLogs()).rejects.toThrow(
      "database password",
    );
    expect(diagnostics.records()).toEqual([
      expect.objectContaining({
        eventName: "api.security_request_log.expiry_failed",
        outcome: "failure",
      }),
    ]);
    expect(JSON.stringify(diagnostics.records())).not.toContain("SQL details");
  });

  test("keeps hosted and self-hosted request policy identical", async () => {
    const makeDatabase = () => {
      const rows: unknown[] = [];
      return {
        rows,
        database: {
          securityRequestLog: {
            create: async (input: unknown) => {
              rows.push(input);
              return input;
            },
          },
        } as never,
      };
    };
    const hosted = makeDatabase();
    const selfHosted = makeDatabase();
    const request = new Request("https://relay.example/api/v1/session", {
      headers: { "Content-Length": "8" },
    });
    const input = {
      request,
      path: "/api/v1/session",
      status: 401,
      correlationId: createServerCorrelationId(),
      durationMs: 2,
    } as const;
    const createPolicy = (database: never) =>
      createApiObservability(database, {
        sampleRate: 0,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
        resolveClientIp: () => "192.0.2.10",
      });
    createPolicy(hosted.database).recordRequest(input);
    createPolicy(selfHosted.database).recordRequest(input);
    await Promise.resolve();
    expect(hosted.rows).toEqual(selfHosted.rows);
  });
});
