import { SCOPE_VARIABLES } from "@seatd/host/scope-variables";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { envDenylistOf, isDenied, isSeatdOwnKey, isSeatIdentityKey } from "@seatd/protocol/seatd-environment";
import type { Environment } from "@seatd/protocol/variable-names";
import { writePrivateJsonAtomic, writingFor } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import { createRelay } from "../pipe/pipe-relay.service.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { exitCodeOf } from "../pipe/pipe-relayed-run.service.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import type { OpenTranslatorResult } from "../translators-v2/pipe-translator.service.ts";
import { LiveDriver } from "./pipe-live-driver.service.ts";
import { nativeInput } from "./pipe-native-input.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";
import { Translation } from "./pipe-translate.service.ts";
import { followUsage } from "./pipe-usage.service.ts";

/*
 * One run of a program under an adapter, a translator, or both: the program is started, the adapter reads what it
 * writes and writes what is asked of it, and the translator speaks for it to whoever started the launcher.
 */

const RAW: AdapterCatalog = {
  adapter: "raw",
  revision: "1",
  interfaces: ["process@1"],
  facts: {},
  actions: { input: { type: "object", required: ["text"] }, interrupt: { type: "object" } },
  evidenceKinds: ["process"],
};
type Opened = Extract<OpenTranslatorResult, { ok: true }>;

/**
 * The launcher's environment as its program gets it. `isPlaced`: with where the daemon placed the session as well, by
 * which a later look finds a program that outlived its launcher, on a host that keeps no grouping of processes.
 */
function environment(env: Environment, isPlaced: boolean): Record<string, string> {
  const deny = envDenylistOf(env);
  if (!deny.ok) {
    throw new Error(deny.error);
  }
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => {
      const [name, value] = entry;
      const isKept =
        !isSeatdOwnKey(name) || isSeatIdentityKey(name) || (isPlaced && SCOPE_VARIABLES.includes(name));
      return value !== undefined && isKept && !isDenied(name, deny.value);
    }),
  );
}

interface DrivenOptions {
  readonly directory: string;
  readonly folder: "sources" | "managed" | "asked";
  readonly source: string;
  readonly owner: string;
  readonly episode: string;
  readonly argv: readonly string[];
  readonly isManaged: boolean;
  /** Whether `program.json` says which process the program is, and how it ended once it has. */
  readonly isProgramRecorded: boolean;
  /** Whether what is started is a bridge of seatd's own, whose exit says nothing of the program behind it. */
  readonly isBridge: boolean;
}
const FAILED = 1;
type Configured = DrivenOptions & {
  readonly adapter: PipeAdapter | undefined;
  readonly opened: Opened | undefined;
  /** Settles with the reason once a record that is required can no longer be kept. */
  readonly unrecorded: Promise<string>;
};
interface Link {
  live: PipeChild;
  stream: PipeStreamV2Session;
  deps: PipeRunDeps;
  translation: Translation | undefined;
  fail(error: unknown): void;
}
/** The adapter that drives the program. The stream itself gives one that only reads what the program says. */
function driverOf({ adapter }: Configured): PipeAdapter | undefined {
  if (adapter?.reader === undefined) {
    return adapter;
  }
}
function handlesInput(options: Configured): boolean {
  return (
    driverOf(options) !== undefined ||
    (options.opened !== undefined && options.opened.session.name !== "passthrough")
  );
}
async function endClientInput(driver: LiveDriver | undefined, live: PipeChild): Promise<void> {
  if (driver === undefined) {
    await live.input?.end();
    return;
  }
  await driver.endClientInput();
}
/** The client can no longer be read. The program is told that no more comes, and goes on. */
function loseInput({ live, stream, deps }: Link, error: unknown): void {
  const detail = describeError(error);
  stream.publish({ kind: "gap", reason: "stream-incomplete", stream: "stdin", detail });
  void Promise.resolve(live.input?.end()).catch((failure: unknown) => {
    deps.err(`seatd-pipe: the program's input was not closed: ${describeError(failure)}`);
  });
}

async function session(link: Link, options: Configured): Promise<number> {
  const { live, stream, deps, translation, fail } = link;
  const { isManaged } = options;
  const adapter = driverOf(options);
  let driver: LiveDriver | undefined;
  if (live.input === undefined) {
    throw new Error("missing driver input");
  }
  if (adapter !== undefined) {
    driver = new LiveDriver(adapter, stream, { input: live.input, pid: live.pid, isManaged, fail });
    stream.actions.driver.protocol = driver;
    const saved = { directory: options.directory, writing: writingFor(isManaged) };
    followUsage({ catalog: adapter.catalog, journal: stream.journal, driver }, saved, deps.err);
    await driver.initialize();
  }
  if (!isManaged && handlesInput(options) && translation !== undefined) {
    if (driver === undefined) {
      stream.actions.bindRelayInsert(createRelay(live.input).insertManaged);
    }
    let giving: Promise<void>;
    if (driver !== undefined && translation.session.name === "passthrough") {
      giving = nativeInput(deps.callerInput(), driver, deps.err);
    } else {
      giving = translation.client(deps.callerInput()).then(() => endClientInput(driver, live));
    }
    void giving.catch((error: unknown) => loseInput(link, error));
  }
  const { output } = live;
  let read = Promise.resolve();
  if (output !== undefined) {
    read = readStreamWithDrain(output, {
      async onChunk(bytes: Uint8Array): Promise<void> {
        await driver?.receive(bytes);
        await translation?.tail;
      },
    })
      .then(() => driver?.receive())
      .catch(fail);
  }
  const exit = await live.exited;
  const code = exitCodeOf(deps, exit);
  await read;
  await stream.drain();
  await driver?.finish(code);
  if (isManaged && driver !== undefined && !driver.isReady) {
    throw new Error("child exited before adapter readiness");
  }
  return code;
}

