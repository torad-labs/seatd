import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { messageOf } from "@seatd/protocol/thrown-error";
import { journalsAt, sourceRoot } from "../adapters/host-files/pipe-sources.adapter.ts";
import { CATALOG } from "../drivers/claude-catalog.policy.ts";
import { hostSessionOf } from "../pipe/pipe-host-session.policy.ts";
import { openPipeObservation, type PipeObservation } from "../pipe/pipe-observation.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import type { PipeLaunchDeps, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { releaseEvents } from "../processes/observe-processes.service.ts";
import { type Unopened, withProfile } from "./pipe-driven-launch.service.ts";
import { drive, RAW } from "./pipe-driven-session.service.ts";
import { catalogBody } from "./pipe-launch-profile.adapter.ts";
import { nativeSession } from "./pipe-native-session.service.ts";
import { seatlessOf } from "./pipe-seatless-start.policy.ts";
import {
  openPipeStreamV2,
  type PipeStreamV2Options,
  type PipeStreamV2Session,
  streamChildren,
} from "./pipe-stream.service.ts";
import { withManagedActions } from "./pipe-stream-actions.service.ts";

const USAGE_EXIT = 2;

type Launch = (asked: PipeOptions, deps: PipeRunDeps) => Promise<number>;
interface Request {
  readonly asked: PipeOptions;
  readonly deps: PipeLaunchDeps;
  readonly launch: Launch | undefined;
  readonly events: PipeObservation | undefined;
  readonly source: string;
  readonly isDesktop: boolean;
}

/** Desktop and plain seats keep their supervisor across replacements. The stream, not a subscriber, starts each child. */
async function relay(request: Request, stream?: PipeStreamV2Session): Promise<number> {
  const { launch, asked, deps, source, events, isDesktop } = request;
  if (launch === undefined) {
    throw new Error("a live check needs an adapter or translator");
  }
  let children: Pick<PipeStreamV2Session, "start" | "drain"> | undefined = stream;
  if (children === undefined && (events !== undefined || deps.start === undefined)) {
    children = streamChildren({
      events,
      timer: deps.timer,
      signals: deps.signals,
      callerInput: deps.callerInput,
      terminal: asked.terminal,
      window: asked.window,
      seatless: seatlessOf(asked),
    });
  }
  const start = children?.start ?? deps.start;
  if (start === undefined) {
    throw new Error("the pipe has no child stream");
  }
  let connected = { ...deps, start };
  if (isDesktop) {
    connected = { ...connected, ...nativeSession(start, stream, source) };
  }
  if (stream !== undefined) {
    connected = withManagedActions(connected, stream.actions);
  }
  const startProgram: Launch = launch;
  let code: number | undefined;
  try {
    code = await startProgram({ ...asked, source }, connected);
    return code;
  } finally {
    if (stream === undefined) {
      await children?.drain();
    } else {
      try {
        await stream.close(code);
      } catch (error) {
        deps.err(`seatd-pipe: the journal did not close: ${messageOf(error)}`);
      }
    }
  }
}

/** Whether a program needs nobody between it and its caller: its adapter only reads, and its translator changes nothing. */
function isLeftAlone({ launch, isDesktop }: Request, profile: Unopened | undefined): boolean {
  return (
    launch !== undefined &&
    !isDesktop &&
    profile?.isManaged === false &&
    profile.adapter?.reader !== undefined &&
    profile.opened?.session.name === "passthrough"
  );
}

/** Who reads the program, and whether anybody drives it or speaks for it. */
function partsOf(
  profile: Unopened | undefined,
  isAlone: boolean,
): Pick<PipeStreamV2Options, "reader" | "isDriven" | "hasTranslator"> {
  const hasTranslator = profile?.opened !== undefined && !isAlone;
  if (profile?.adapter?.reader === undefined) {
    return { isDriven: profile?.adapter !== undefined, hasTranslator };
  }
  const { catalog, reader } = profile.adapter;
  return { reader: { catalog, reader }, hasTranslator };
}

function journalFolder(asked: PipeOptions): "sources" | "asked" {
  if (asked.streamV2 !== undefined) {
    return "asked";
  }
  return "sources";
}

/** All launches use the same source identity, process watcher, child stream and action journal. */
function open(
  request: Request,
  directory: string,
  profile: Unopened | undefined,
  opening: {
    readonly processEvents: ReturnType<NonNullable<PipeRunDeps["openProcessEvents"]>> | undefined;
    readonly isAlone: boolean;
    lost(reason: string): void;
  },
): PipeStreamV2Session {
  const { processEvents, isAlone, lost } = opening;
  const { asked, deps, events, isDesktop } = request;
  if (deps.pathLease === undefined) {
    throw new Error("host does not support an exclusive action writer");
  }
  const parentSource = deps.env[SEATD_VARIABLE.pipeParentSource.current];
  const source = profile?.source ?? request.source;
  const isManaged = profile?.isManaged === true;
  let catalog = profile?.adapter?.catalog ?? RAW;
  if (profile === undefined && isDesktop) {
    catalog = CATALOG;
  }
  const folder = profile?.folder ?? journalFolder(asked);
  return openPipeStreamV2({
    directory,
    folder,
    ...(asked.name !== undefined && { seat: asked.name }),
    source,
    events,
    ...(profile !== undefined && { episode: profile.episode, seat: profile.owner }),
    ...(parentSource !== undefined && { parentSource }),
    catalog: catalogBody(catalog),
    cwd: deps.cwd,
    argv: profile?.argv ?? [asked.command, ...asked.args],
    pathLease: deps.pathLease,
    signals: deps.signals,
    processes: deps.processes,
    processEvents,
    timer: deps.timer,
    parentPid: deps.launcher?.pid ?? null,
    isFolderNamed: asked.journals !== undefined,
    journalBytes: asked.journalBytes ?? deps.env[SEATD_VARIABLE.pipeJournalBytes.current],
    ...partsOf(profile, isAlone),
    isManaged,
    isScoped: asked.isScoped === true,
    terminal: asked.terminal,
    window: asked.window,
    seatless: seatlessOf(asked),
    ...(isManaged && { onUnhealthy: lost }),
    ...(!isManaged && { callerInput: deps.callerInput }),
    err: deps.err,
  });
}

