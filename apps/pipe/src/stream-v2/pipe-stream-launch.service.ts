import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Environment } from "@seatd/protocol/variable-names";
import { sourceRoot } from "../adapters/host-files/pipe-sources.adapter.ts";
import { CATALOG } from "../adapters-v2/claude-catalog.policy.ts";
import { hostSessionOf } from "../pipe/pipe-host-session.policy.ts";
import { openPipeObservation } from "../pipe/pipe-observation.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { releaseEvents, untilWatched } from "../processes/observe-processes.service.ts";
import { observeDesktop } from "./pipe-desktop-observer.service.ts";
import { launchDriven } from "./pipe-driven-launch.service.ts";
import { catalogBody } from "./pipe-launch-profile.adapter.ts";
import { mirrorLegacy } from "./pipe-legacy-events.service.ts";
import { openPipeStreamV2 } from "./pipe-stream-v2.service.ts";
import { withManagedActions } from "./pipe-stream-v2-actions.service.ts";

const USAGE_EXIT = 2;

type Launch = (asked: PipeOptions, deps: PipeRunDeps) => Promise<number>;

/** The program's exit is the launcher's, whatever becomes of the record. */
async function closed(deps: PipeRunDeps, close: () => Promise<void> | undefined): Promise<void> {
  try {
    await close();
  } catch (error) {
    deps.err(`seatd-pipe: the journal did not close: ${describeError(error)}`);
  }
}

function isDesktopLaunch(deps: PipeRunDeps): boolean {
  return hostSessionOf(deps.env) !== undefined && deps.desktop !== undefined;
}

/** What a Desktop session has used is counted whether or not it is recorded. */
function withoutJournal(launch: Launch): Launch {
  return (asked: PipeOptions, deps: PipeRunDeps): Promise<number> => {
    if (!isDesktopLaunch(deps)) {
      return launch(asked, deps);
    }
    return launch(asked, { ...deps, ...observeDesktop(deps.start) });
  };
}

interface Launches {
  readonly recorded: Launch;
  readonly unrecorded: Launch;
}

async function launchWithStream(
  asked: PipeOptions,
  directory: string,
  deps: PipeRunDeps,
  launch: Launches,
): Promise<number> {
  const isDesktop = isDesktopLaunch(deps);
  const processEvents = deps.openProcessEvents?.(asked.root);
  let stream: ReturnType<typeof openPipeStreamV2>;
  try {
    if (deps.pathLease === undefined) {
      throw new Error("host does not support an exclusive action writer");
    }
    const parentSource = deps.env[SEATD_VARIABLE.pipeParentSource.current];
    stream = openPipeStreamV2({
      ...(asked.source !== undefined && { source: asked.source }),
      ...(parentSource !== undefined && { parentSource }),
      directory,
      folder: folderOf(asked),
      ...(isDesktop && { catalog: catalogBody(CATALOG) }),
      signals: deps.signals,
      processes: deps.processes,
      processEvents,
      timer: deps.timer,
      cwd: deps.cwd,
      argv: [asked.command, ...asked.args],
      pathLease: deps.pathLease,
      ...(asked.name !== undefined && { seat: asked.name }),
      callerInput: deps.callerInput,
      parentPid: deps.launcher?.pid ?? null,
      journalBytes: deps.env[SEATD_VARIABLE.pipeJournalBytes.current],
      err: deps.err,
    });
  } catch (error) {
    releaseEvents(processEvents).catch((failure: unknown) => {
      deps.err(`seatd-pipe: the process events did not close: ${describeError(failure)}`);
    });
    if (asked.streamV2 === undefined) {
      deps.err(`seatd-pipe: ${asked.command} runs without a journal: ${describeError(error)}`);
      return await launch.unrecorded(asked, deps);
    }
    deps.err(`seatd-pipe: --stream-v2 needs a new private absolute directory: ${describeError(error)}`);
    return USAGE_EXIT;
  }
  let code: number | undefined;
  let events: ReturnType<typeof openPipeObservation> | undefined;
  const mirror = mirrorLegacy(stream);
  try {
    if (asked.events !== undefined) {
      events = openPipeObservation(asked.events, deps.signals, deps.timer, mirror);
    }
    let observed: PipeRunDeps = { ...deps, start: events?.start ?? stream.start };
    if (isDesktop) {
      observed = { ...observed, ...observeDesktop(observed.start, stream) };
    }
    await untilWatched(deps.timer, processEvents);
    code = await launch.recorded(asked, withManagedActions(observed, stream.actions));
    return code;
  } finally {
    await closed(deps, () => events?.close(code));
    await closed(deps, () => mirror.settled());
    await closed(deps, () => stream.close(code));
  }
}

/** Whose folder a launch's journal is in: only its own kind of folder may be tidied up. */
function folderOf(asked: PipeOptions): "sources" | "asked" {
  if (asked.streamV2 === undefined) {
    return "sources";
  }
  return "asked";
}

/** Where a launch is recorded: where it was asked to be, else a folder of its own among the user's journals. */
function journalDirectoryOf(asked: PipeOptions, deps: PipeRunDeps, source: string): string | undefined {
  if (asked.streamV2 !== undefined || deps.pathLease === undefined) {
    return asked.streamV2;
  }
  const places: Environment[] = [deps.env];
  if (isDriven(asked)) {
    // It has to have a journal, so the system's temporary folder will do when the user's own takes none.
    places.push({});
  }
  for (const env of places) {
    try {
      return `${sourceRoot(env)}/${source}`;
    } catch (error) {
      deps.err(`seatd-pipe: no folder for a journal: ${describeError(error)}`);
    }
  }
  return undefined;
}

/** Whether an adapter or a translator runs the program. What they say goes through a journal. */
function isDriven(asked: PipeOptions): boolean {
  return asked.adapter !== undefined || asked.pipeProfile !== undefined || asked.translator !== undefined;
}

/** Runs the program with a journal. Only an adapter or translator cannot do without one: it is what they write to. */
async function launchRecorded(
  asked: PipeOptions,
  deps: PipeRunDeps,
  { recorded, unrecorded }: Launches,
): Promise<number> {
  const launch: Launches = { recorded, unrecorded: withoutJournal(unrecorded) };
  const source = crypto.randomUUID();
  const directory = journalDirectoryOf(asked, deps, source);
  if (directory === undefined) {
    if (isDriven(asked)) {
      return 1;
    }
    return await launch.unrecorded(asked, deps);
  }
  if (isDriven(asked)) {
    return await launchDriven({ ...asked, source }, directory, deps);
  }
  return await launchWithStream({ ...asked, source }, directory, deps, launch);
}

export { launchRecorded };
