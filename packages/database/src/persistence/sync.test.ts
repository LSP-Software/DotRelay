import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { SyncRepository } from "./sync";

const environmentId = "00000000-0000-4000-8000-000000000001";
const parentId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const childId = "11111111-1111-4111-8111-111111111111";
const laterId = "22222222-2222-4222-8222-222222222222";
const revision = (id: string, parentId: string | null, digest: number) => ({
  id,
  parentId,
  environmentId,
  parentHash: parentId ? new Uint8Array(48).fill(digest - 1) : null,
  acceptedAt: new Date("2026-10-30T12:00:00.000Z"),
  protocolObjectId: id,
  protocolObject: {
    digest: new Uint8Array(48).fill(digest),
    canonicalBytes: new Uint8Array([digest]),
  },
  manifestDescriptor: null,
  commitments: [],
  projectEpoch: 1n,
  mutation: parentId ? "MANIFEST_UPDATE" : "GENESIS",
  authoredAtMs: 1n,
  rollbackTargetId: null,
});
const fixture = () => {
  const rows = [revision(parentId, null, 1), revision(childId, parentId, 2)];
  const environment = {
    id: environmentId,
    projectId: "project",
    label: "development",
    lifecycle: "ACTIVE",
    currentHeadId: childId,
    currentHead: { protocolObject: rows[1]!.protocolObject },
    project: { currentEpoch: 1n, lifecycle: "ACTIVE", teamId: "team" },
  };
  let beforePage: (() => void) | undefined;
  const calls = { chain: 0, revision: 0 };
  const sizes = { objects: 1n, bytes: 1n };
  const database = {
    $queryRaw: async (
      strings: TemplateStringsArray,
      ..._values: unknown[]
    ): Promise<unknown[]> => {
      if (strings.join("").includes("octet_length"))
        return rows.map(({ id }) => ({
          id,
          objects: sizes.objects,
          bytes: sizes.bytes,
        }));
      calls.chain += 1;
      return rows.map(({ id, parentId, environmentId }) => ({
        id,
        parentId,
        environmentId,
      }));
    },
    device: { findFirst: async () => ({ id: "device" }) },
    membership: {
      findFirst: async () => ({ lifecycle: "ACTIVE", role: "OWNER" }),
      findUnique: async () => ({ lifecycle: "ACTIVE", role: "OWNER" }),
    },
    environment: {
      findFirst: async () => environment,
      findUnique: async () => ({ ...environment }),
    },
    revision: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        calls.revision += 1;
        return rows.find((row) => row.id === where.id) ?? null;
      },
      findMany: async ({ where }: { where: { id?: { in: string[] } } }) => {
        beforePage?.();
        // Deliberately return rows in UUID order, never parent order.
        return rows
          .filter((row) => !where.id || where.id.in.includes(row.id))
          .sort((a, b) => a.id.localeCompare(b.id));
      },
    },
  };
  const input = {
    actorUserId: "user",
    actorDeviceId: "device",
    environmentId,
    trustedRevisionId: environmentId,
    trustedRevisionHash: new Uint8Array(48),
    limit: 1,
  };
  return {
    rows,
    calls,
    sizes,
    environment,
    database,
    input,
    beforePage: (callback: () => void) => {
      beforePage = callback;
    },
  };
};

