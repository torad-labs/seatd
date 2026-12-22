import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bridgedCommand, isBridged } from "../adapters-v2/bridged-program.policy.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import { openAdapter } from "../adapters-v2/pipe-profile.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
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

function openStream(deps: PipeRunDeps, options: Configured): PipeStreamV2Session {
  const { directory, source, episode, argv, owner, isManaged } = options;
  const catalog = options.adapter?.catalog ?? RAW;
  const parentSource = deps.env[SEATD_VARIABLE.pipeParentSource.current];
  if (deps.pathLease === undefined) {
    throw new Error("host does not support an exclusive action writer");
  }
  return openPipeStreamV2({
    directory,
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
    isDriven: options.adapter !== undefined,
    hasTranslator: options.opened !== undefined,
    isManaged,
    catalog: catalogBody(catalog),
    ...(!isManaged && { callerInput: deps.callerInput }),
  });
}
/** The command a launch runs: the program itself, or the bridge that speaks for it. */
function commandOf(asked: PipeOptions, deps: PipeRunDeps, adapter: unknown): string[] {
  const path = deps.resolve(asked.command);
  if (path === undefined) {
    throw new Error(`${asked.command}: program not found`);
  }
  if (isBridged(adapter)) {
    return bridgedCommand(adapter, deps.self(), { path, args: asked.args });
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
  return {
    directory: details.directory,
    source,
    episode,
    owner: asked.name ?? "host",
    isManaged,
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
    try {
      adapter = await openAdapter(profile.adapter, { owner: options.owner, signal });
      const catalog = adapter?.catalog ?? RAW;
      let spec = profile.translator;
      if (spec === undefined && adapter !== undefined) {
        spec = "filter";
      }
      opened = await translationOf(spec, catalog, { options, signal });
      const stream = openStream(deps, { ...options, adapter, opened });
      return await drive(deps, stream, { ...options, adapter, opened });
    } finally {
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
