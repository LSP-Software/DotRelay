import { describe, expect, test } from "bun:test";
import { createProblem } from "@dotrelay/contracts";
import {
  AccountKeyWrapperNotActiveError,
  DeviceNotActiveError,
  EnvironmentNotActiveError,
  MembershipAwaitingKeysError,
  MembershipNotActiveError,
  ProjectNotActiveError,
  TeamNotActiveError,
} from "@dotrelay/database";
import { mapPersistenceError } from "./errors";

describe("mapPersistenceError not-active family", () => {
  test("device and membership not-active errors map to different codes", () => {
    const device = mapPersistenceError(new DeviceNotActiveError());
    const membership = mapPersistenceError(new MembershipNotActiveError());
    expect(device?.code).toBe("device_not_active");
    expect(membership?.code).toBe("membership_not_active");
    expect(device?.code).not.toBe(membership?.code);
  });

  test("a Membership waiting for keys has its own code", () => {
    expect(mapPersistenceError(new MembershipAwaitingKeysError())?.code).toBe(
      "membership_not_key_provisioned",
    );
  });

  test("device not-active variants all map to device_not_active", () => {
    expect(mapPersistenceError(new DeviceNotActiveError())?.code).toBe(
      "device_not_active",
    );
    expect(
      mapPersistenceError(
        new DeviceNotActiveError("actor device is not active"),
      )?.code,
    ).toBe("device_not_active");
    expect(
      mapPersistenceError(
        new DeviceNotActiveError("grant recipient device is not active"),
      )?.code,
    ).toBe("device_not_active");
    expect(
      mapPersistenceError(
        new DeviceNotActiveError("transfer recipient device is not active"),
      )?.code,
    ).toBe("device_not_active");
  });

  test("project, environment, and team not-active errors map to archived_resource", () => {
    expect(mapPersistenceError(new ProjectNotActiveError())?.code).toBe(
      "archived_resource",
    );
    expect(mapPersistenceError(new EnvironmentNotActiveError())?.code).toBe(
      "archived_resource",
    );
    expect(mapPersistenceError(new TeamNotActiveError())?.code).toBe(
      "archived_resource",
    );
  });

  test("account key wrapper not-active errors map to state_conflict", () => {
    expect(
      mapPersistenceError(new AccountKeyWrapperNotActiveError())?.code,
    ).toBe("state_conflict");
  });

  test("untyped not-active errors keep the generic fallback", () => {
    expect(mapPersistenceError(new Error("Device is not active"))?.code).toBe(
      "device_not_active",
    );
    expect(
      mapPersistenceError(new Error("the staging object is not active"))?.code,
    ).toBe("device_not_active");
  });
});

describe("membership_not_active problem contract", () => {
  test("carries HTTP 403 with a distinct title", () => {
    const problem = createProblem("membership_not_active");
    expect(problem.status).toBe(403);
    expect(problem.code).toBe("membership_not_active");
    expect(problem.title).toBe("Membership not active");
    expect(problem.title).not.toBe(createProblem("device_not_active").title);
  });
});

describe("mapPersistenceError transaction failures", () => {
  const transactionError = (message: string) =>
    Object.assign(new Error(`Transaction API error: ${message}`), {
      name: "PrismaClientKnownRequestError",
      code: "P2028",
    });

  test("a timed-out or lost database transaction is retryable", () => {
    for (const message of [
      "A query cannot be executed on an expired transaction. The timeout for this transaction was 10000 ms, however 12270 ms passed since the start of the transaction.",
      "Transaction not found. Transaction ID is invalid, refers to an old closed transaction Prisma doesn't have information about anymore, or was obtained before disconnecting.",
      "Unable to start a transaction in the given time.",
    ])
      expect(mapPersistenceError(transactionError(message))?.code).toBe(
        "service_unavailable",
      );
  });

  test("expired staging keeps its own code", () => {
    expect(
      mapPersistenceError(new Error("staged object has expired"))?.code,
    ).toBe("staging_expired");
  });
});
