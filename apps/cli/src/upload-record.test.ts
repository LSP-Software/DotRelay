import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import {
  type ProtocolTransport,
  ProtocolTransportError,
} from "@dotrelay/client";
import { createProblem } from "@dotrelay/contracts";
import { cancelKilledUploads } from "./upload-record";

const deviceId = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const deadPid = async (): Promise<number> => {
  const child = Bun.spawn([process.execPath, "--version"], {
    stdout: "ignore",
  });
  await child.exited;
  return child.pid;
};

const cleanUp = async (
  record: Readonly<Record<string, unknown>>,
  cancel: () => Promise<void> = async () => undefined,
  unconfirmed = false,
) => {
  const directory = await mkdtemp(`${tmpdir()}/dotrelay-uploads-`);
  directories.push(directory);
  const uploads = `${directory}/uploads-${deviceId}`;
  await Bun.write(`${uploads}/${operationId}.json`, JSON.stringify(record));
  if (unconfirmed)
    await Bun.write(
      `${directory}/publications-${deviceId}/${operationId}.json`,
      "{}",
    );
  let cancelled = 0;
  await cancelKilledUploads(
    {
      cancel: () => {
        cancelled += 1;
        return cancel();
      },
    } as unknown as ProtocolTransport,
    directory,
    deviceId,
  );
  return { cancelled, left: (await readdir(uploads)).length };
};

test("only an upload whose process is gone from this computer is cancelled", async () => {
  const pid = await deadPid();
  expect(await cleanUp({ host: hostname(), pid })).toEqual({
    cancelled: 1,
    left: 0,
  });
  expect(await cleanUp({ host: hostname(), pid: process.pid })).toEqual({
    cancelled: 0,
    left: 1,
  });
  expect(await cleanUp({ host: `other-${hostname()}`, pid })).toEqual({
    cancelled: 0,
    left: 1,
  });
});

test("an unconfirmed publication is left for recovery", async () => {
  expect(
    await cleanUp({ host: hostname(), pid: await deadPid() }, undefined, true),
  ).toEqual({ cancelled: 0, left: 1 });
});

test("a finished upload's note is dropped, and a lost connection keeps it", async () => {
  const record = { host: hostname(), pid: await deadPid() };
  const refuse = async () => {
    throw new ProtocolTransportError(createProblem("state_conflict"));
  };
  const offline = async () => {
    throw new TypeError("connection lost");
  };
  expect(await cleanUp(record, refuse)).toEqual({ cancelled: 1, left: 0 });
  expect(await cleanUp(record, offline)).toEqual({ cancelled: 1, left: 1 });
});