describe("sync parent-chain pagination", () => {
  test("paginates tied timestamps in parent order and resumes from the trusted parent", async () => {
    const { database, input, rows } = fixture();
    const repository = new SyncRepository();
    const first = await repository.synchronize(database as never, input);
    expect(first.revisions.map((row) => row.id)).toEqual([parentId]);
    expect(first.nextCursor?.revisionId).toBe(parentId);
    const second = await repository.synchronize(database as never, {
      ...input,
      cursorRevisionId: parentId,
      cursorRevisionHash: rows[0]!.protocolObject.digest,
    });
    expect(second.revisions.map((row) => row.id)).toEqual([childId]);
    expect(second.nextCursor).toBeNull();
    const resumed = await repository.synchronize(database as never, {
      ...input,
      trustedRevisionId: parentId,
      trustedRevisionHash: rows[0]!.protocolObject.digest,
    });
    expect(resumed.revisions.map((row) => row.id)).toEqual([childId]);
  });

  test("bounds the returned chain to the captured head during a concurrent publication", async () => {
    const { database, input, rows, environment, beforePage } = fixture();
    beforePage(() => {
      rows.push(revision(laterId, childId, 3));
      environment.currentHeadId = laterId;
      environment.currentHead = { protocolObject: rows[2]!.protocolObject };
    });
    const page = await new SyncRepository().synchronize(database as never, {
      ...input,
      limit: 16,
    });
    expect(page.currentHeadId).toBe(childId);
    expect(page.revisions.map((row) => row.id)).toEqual([parentId, childId]);
    expect(page.nextCursor).toBeNull();
  });

  test("ends a page before it exceeds the object or byte limit", async () => {
    const { database, input, sizes } = fixture();
    const synchronize = async () => {
      const page = await new SyncRepository().synchronize(database as never, {
        ...input,
        limit: 256,
      });
      return {
        ids: page.revisions.map((row) => row.id),
        next: page.nextCursor?.revisionId ?? null,
      };
    };
    const both = { ids: [parentId, childId], next: null };
    const first = { ids: [parentId], next: parentId };
    sizes.objects = 127n;
    expect(await synchronize()).toEqual(both);
    sizes.objects = 128n;
    expect(await synchronize()).toEqual(first);
    // One Revision at the staging quota is still sent, on its own.
    sizes.objects = 256n;
    expect(await synchronize()).toEqual(first);
    sizes.objects = 1n;
    sizes.bytes = 8n * 1024n * 1024n;
    expect(await synchronize()).toEqual(both);
    sizes.bytes += 1n;
    expect(await synchronize()).toEqual(first);
  });

  test("rejects a cursor beyond the advertised head and a broken parent chain", async () => {
    const { database, input, rows } = fixture();
    rows.push(revision(laterId, childId, 3));
    await expect(
      new SyncRepository().synchronize(database as never, {
        ...input,
        cursorRevisionId: laterId,
        cursorRevisionHash: rows[2]!.protocolObject.digest,
      }),
    ).rejects.toThrow("not on the advertised head's chain");
    rows.splice(0, 1);
    await expect(
      new SyncRepository().synchronize(database as never, input),
    ).rejects.toThrow("history is incomplete");
  });
  test("fetches a long chain in one cycle-safe recursive PostgreSQL query per page", async () => {
    const { database, input, rows, environment, calls } = fixture();
    for (let index = 0; index < 2048; index += 1) {
      rows.push(revision(crypto.randomUUID(), rows.at(-1)!.id, 3));
    }
    environment.currentHeadId = rows.at(-1)!.id;
    environment.currentHead = { protocolObject: rows.at(-1)!.protocolObject };
    const sql = new PGlite();
    try {
      await sql.exec(
        'CREATE TABLE revisions (id uuid PRIMARY KEY, "parentId" uuid, "environmentId" uuid)',
      );
      await sql.query(
        `INSERT INTO revisions SELECT * FROM json_to_recordset($1::json) AS links(id uuid, "parentId" uuid, "environmentId" uuid)`,
        [
          JSON.stringify(
            rows.map(({ id, parentId, environmentId }) => ({
              id,
              parentId,
              environmentId,
            })),
          ),
        ],
      );
      database.$queryRaw = async (strings, ...values) => {
        calls.chain += 1;
        const query = strings.reduce(
          (text, part, index) => text + (index ? `$${index}` : "") + part,
          "",
        );
        const result = await sql.query<{
          id: string;
          parentId: string | null;
          environmentId: string;
        }>(query, values);
        return result.rows;
      };
      const repository = new SyncRepository();
      const first = await repository.synchronize(database as never, input);
      expect(first.revisions.map((row) => row.id)).toEqual([parentId]);
      const second = await repository.synchronize(database as never, {
        ...input,
        cursorRevisionId: parentId,
        cursorRevisionHash: rows[0]!.protocolObject.digest,
      });
      expect(second.revisions.map((row) => row.id)).toEqual([childId]);
      expect(calls).toEqual({ chain: 2, revision: 1 });
      // A corrupt cycle must terminate in SQL and be refused by validation.
      await sql.query('UPDATE revisions SET "parentId" = $1 WHERE id = $2', [
        childId,
        parentId,
      ]);
      await expect(
        repository.synchronize(database as never, input),
      ).rejects.toThrow("history contains a cycle");
    } finally {
      await sql.close();
    }
  });
});
