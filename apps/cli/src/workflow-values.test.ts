import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

// Runs a command through spawnChildProcess. It counts the SIGINTs it gets
// in the half second after the first one, then prints the count.
const writeScripts = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "dotrelay-run-"));
  directories.push(directory);
  const command = join(directory, "command.ts");
  await writeFile(
    command,
    `let count = 0;
process.on("SIGINT", () => {
  count += 1;
  if (count === 1)
    setTimeout(() => {
      console.log("interrupts=" + count);
      process.exit(3);
    }, 500);
});
setInterval(() => undefined, 1000);
console.log("ready");
`,
  );
  const runner = join(directory, "runner.ts");
  await writeFile(
    runner,
    `import { spawnChildProcess } from ${JSON.stringify(join(import.meta.dir, "workflow-values.ts"))};
process.exitCode = await spawnChildProcess(
  [process.execPath, ${JSON.stringify(command)}],
  process.env,
);
`,
  );
  return runner;
};

describe.skipIf(process.platform === "win32")("interrupting run", () => {
  test("Ctrl-C reaches the command once", async () => {
    const runner = await writeScripts();
    let output = "";
    let interrupted = false;
    const child = Bun.spawn([process.execPath, runner], {
      terminal: {
        data: (terminal, data) => {
          output += new TextDecoder().decode(data);
          if (interrupted || !output.includes("ready")) return;
          interrupted = true;
          terminal.write("\x03");
        },
      },
    });
    expect(await child.exited).toBe(3);
    expect(output).toContain("interrupts=1");
  }, 20_000);

  test("a SIGINT sent to dotrelay without a terminal is passed on", async () => {
    const runner = await writeScripts();
    const child = Bun.spawn([process.execPath, runner], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    let output = "";
    for await (const chunk of child.stdout) {
      output += new TextDecoder().decode(chunk);
      if (output.trim() === "ready") child.kill("SIGINT");
    }
    expect(await child.exited).toBe(3);
    expect(output).toContain("interrupts=1");
  }, 20_000);
});