/** The daemon matches a managed launch by its catalog. Any other program runs without the file as well. */
function saveCatalog({ adapter, directory, isManaged }: Configured, err: (line: string) => void): void {
  if (adapter === undefined) {
    return;
  }
  try {
    writePrivateJsonAtomic(`${directory}/catalog.json`, adapter.catalog, writingFor(isManaged));
  } catch (error) {
    if (isManaged) {
      throw error;
    }
    err(`seatd-pipe: the adapter's catalog was not saved: ${describeError(error)}`);
  }
}

interface RecordedProgram {
  readonly child: PipeChild;
  readonly recorded: Promise<void> | undefined;
}
/**
 * Starts the program and, for a session that may come back, writes down which process it is, so that a daemon the
 * launcher did not outlive can tell whether it still runs, and how it ended: its own exit, not the launcher's, which may
 * fail for reasons of its own. An exit after a signal to the launcher is one it was told to make, whatever its code.
 */
function startProgram(
  deps: PipeRunDeps,
  { directory, isProgramRecorded, isBridge }: DrivenOptions,
  start: () => PipeChild,
): RecordedProgram {
  let child: PipeChild | undefined;
  // Listens before it starts the program: a signal that ended the launcher after that would leave the program running.
  // One that comes during the start is heard once this turn is over, when the program is there and written down.
  deps.onSignal((signal: string) => child?.signal(signal));
  if (!isProgramRecorded) {
    child = start();
    return { child, recorded: undefined };
  }
  const path = `${directory}/program.json`;
  // Said before it is started: a launcher killed right after that leaves a program nothing else tells of.
  writePrivateJsonAtomic(path, { isBridge });
  try {
    child = start();
  } catch (error) {
    writePrivateJsonAtomic(path, { isBridge, exit: {} });
    throw error;
  }
  const life = deps.processes?.identity(child.pid);
  const program = { isBridge, pid: child.pid, ...(life?.kind === "known" && { start: life.value.start }) };
  writePrivateJsonAtomic(path, program);
  let ended: ChildExit | undefined;
  let isStopped = false;
  function writeEnd({ code, signal }: ChildExit): void {
    const exit = { isStopped, ...(code !== undefined && { code }), ...(signal !== undefined && { signal }) };
    try {
      writePrivateJsonAtomic(path, { ...program, exit });
    } catch (error) {
      deps.err(`seatd-pipe: how the program ended was not recorded: ${describeError(error)}`);
    }
  }
  deps.onSignal(() => {
    isStopped = true;
    if (ended !== undefined) {
      writeEnd(ended);
    }
  });
  const recorded = child.exited.then((exit) => {
    ended = exit;
    writeEnd(exit);
  });
  return { child, recorded };
}

async function drive(deps: PipeRunDeps, stream: PipeStreamV2Session, options: Configured): Promise<number> {
  const { opened, adapter, argv } = options;
  let child: PipeChild | undefined;
  let failure: unknown;
  function fail(error: unknown): void {
    failure ??= error;
    child?.signal("SIGKILL");
  }
  function endInput(): void {
    void Promise.resolve(child?.input?.end()).catch(fail);
  }
  void options.unrecorded.then((reason) => fail(new Error(`it is no longer recorded: ${reason}`)), fail);
  let translation: Translation | undefined;
  let code: number | undefined;
  let recorded: Promise<void> | undefined;
  try {
    saveCatalog(options, deps.err);
    const start = {
      cwd: deps.cwd,
      env: environment(deps.env, options.isProgramRecorded),
      isRelayed: handlesInput(options),
      isStdoutRelayed: driverOf(options) !== undefined || opened !== undefined,
    };
    ({ child, recorded } = startProgram(deps, options, () => stream.start(argv, start)));
    if (opened !== undefined) {
      translation = new Translation(opened.session, stream, {
        err: deps.err,
        stopped(error: unknown): void {
          // Nobody can speak to the program any more, so it gets the end of its input and may finish.
          deps.err(`seatd-pipe: ${describeError(error)}; the program goes on without it`);
          endInput();
        },
      });
      translation.start(adapter?.catalog ?? RAW, opened.initial);
    }
    code = await session({ live: child, stream, deps, translation, fail }, options);
    if (failure !== undefined) {
      throw failure;
    }
  } catch (error) {
    if (child !== undefined) {
      child.signal("SIGKILL");
      child.abandonOutput?.();
      await child.exited;
    }
    stream.publish({
      kind: "gap",
      reason: "stream-incomplete",
      stream: "journal",
      detail: describeError(error),
    });
    code = FAILED;
    throw error;
  } finally {
    await recorded;
    try {
      await stream.close(code);
    } finally {
      await translation?.close();
    }
  }
  if (code === 0 && translation?.hasFailed === true) {
    // The program did its work, and what its caller was to read of it is not all there.
    return FAILED;
  }
  return code;
}

export type { Configured, DrivenOptions, Opened };
export { drive, RAW };
