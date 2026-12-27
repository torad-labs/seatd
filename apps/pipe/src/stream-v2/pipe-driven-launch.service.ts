import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { isManagedName } from "../adapters/host-files/pipe-journal-retention.adapter.ts";
import { bridgedCommand, isBridged } from "../adapters-v2/bridged-program.policy.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import { openAdapter } from "../adapters-v2/pipe-profile.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import type { PipeLaunchDeps } from "../pipe/pipe-run.types.ts";
import { bridgeFlagsOf } from "../pipe/pipe-translator-args.policy.ts";
import { TERMINAL_ADAPTER } from "../terminal/terminal-adapter.service.ts";
import { terminalCommand } from "../terminal/terminal-command.policy.ts";
import { openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { selectTranslator } from "../translators-v2/pipe-translator-profile.adapter.ts";
import { type Configured, type DrivenOptions, type Opened, RAW } from "./pipe-driven-session.service.ts";
import { launchProfileOf } from "./pipe-launch-profile.adapter.ts";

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

/** The command a launch runs: the program itself, or the bridge that speaks for it. */
function commandOf(asked: PipeOptions, deps: PipeLaunchDeps, adapter: unknown): string[] {
  const path = deps.resolve(asked.command);
  if (path === undefined) {
    throw new Error(`${asked.command}: program not found`);
  }
  if (isObject(adapter) && adapter.kind === "program-stdio") {
    const self = deps.self();
    return [self.path, ...self.leadingArgs, "--program-stdio", path, ...asked.args];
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
  deps: PipeLaunchDeps,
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
    argv: commandOf(asked, deps, details.adapter),
  };
}

/** Establish the adapter/translator contract before any program starts. */
async function withProfile(
  asked: PipeOptions,
  deps: PipeLaunchDeps,
  directory: string,
  run: (profile: Unopened) => Promise<number>,
): Promise<number> {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let adapter: PipeAdapter | undefined;
  let opened: Opened | undefined;
  try {
    const profile = launchProfileOf(asked, deps.env);
    const options = drivenOptions(asked, deps, { directory, adapter: profile.adapter });
    adapter = await openAdapter(profile.adapter, { owner: options.owner, signal });
    let spec = profile.translator;
    if (spec === undefined && adapter !== undefined) {
      spec = "filter";
    }
    opened = await translationOf(spec, adapter?.catalog ?? RAW, { options, signal });
    if (opened?.session.name === "passthrough" && SPEAKS_ALONE.has(profile.adapter)) {
      throw new Error(
        `passthrough and the ${String(profile.adapter)} adapter would both speak to the program; use another translator`,
      );
    }
    return await run({ ...options, adapter, opened });
  } finally {
    lifetime.abort();
    try {
      await opened?.session.close();
    } finally {
      await adapter?.driver.close();
    }
  }
}

export type { Unopened };
export { withProfile };
