import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import {
  type ProtocolTransport,
  ProtocolTransportError,
} from "@dotrelay/client";

const RECORD = /^([0-9a-f-]{36})\.json$/i;

const directoryFor = (stateDirectory: string, deviceId: string): string =>
  `${stateDirectory}/uploads-${deviceId}`;

const recordPath = (
  stateDirectory: string,
  deviceId: string,
  operationId: string,
): string => `${directoryFor(stateDirectory, deviceId)}/${operationId}.json`;

/**
 * Notes each upload on disk while it runs. A killed command can't cancel its
 * own, and what it uploaded takes up the person's room on the server for a
 * day, so the next command cancels it from this note. A note that can't be
 * written never stops a publication.
 */
export const withUploadRecords = (
  transport: ProtocolTransport,
  stateDirectory: string,
): ProtocolTransport => {
  const forget = (deviceId: string, operationId: string): Promise<void> =>
    rm(recordPath(stateDirectory, deviceId, operationId), {
      force: true,
    }).catch(() => undefined);
  return Object.freeze({
    ...transport,
    begin: async (request) => {
      try {
        await mkdir(directoryFor(stateDirectory, request.deviceId), {
          recursive: true,
          mode: 0o700,
        });
        await writeFile(
          recordPath(stateDirectory, request.deviceId, request.operationId),
          JSON.stringify({ host: hostname(), pid: process.pid }),
          { mode: 0o600 },
        );
      } catch {
        // The server still removes an abandoned upload by itself.
      }
      return transport.begin(request);
    },
    finalize: async (request) => {
      const result = await transport.finalize(request);
      await forget(request.deviceId, request.operationId);
      return result;
    },
    cancel: async (request) => {
      await transport.cancel(request);
      await forget(request.deviceId, request.operationId);
    },
  } satisfies ProtocolTransport);
};

// Only a process on this computer that is certainly gone counts: another
// push may be using the upload right now.
const ownerIsGone = (record: string): boolean => {
  try {
    const { host, pid } = JSON.parse(record) as Record<string, unknown>;
    if (host !== hostname() || !Number.isSafeInteger(pid) || Number(pid) <= 0)
      return false;
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

/**
 * Cancels what this Device's killed commands left on the server. An upload
 * whose publication is still unconfirmed is left for recovery to settle.
 * Nothing here fails the command that follows.
 */
export const cancelKilledUploads = async (
  transport: ProtocolTransport,
  stateDirectory: string,
  deviceId: string,
): Promise<void> => {
  const list = (directory: string): Promise<string[]> =>
    readdir(directory).catch(() => []);
  const unconfirmed = new Set(
    await list(`${stateDirectory}/publications-${deviceId}`),
  );
  const directory = directoryFor(stateDirectory, deviceId);
  for (const name of await list(directory)) {
    const operationId = RECORD.exec(name)?.[1];
    if (!operationId || unconfirmed.has(name)) continue;
    const path = `${directory}/${name}`;
    if (!ownerIsGone(await readFile(path, "utf8").catch(() => ""))) continue;
    try {
      await transport.cancel({ operationId, deviceId });
    } catch (error) {
      // The server refuses to cancel an upload that is finished or gone.
      if (
        !(error instanceof ProtocolTransportError) ||
        ![404, 409].includes(error.problem.status)
      )
        continue;
    }
    await rm(path, { force: true }).catch(() => undefined);
  }
};
