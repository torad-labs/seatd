import { existsSync, statSync } from "node:fs";
import { replacePrivateFile, writePrivateFile } from "@seatd/host/files/private-file";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { PROFILE_ADAPTER } from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { PipeAdapterSpec } from "#features/harnesses/harness.types.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import type { LauncherProblem, ManagedIo, Registration } from "../../extensions/fleet/managed.port.ts";
import { readPrivateTail } from "./bounded-record.ts";

/* The `seatd-pipe` that runs a managed session: whether the installed one can, starting it, and what it said last. */

const OWNER_FILE = 0o600;
/** The end of what a launcher wrote, however much it is. */
const TAIL_BYTES = 65_536;
const MAX_SAID = 500;

/** The adapter a session asked for, as the launcher takes it: its own, or the one its program's profile names, if any. */
function adapterOf(
  record: Registration,
  profileAdapter: (program: string) => PipeAdapterSpec | undefined,
): string | undefined {
  const { adapter, argv } = record.request.template;
  if (adapter !== PROFILE_ADAPTER) {
    return adapter;
  }
  const [program = ""] = argv;
  const named = profileAdapter(program);
  if (named === undefined || typeof named === "string") {
    return named;
  }
  return JSON.stringify(named);
}
function adapterForLaunch(raw: string, resolve: (program: string) => string): string {
  if (!raw.trimStart().startsWith("{")) {
    return raw;
  }
  const adapter: JsonValue = JSON.parse(raw);
  if (!isJsonObjectValue(adapter) || adapter.kind !== "executable") {
    return raw;
  }
  if (!Array.isArray(adapter.argv) || typeof adapter.argv[0] !== "string") {
    throw new Error("invalid executable adapter");
  }
  const [program, ...args] = adapter.argv;
  return JSON.stringify({ ...adapter, argv: [resolve(program), ...args] });
}
/** Where a launcher's own words go, beside its journal's directory, which it makes itself. */
function wordsOf(directory: string): string {
  return `${directory}.stderr`;
}
/** What a launcher said last, which is why it ended when it ended early. */
function lastWords(record: Registration): string | undefined {
  const path = wordsOf(record.receipt.directory);
  if (!existsSync(path)) {
    return;
  }
  return readPrivateTail(path, TAIL_BYTES)
    .split("\n")
    .findLast((line) => line.trim().length > 0)
    ?.replace("seatd-pipe: ", "")
    .slice(0, MAX_SAID);
}

const LAUNCHER_FLAG = "--managed-v2";
/** What a launcher that starts a session's terminal in the session's group lists. */
const GROUPED_TERMINAL = "--terminal [--root PATH] [--group GROUP]";
const SCOPED = "--scoped";
/** Has a launcher record which process its program is and how that ended, which a session that comes back needs. */
const RECORD_PROGRAM = "--record-program";
const USAGE_MS = 10_000;
const MS_PER_SECOND = 1000;
const MAX_USAGE = 1_048_576;
/** The signals that end a process when its group or its service is stopped from outside. */
const STOPS: ReadonlySet<string> = new Set(["SIGTERM", "SIGINT", "SIGHUP"]);
/** A stop from outside ended the launcher while it was asked what it takes. That says nothing about the launcher. */
class CutOff extends Error {}
/** What a launcher says it takes. Whatever is at its path is asked, so it gets a time to answer in and a length. */
async function usageOf(launcher: string): Promise<string> {
  const asked = Bun.spawn([launcher, "--help"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGKILL",
    maxBuffer: MAX_USAGE,
  });
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    asked.kill();
    late.reject(new Error(`no answer to --help within ${USAGE_MS / MS_PER_SECOND} seconds`));
  }, USAGE_MS);
  try {
    const [stdout, stderr, code] = await Promise.race([
      Promise.all([new Response(asked.stdout).text(), new Response(asked.stderr).text(), asked.exited]),
      late.promise,
    ]);
    if (code !== 0) {
      const said = `--help ended with ${asked.signalCode ?? code}`;
      if (STOPS.has(String(asked.signalCode))) {
        throw new CutOff(said);
      }
      throw new Error(said);
    }
    return stdout + stderr;
  } finally {
    clearTimeout(timer);
  }
}
/** What each launcher able to run managed sessions says it takes, by the file it was then. An install replaces the file. */
const ABLE = new Map<string, string>();
/**
 * Why the installed launcher cannot run a managed session, if it cannot. The two programs are installed apart, and a
 * launcher from before these sessions would take the request for a program to start.
 */
