import { constants } from "node:os";
import { isatty } from "node:tty";
import type { DecodedVariable } from "@dotrelay/client";
import type { ExportFormat, ParsedArguments } from "./args";
import { bar, GLYPHS } from "./components";
import { type DotenvEntry, serializeDotenv } from "./dotenv";
import { refuseProcessControlNames } from "./env-safety";
import { CliError, sanitizeCliLine } from "./errors";
import { assertSafeStdout } from "./output";
import {
  classifyPullValues,
  othersPrivateNote,
  pullVariableNames,
} from "./pull-values";
import type { WorkflowOptions } from "./workflow-core";
import { paint } from "./ui";
import { syncWorkflow } from "./workflow-session";

// `run`, `export`, and `list` read the Environment the same way `pull` does
// (a full verified sync, decrypted in memory), but never write a file.

type Synced = Awaited<ReturnType<typeof syncWorkflow>>;

// The Values to hand on, or a failure naming the Variables that stop it. A
// run or export with a Value missing would start a process (or print a
// configuration) that silently lacks it, so both fail before anything
// happens, like pull --no-input. Teammates' private Values aren't this User's
// to have, so they only get a note, which goes to `notes` and never stdout.
export const readableEntries = (
  variables: readonly DecodedVariable[],
  actorUserId: string | undefined,
  action: string,
  notes: Readonly<{ write: (text: string) => unknown }>,
): readonly DotenvEntry[] => {
  const groups = classifyPullValues(variables, actorUserId);
  if (groups.unreadable.length > 0) {
    const names = pullVariableNames(groups.unreadable);
    throw new CliError(
      "incomplete-export",
      `${names} can't be decrypted on this device, so nothing was ${action}. If the value belongs to another member, they need to set it in their own dotenv file. If this device is locked, run dotrelay device recover.`,
      {
        missingCount: groups.unreadable.length,
        variableNames: names.slice(0, 512),
      },
      "missing_values",
    );
  }
  if (groups.requiredMissing.length > 0) {
    const names = pullVariableNames(groups.requiredMissing);
    throw new CliError(
      "incomplete-export",
      `${names} are required but have no value, so nothing was ${action}. Add your values for them to a dotenv file, then run dotrelay push.`,
      {
        missingCount: groups.requiredMissing.length,
        variableNames: names.slice(0, 512),
      },
      "missing_values",
    );
  }
  const privateNote = othersPrivateNote(groups.othersPrivate);
  if (privateNote) notes.write(`${privateNote}\n`);
  return groups.present.map((variable) => ({
    name: variable.name,
    value: variable.value ?? "",
  }));
};

const completeEntries = (
  options: WorkflowOptions,
  synced: Synced,
  action: string,
): readonly DotenvEntry[] =>
  readableEntries(
    synced.variables,
    synced.workflow.publicationContext.actorUserId,
    action,
    options.terminal?.output ?? process.stderr,
  );

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

export const formatEntries = (
  entries: readonly DotenvEntry[],
  format: ExportFormat,
  allowedNames: readonly string[] = [],
): string => {
  // serializeDotenv validates names and duplicates for every format, so a
  // JSON or shell export can never carry a name a dotenv file would reject.
  const dotenv = serializeDotenv(entries);
  if (format === "dotenv") return dotenv;
  if (format === "json")
    return `${JSON.stringify(
      Object.fromEntries(entries.map(({ name, value }) => [name, value])),
      null,
      2,
    )}\n`;
  // Shell statements are evaluated, so a Variable that controls how the
  // shell or the programs it starts behave needs the user's explicit name.
  refuseProcessControlNames(
    entries.map(({ name }) => name),
    allowedNames,
    "printed",
  );
  return entries
    .map(({ name, value }) => `export ${name}=${shellQuote(value)}\n`)
    .join("");
};

export const exportEnvironment = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
): Promise<{ stdout: string }> => {
  // Refuse a terminal before anything is decrypted.
  assertSafeStdout({
    requested: true,
    terminal: options.stdoutIsTerminal,
    reveal: parsed.reveal,
  });
  const synced = await syncWorkflow(options, parsed);
  return {
    stdout: formatEntries(
      completeEntries(options, synced, "printed"),
      parsed.format ?? "dotenv",
      parsed.allowedEnvironmentNames,
    ),
  };
};

const valueState = (
  variable: DecodedVariable,
  actorUserId: string | undefined,
): "set" | "missing" | "unreadable" | "optional" => {
  const groups = classifyPullValues([variable], actorUserId);
  if (groups.present.length > 0) return "set";
  if (groups.unreadable.length > 0) return "unreadable";
  if (groups.requiredMissing.length > 0) return "missing";
  return "optional";
};

