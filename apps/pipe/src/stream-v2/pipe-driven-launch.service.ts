import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { envDenylistOf, isDenied, isSeatdOwnKey, isSeatIdentityKey } from "@seatd/protocol/seatd-environment";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Environment } from "@seatd/protocol/variable-names";
import { writePrivateJsonAtomic } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import { createRelay } from "../pipe/pipe-relay.service.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { exitCodeOf } from "../pipe/pipe-relayed-run.service.ts";
import type { PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import { type OpenTranslatorResult, openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { selectTranslator } from "../translators-v2/pipe-translator-profile.adapter.ts";
import { catalogBody, subscriptionFor } from "./pipe-launch-profile.adapter.ts";
import { LiveDriver } from "./pipe-live-driver.service.ts";
import { nativeInput } from "./pipe-native-input.service.ts";
import { openPipeStreamV2, type PipeStreamV2Session } from "./pipe-stream-v2.service.ts";
import { Translation } from "./pipe-translate.service.ts";
import { followUsage } from "./pipe-usage.service.ts";

const RAW: AdapterCatalog = {
  adapter: "raw",
  revision: "1",
  interfaces: ["process@1"],
  facts: {},
  actions: { input: { type: "object", required: ["text"] }, interrupt: { type: "object" } },
  evidenceKinds: ["process"],
};
type Opened = Extract<OpenTranslatorResult, { ok: true }>;

function environment(env: Environment): Record<string, string> {
  const deny = envDenylistOf(env);
  if (!deny.ok) {
    throw new Error(deny.error);
  }
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => {
      const [name, value] = entry;
      return (
        value !== undefined &&
        (!isSeatdOwnKey(name) || isSeatIdentityKey(name)) &&
        !isDenied(name, deny.value)
      );
    }),
  );
}

interface DrivenOptions {
  directory: string;
  source: string;
  owner: string;
  episode: string;
  argv: string[];
  isManaged: boolean;
  hasProfile: boolean;
  signal: AbortSignal;
}

async function translationOf(
  spec: unknown,
  catalog: AdapterCatalog,
  options: DrivenOptions,
): Promise<Opened | undefined> {
  if (options.isManaged || spec === undefined) {
    return undefined;
  }
  const translator = await selectTranslator(spec, options.signal, catalog.adapter);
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

type Configured = DrivenOptions & { adapter: PipeAdapter | undefined; opened: Opened | undefined };
interface Link {
  live: PipeChild;
  stream: PipeStreamV2Session;
  deps: PipeRunDeps;
  translation: Translation | undefined;
  fail(error: unknown): void;
}
function handlesInput(options: Configured): boolean {
  return (
    options.adapter !== undefined ||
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
async function session(link: Link, options: Configured): Promise<number> {
  const { live, stream, deps, translation, fail } = link;
  const { adapter, isManaged } = options;
  deps.onSignal((signal: string) => {
    if (!options.hasProfile || signal !== "SIGHUP") {
      live.signal(signal);
    }
  });
  let driver: LiveDriver | undefined;
  if (live.input === undefined) {
    throw new Error("missing driver input");
  }
  if (adapter !== undefined) {
    driver = new LiveDriver(adapter, stream, { input: live.input, pid: live.pid, fail });
    stream.actions.driver.protocol = driver;
    followUsage(driver, options.directory);
    await driver.initialize();
  }
  if (!isManaged && handlesInput(options) && translation !== undefined) {
    if (driver === undefined) {
      stream.actions.bindRelayInsert(createRelay(live.input).insertManaged);
    }
    if (driver !== undefined && translation.session.name === "passthrough") {
      void nativeInput(deps.callerInput(), driver).catch(fail);
    } else {
      void translation
        .client(deps.callerInput())
        .then(() => endClientInput(driver, live), fail)
        .catch(fail);
    }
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
  if (driver !== undefined && !driver.isReady) {
    throw new Error("child exited before adapter readiness");
  }
  return code;
}

async function drive(deps: PipeRunDeps, stream: PipeStreamV2Session, options: Configured): Promise<number> {
  const { opened, adapter, argv } = options;
  let child: PipeChild | undefined;
  let failure: unknown;
  function fail(error: unknown): void {
    failure ??= error;
    child?.signal("SIGKILL");
  }
  let translation: Translation | undefined;
  let code: number | undefined;
  try {
    if (adapter !== undefined) {
      writePrivateJsonAtomic(`${options.directory}/catalog.json`, adapter.catalog);
    }
    child = stream.start(argv, {
      cwd: deps.cwd,
      env: environment(deps.env),
      isRelayed: handlesInput(options),
      isStdoutRelayed: adapter !== undefined || opened !== undefined,
    });
    if (opened !== undefined) {
      translation = new Translation(opened.session, stream, fail);
      translation.start(adapter?.catalog ?? RAW, opened.initial);
    }
    code = await session({ live: child, stream, deps, translation, fail }, options);
    if (failure !== undefined) {
      throw failure;
    }
    return code;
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
      detail: "driver did not settle",
    });
    code = 1;
    throw error;
  } finally {
    try {
      await stream.close(code);
    } finally {
      await translation?.close();
    }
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
    processes: deps.processes,
    isDriven: options.adapter !== undefined,
    hasTranslator: options.opened !== undefined,
    isManaged,
    catalog: catalogBody(catalog),
    ...(!isManaged && { callerInput: deps.callerInput }),
  });
}
function drivenOptions(
  asked: PipeOptions,
  deps: PipeRunDeps,
  details: { directory: string; signal: AbortSignal },
): DrivenOptions {
  const { env } = deps;
  const isManaged = asked.managedV2 !== undefined;
  let source = asked.source ?? crypto.randomUUID();
  let episode = source;
  if (isManaged) {
    source = env[SEATD_VARIABLE.managedSource.current] ?? source;
    episode = env[SEATD_VARIABLE.managedEpisode.current] ?? source;
  }
  const command = deps.resolve(asked.command);
  if (command === undefined) {
    throw new Error("program not found");
  }
  return {
    ...details,
    source,
    episode,
    owner: asked.name ?? "host",
    isManaged,
    argv: [command, ...asked.args],
    hasProfile: asked.pipeProfile !== undefined,
  };
}

async function launchDriven(asked: PipeOptions, directory: string, deps: PipeRunDeps): Promise<number> {
  const lifetime = new AbortController();
  try {
    const options = drivenOptions(asked, deps, { directory, signal: lifetime.signal });
    const { subscription, translator } = subscriptionFor(asked, deps);
    let adapter: PipeAdapter | undefined;
    let opened: Opened | undefined;
    try {
      adapter = await subscription.open(options.owner, lifetime.signal);
      const catalog = adapter?.catalog ?? RAW;
      let spec = translator;
      if (spec === undefined && adapter !== undefined) {
        spec = "filter";
      }
      opened = await translationOf(spec, catalog, options);
      const stream = openStream(deps, { ...options, adapter, opened });
      return await drive(deps, stream, { ...options, adapter, opened });
    } finally {
      subscription.close();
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