/** The daemon's word of the program's processes. A launch that asks no daemon for anything has none. */
function processEventsOf({
  asked,
  deps,
}: Request): ReturnType<NonNullable<PipeRunDeps["openProcessEvents"]>> | undefined {
  if (asked.isScoped === true || asked.isSeatless === true) {
    return undefined;
  }
  return deps.openProcessEvents?.(asked.root);
}

async function run(request: Request, requested: string, profile?: Unopened): Promise<number> {
  const { deps, asked } = request;
  const lost = Promise.withResolvers<string>();
  const processEvents = processEventsOf(request);
  const isAlone = isLeftAlone(request, profile);
  const opening = { processEvents, isAlone, lost: lost.resolve };
  let directory = requested;
  let stream: PipeStreamV2Session | undefined;
  try {
    try {
      stream = open(request, directory, profile, opening);
    } catch (error) {
      if (profile?.folder !== "sources") {
        throw error;
      }
      directory = `${sourceRoot({})}/${profile.source}`;
      if (directory === requested) {
        throw error;
      }
      deps.err(`seatd-pipe: the journal goes to ${directory}: ${messageOf(error)}`);
      stream = open(request, directory, profile, opening);
    }
    await processEvents;
  } catch (error) {
    if (stream !== undefined) {
      await stream.close(undefined);
      throw error;
    }
    await releaseEvents(processEvents);
    if (profile !== undefined) {
      throw error;
    }
    if (asked.streamV2 !== undefined) {
      deps.err(`seatd-pipe: --stream-v2 needs a new private absolute directory: ${messageOf(error)}`);
      return USAGE_EXIT;
    }
    deps.err(`seatd-pipe: ${asked.command} runs without a journal: ${messageOf(error)}`);
    return await relay(request);
  }
  if (profile === undefined || isAlone) {
    return await relay(request, stream);
  }
  return await drive({ ...deps, start: stream.start }, stream, {
    ...profile,
    directory,
    unrecorded: lost.promise,
  });
}

function directoryOf(request: Request, isRequired: boolean): string | undefined {
  const { asked, deps, source } = request;
  const named = asked.managedV2 ?? asked.streamV2;
  if (named !== undefined || deps.pathLease === undefined) {
    return named;
  }
  try {
    if (asked.journals !== undefined) {
      return `${journalsAt(asked.journals)}/${source}`;
    }
    return `${sourceRoot(deps.env)}/${source}`;
  } catch (error) {
    deps.err(`seatd-pipe: no folder for a journal: ${messageOf(error)}`);
    if (isRequired) {
      return `${sourceRoot({})}/${source}`;
    }
  }
}

/** A failed recorder may not change an ordinary program's exit or discard any part of its protocol. */
async function launchRecorded(asked: PipeOptions, deps: PipeLaunchDeps, launch?: Launch): Promise<number> {
  let events: PipeObservation | undefined;
  if (asked.events !== undefined) {
    try {
      events = openPipeObservation(asked.events, deps.timer);
    } catch (error) {
      deps.err(`seatd-pipe: --events needs a new private absolute directory: ${messageOf(error)}`);
      return USAGE_EXIT;
    }
  }
  const source = asked.source ?? crypto.randomUUID();
  const request = {
    asked,
    deps,
    launch,
    events,
    source,
    isDesktop:
      asked.isSeatless !== true && hostSessionOf(deps.env) !== undefined && deps.desktop !== undefined,
  };
  const profiled =
    asked.adapter !== undefined ||
    asked.pipeProfile !== undefined ||
    asked.translator !== undefined ||
    asked.managedV2 !== undefined;
  let code: number | undefined;
  try {
    const directory = directoryOf(request, profiled);
    if (profiled) {
      if (directory === undefined) {
        throw new Error("adapter requires a journal");
      }
      code = await withProfile({ ...asked, source }, deps, directory, (profile) =>
        run(request, directory, profile),
      );
    } else if (directory === undefined) {
      code = await relay(request);
    } else {
      code = await run(request, directory);
    }
    return code;
  } catch (error) {
    if (!profiled) {
      throw error;
    }
    deps.err(`seatd-pipe: driven launch failed: ${messageOf(error)}`);
    return 1;
  } finally {
    await events?.close(code);
  }
}

export { launchRecorded };