const stateLabel = {
  set: "value set",
  missing: "required, no value",
  unreadable: "can't be decrypted here",
  optional: "optional, no value",
} as const;

type ListedVariable = Readonly<{
  readonly name: string;
  readonly ownership: "shared" | "user-defined";
  readonly state: keyof typeof stateLabel;
}>;

// Names come from the Environment, which any Member can publish to, so
// control sequences are stripped before they reach the terminal.
export const renderVariableList = (
  variables: readonly ListedVariable[],
): string => {
  if (variables.length === 0)
    return "This environment has no variables yet. Add some with dotrelay push.\n";
  const names = variables.map((variable) => sanitizeCliLine(variable.name));
  const width = Math.max(4, ...names.map((name) => name.length));
  const lines = variables.map(
    (variable, index) =>
      `${bar()}  ${(names[index] ?? "").padEnd(width)}  ${(variable.ownership === "shared" ? "Team" : "Only me").padEnd(7)}  ${stateLabel[variable.state]}`,
  );
  return `${lines.join("\n")}\n${paint(GLYPHS.end, "ghost")}\n`;
};

export const listEnvironmentVariables = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
): Promise<Record<string, unknown>> => {
  const synced = await syncWorkflow(options, parsed);
  const actorUserId = synced.workflow.publicationContext.actorUserId;
  const variables = synced.variables
    .filter((variable) => !variable.tombstone)
    .map((variable) => ({
      name: variable.name,
      ownership:
        variable.ownership === "USER_DEFINED_VALUE"
          ? ("user-defined" as const)
          : ("shared" as const),
      required: variable.required,
      state: valueState(variable, actorUserId),
    }));
  return {
    environmentId: synced.page.environmentId,
    variables,
    ...(parsed.json
      ? {}
      : {
          stdout: renderVariableList(variables),
        }),
  };
};

export type ChildProcessRunner = (
  argv: readonly string[],
  environment: Readonly<Record<string, string>>,
) => Promise<number>;

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

// Starts the command with inherited stdio and the given environment. Signals
// this process receives are passed on so the command decides how to stop;
// the result is its exit code, or 128 + the signal number when a signal
// ended it, as a shell reports it. Ctrl-C is the exception: a terminal sends
// it to the command as well, and many commands take a second one as "stop
// without cleaning up".
export const spawnChildProcess: ChildProcessRunner = async (
  argv,
  environment,
) => {
  const inTerminal = [0, 1, 2].some((descriptor) => isatty(descriptor));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  // The handlers go in first: the command can be up, and signalled, before
  // spawn returns.
  const handlers = FORWARDED_SIGNALS.map((signal) => {
    const handler = () => {
      if (signal === "SIGINT" && inTerminal) return;
      child?.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  try {
    try {
      child = Bun.spawn([...argv], {
        env: { ...environment },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
    } catch {
      throw new CliError(
        "local-io",
        `couldn't start ${JSON.stringify((argv[0] ?? "").slice(0, 128))}. Check that the command exists and is executable.`,
        {},
        "command_start_failed",
      );
    }
    const exitCode = await child.exited;
    const signal = child.signalCode;
    if (signal) {
      const number =
        constants.signals[signal as keyof typeof constants.signals];
      return typeof number === "number" ? 128 + number : 1;
    }
    return exitCode;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
};

// The child's environment: the caller's own variables overlaid with the
// Environment's Values. A Value whose name controls how the command, its
// loader, its interpreter, or a shell starts is refused unless the user
// named it with --allow-env, because any Member can publish one.
export const childEnvironment = (
  base: Readonly<Record<string, string | undefined>>,
  entries: readonly DotenvEntry[],
  allowedNames: readonly string[],
): Record<string, string> => {
  // Validates the names the same way an exported file would.
  serializeDotenv(entries);
  refuseProcessControlNames(
    entries.map(({ name }) => name),
    allowedNames,
    "started",
  );
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (value !== undefined) environment[name] = value;
  for (const { name, value } of entries) environment[name] = value;
  return environment;
};

export const runWithEnvironment = async (
  options: WorkflowOptions,
  parsed: ParsedArguments,
  runner: ChildProcessRunner = spawnChildProcess,
): Promise<number> => {
  const synced = await syncWorkflow(options, parsed);
  const entries = completeEntries(options, synced, "started");
  return runner(
    parsed.positionals,
    childEnvironment(process.env, entries, parsed.allowedEnvironmentNames),
  );
};