async function unable(
  launcher: string,
  { hasGroupedTerminal, isRestored, isScoped }: Parameters<ManagedIo["launcherProblem"]>[0],
): Promise<string | undefined> {
  const file = statSync(launcher, { throwIfNoEntry: false });
  if (file === undefined || !launcher.startsWith("/")) {
    return `there is no seatd-pipe at ${launcher}`;
  }
  const stamp = `${launcher}:${file.ino}:${file.mtimeMs}:${file.size}`;
  let offered = ABLE.get(stamp);
  try {
    offered ??= await usageOf(launcher);
  } catch (error: unknown) {
    if (!(error instanceof Error) || error instanceof CutOff) {
      throw error;
    }
    return `${launcher} does not run: ${error.message}`;
  }
  if (!offered.includes(LAUNCHER_FLAG)) {
    return `${launcher} is from before workflow sessions: install seatd-pipe from the same release as this daemon`;
  }
  ABLE.set(stamp, offered);
  // An older one takes the group and starts the terminal outside it, saying nothing.
  if (hasGroupedTerminal && !offered.includes(GROUPED_TERMINAL)) {
    return `${launcher} cannot start a session's terminal in a group: install seatd-pipe from the same release as this daemon`;
  }
  if (isScoped === true && !offered.includes(`[${SCOPED}]`)) {
    return `${launcher} cannot admit a scoped launch: install seatd-pipe from the same release as this daemon`;
  }
  if ((isRestored || isScoped === true) && !offered.includes(RECORD_PROGRAM)) {
    return `${launcher} cannot say how a session ended, so it cannot come back: install seatd-pipe from the same release as this daemon`;
  }
}
/** `unable`, and apart from it the launcher that a stop from outside ended while it was asked: no tool was started then. */
async function launcherProblem(
  launcher: string,
  session: Parameters<ManagedIo["launcherProblem"]>[0],
): Promise<LauncherProblem | undefined> {
  try {
    const reason = await unable(launcher, session);
    if (reason !== undefined) {
      return { reason };
    }
  } catch (error: unknown) {
    if (!(error instanceof CutOff)) {
      throw error;
    }
    const reason = `${launcher} was stopped while seatd asked what it takes (${error.message}). No tool was started`;
    return { reason, isCutOff: true };
  }
}
function persist(path: string, text: string): void {
  const saved = writePrivateFile(path, new TextEncoder().encode(text), {
    mode: OWNER_FILE,
    unique: crypto.randomUUID(),
  });
  if (!saved.ok || saved.value.folderSync !== "confirmed") {
    throw new Error(`could not write ${path}`);
  }
}
/** The receiver re-reads the current assignment at admission and again at its write boundary. */
function setWork(record: Registration, work: string | null): void {
  if (record.request.scoped !== true) {
    return;
  }
  const bytes = new TextEncoder().encode(JSON.stringify([record.source, work]));
  const saved = replacePrivateFile(`${record.receipt.directory}.work`, bytes, {
    mode: OWNER_FILE,
    unique: crypto.randomUUID(),
  });
  if (!saved.ok || saved.value.folderSync !== "confirmed") {
    throw new Error("managed work fence unavailable");
  }
}

function launcherEnv(env: ProcessSpec["env"], isScoped: boolean): ProcessSpec["env"] {
  if (!isScoped) {
    return env;
  }
  const { current, former } = SEATD_VARIABLE.seatToken;
  const tokens = new Set<string>([current, ...former]);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !tokens.has(key)));
}

function flagsFor(record: Registration): string[] {
  const { group } = record.request;
  const flags: string[] = [];
  if (record.request.scoped === true) {
    flags.push(SCOPED);
    setWork(record, null);
  }
  if (group !== undefined) {
    // The scope is in the group already. This is for the terminal the launcher may start beside itself.
    flags.push("--group", group);
  }
  if (record.request.restore === true || record.request.scoped === true) {
    flags.push(RECORD_PROGRAM);
  }
  return flags;
}

interface LauncherOptions {
  root: string;
  launcher: string;
  resolveAdapter(program: string): string;
}
function start(
  record: Registration,
  spec: ProcessSpec,
  options: LauncherOptions,
): ReturnType<ManagedIo["start"]> {
  const { directory } = record.receipt;
  const { scope, owner } = spec;
  if (scope === undefined || !options.launcher.startsWith("/") || Bun.which(options.launcher) === null) {
    throw new Error("no supervised launcher");
  }
  const adapter = adapterForLaunch(record.adapter ?? record.request.template.adapter, options.resolveAdapter);
  // Keep the original credential outside the receipt, task and action journal. Adoption restores it.
  persist(`${directory}.seat`, owner.token);
  // A file, since the launcher may outlive this daemon and a pipe would not. It says little: what the program itself
  // writes goes into its journal.
  persist(wordsOf(directory), "");
  const flags = flagsFor(record);
  const child = Bun.spawn(
    [
      ...scope.argvPrefix,
      options.launcher,
      "--managed-v2",
      directory,
      "--name",
      owner.seat,
      "--root",
      options.root,
      ...flags,
      "--",
      spec.executable,
      ...spec.args,
    ],
    {
      cwd: spec.cwd,
      stdin: "pipe",
      stdout: "ignore",
      stderr: Bun.file(wordsOf(directory)),
      env: {
        ...launcherEnv(spec.env, record.request.scoped === true),
        [SEATD_VARIABLE.managedAdapter.current]: adapter,
        [SEATD_VARIABLE.managedSource.current]: record.source,
        [SEATD_VARIABLE.managedEpisode.current]: record.source,
      },
    },
  );
  return admissionOf(record, child);
}
function admissionOf(
  record: Registration,
  child: Bun.Subprocess<"pipe", "ignore", Bun.BunFile>,
): ReturnType<ManagedIo["start"]> {
  // Scoped launchers wait for an explicit admission on this inherited pipe. EOF alone never releases a program.
  if (record.request.scoped === true) {
    return {
      pid: child.pid,
      exited: child.exited,
      admit(): void {
        child.stdin.write(`${child.pid}:${record.source}`);
        child.stdin.end();
      },
      abort(): void {
        child.stdin.end();
      },
    };
  }
  // Keep stdin open, but never send a first line; only the receiver drives the child.
  return {
    pid: child.pid,
    exited: child.exited.finally(() => {
      child.stdin.end();
    }),
  };
}

export { adapterOf, lastWords, launcherEnv, launcherProblem, setWork, start };
