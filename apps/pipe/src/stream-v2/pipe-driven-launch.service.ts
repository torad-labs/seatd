import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { isManagedName } from "../adapters/host-files/pipe-journal-retention.adapter.ts";
import { sourceRoot } from "../adapters/host-files/pipe-sources.adapter.ts";
import { bridgedCommand, isBridged } from "../adapters-v2/bridged-program.policy.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import { openAdapter } from "../adapters-v2/pipe-profile.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { bridgeFlagsOf } from "../pipe/pipe-translator-args.policy.ts";
import { releaseEvents } from "../processes/observe-processes.service.ts";
import { TERMINAL_ADAPTER } from "../terminal/terminal-adapter.service.ts";
import { terminalCommand } from "../terminal/terminal-command.policy.ts";
import { openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { selectTranslator } from "../translators-v2/pipe-translator-profile.adapter.ts";
import {
  type Configured,
  type DrivenOptions,
  drive,
  type Opened,
  RAW,
} from "./pipe-driven-session.service.ts";
import { catalogBody, launchProfileOf } from "./pipe-launch-profile.adapter.ts";
import { openPipeStreamV2, type PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

/** Adapters that hold the program's own conversation, which no client's lines may come between. */
const SPEAKS_ALONE: ReadonlySet<unknown> = new Set(["acp", "agy"]);

async function translationOf(
  spec: unknown,
  catalog: AdapterCatalog,
  { options, signal }: { readonly options: DrivenOptions; readonly signal: AbortSignal },
): Promise<Opened | undefined> {
  if (options.isManaged || spec === undefined) {
    return undefined;
  }
  const translator = await selectTranslator(spec, signal, catalog.adapter);
  try {
    const result = await openTranslator(translator, {
      source: options.source,
      actor: options.owner,
      generation: 1,
      sessionId: options.episode,
      catalog,
    });
    if (!result.ok) {
      throw new Error(result.negotiation.reason);
    }
    return result;
  } catch (error) {
    await translator.close();
    throw error;
  }
}

type Unopened = Omit<Configured, "unrecorded">;

function openStream(
  deps: PipeRunDeps,
  options: Unopened,
  onUnhealthy: (reason: string) => void,
): PipeStreamV2Session {
  const { directory, source, episode, argv, owner, isManaged } = options;
  const catalog = options.adapter?.catalog ?? RAW;
  const parentSource = deps.env[SEATD_VARIABLE.pipeParentSource.current];
  if (deps.pathLease === undefined) {
    throw new Error("host does not support an exclusive action writer");
  }
  return openPipeStreamV2({
    directory,
    folder: options.folder,
    source,
    episode,
    argv,
    seat: owner,
    ...(parentSource !== undefined && { parentSource }),
    cwd: deps.cwd,
    pathLease: deps.pathLease,
    signals: deps.signals,
    timer: deps.timer,
    parentPid: deps.launcher?.pid ?? null,
    journalBytes: deps.env[SEATD_VARIABLE.pipeJournalBytes.current],
    err: deps.err,
    processes: deps.processes,
    processEvents: options.processEvents,
    isDriven: options.adapter !== undefined,
    hasTranslator: options.opened !== undefined,
    isManaged,
    ...(isManaged && { onUnhealthy }),
    catalog: catalogBody(catalog),
    ...(!isManaged && { callerInput: deps.callerInput }),
  });
}

/**
 * Opens the record an adapter and a translator write to. A launch that named no place for it may have it in the
 * system's temporary folder when its own cannot take it.
 */
function openSomewhere(
  deps: PipeRunDeps,
  options: Unopened,
): { readonly stream: PipeStreamV2Session; readonly configured: Configured } {
  const lost = Promise.withResolvers<string>();
  const open = (given: Unopened): ReturnType<typeof openSomewhere> => ({
    stream: openStream(deps, given, lost.resolve),
    configured: { ...given, unrecorded: lost.promise },
  });
  try {
    return open(options);
  } catch (error) {
    const directory = `${sourceRoot({})}/${options.source}`;
    if (options.folder !== "sources" || directory === options.directory) {
      throw error;
    }
    deps.err(`seatd-pipe: the journal goes to ${directory}: ${describeError(error)}`);
    return open({ ...options, directory });
  }
}

/** The command a launch runs: the program itself, or the bridge that speaks for it. */
function commandOf(asked: PipeOptions, deps: PipeRunDeps, adapter: unknown): string[] {
  const path = deps.resolve(asked.command);
  if (path === undefined) {
    throw new Error(`${asked.command}: program not found`);
  }
  if (adapter === TERMINAL_ADAPTER) {
    return terminalCommand(deps.self(), {
      root: asked.root,
      group: asked.group,
      argv: [path, ...asked.args],
    });
  }
  if (isBridged(adapter)) {
    return bridgedCommand(adapter, deps.self(), { path, args: asked.args, flags: bridgeFlagsOf(asked) });
  }
  return [path, ...asked.args];
}

function drivenOptions(
  asked: PipeOptions,
  deps: PipeRunDeps,
  details: { readonly directory: string; readonly adapter: unknown },
): DrivenOptions {
  const { env } = deps;
  const isManaged = asked.managedV2 !== undefined;
  let source = asked.source ?? crypto.randomUUID();
  let episode = source;
  if (isManaged) {
    source = env[SEATD_VARIABLE.managedSource.current] ?? source;
    episode = env[SEATD_VARIABLE.managedEpisode.current] ?? source;
  }
  let folder: DrivenOptions["folder"] = "sources";
  if (isManaged && isManagedName(details.directory)) {
    folder = "managed";
  } else if (isManaged) {
    folder = "asked";
  } else if (asked.streamV2 !== undefined) {
    folder = "asked";
  }
  return {
    directory: details.directory,
    folder,
    source,
    episode,
    owner: asked.name ?? "host",
    isManaged,
    isProgramRecorded: asked.isProgramRecorded === true,
    isBridge: details.adapter === TERMINAL_ADAPTER || isBridged(details.adapter),
    processEvents: deps.openProcessEvents?.(asked.root),
    argv: commandOf(asked, deps, details.adapter),
  };
}

async function launchDriven(asked: PipeOptions, directory: string, deps: PipeRunDeps): Promise<number> {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  try {
    const profile = launchProfileOf(asked, deps.env);
    const options = drivenOptions(asked, deps, { directory, adapter: profile.adapter });
    let adapter: PipeAdapter | undefined;
    let opened: Opened | undefined;
    let isStreaming = false;
    try {
      adapter = await openAdapter(profile.adapter, { owner: options.owner, signal });
      const catalog = adapter?.catalog ?? RAW;
      let spec = profile.translator;
      if (spec === undefined && adapter !== undefined) {
        spec = "filter";
      }
      opened = await translationOf(spec, catalog, { options, signal });
      if (opened?.session.name === "passthrough" && SPEAKS_ALONE.has(profile.adapter)) {
        throw new Error(
          `passthrough and the ${String(profile.adapter)} adapter would both speak to the program; use another translator`,
        );
      }
      const { stream, configured } = openSomewhere(deps, { ...options, adapter, opened });
      isStreaming = true;
      await options.processEvents;
      return await drive(deps, stream, configured);
    } finally {
      if (!isStreaming) {
        await releaseEvents(options.processEvents);
      }
      await opened?.session.close();
      await adapter?.driver.close();
    }
  } catch (error) {
    deps.err(`seatd-pipe: driven launch failed: ${describeError(error)}`);
    return 1;
  } finally {
    lifetime.abort();
  }
}

export { launchDriven };
