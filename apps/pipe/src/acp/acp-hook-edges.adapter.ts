import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { createAgyConnection } from "../adapters-v2/agy/agy-connection.adapter.ts";
import type { AcpSessionDeps, ClaudeLaunchArgs } from "./acp.types.ts";
import { processAgyChildren } from "./acp-agy-children.adapter.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import type { HookTable } from "./acp-hook-edge.types.ts";
import { childEnvWith } from "./acp-hook-env.policy.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";
import { readHookTable } from "./acp-hook-settings.adapter.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";

/*
 * The Claude Code settings hooks of a `seatd-pipe --agy` process, and the `agy` it starts with what SessionStart's
 * hooks exported. `agy`'s environment is the translator's and the session's `hookEnv`, each stripped of the
 * translator's credentials before they are merged (`acp-hook-env.policy.ts`), so no hook can bring a credential back.
 */

const DEFAULT_TEMP_DIR = "/tmp";
/** Why no `agy` is started: what it says and asks reaches the session through its transcript and its private folder. */
const UNREAD = "--agy-reads=off keeps seatd from the transcript an agy session is shown from";
const NO_FOLDER =
  "no private folder could be made for the session's hooks in the runtime folder, TMPDIR or /tmp";
const TRAILING_SLASHES = /\/+$/u;

/** Candidate folders for a `CLAUDE_ENV_FILE`'s private folder, in order of preference, absolute and deduplicated. */
function runtimeFoldersOf(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const folders: string[] = [];
  for (const raw of [env.XDG_RUNTIME_DIR, env.TMPDIR, DEFAULT_TEMP_DIR]) {
    if (raw?.startsWith("/") === true) {
      const normalized = raw.replace(TRAILING_SLASHES, "") || "/";
      if (!folders.includes(normalized)) {
        folders.push(normalized);
      }
    }
  }
  return folders;
}

interface HookProcessOptions {
  readonly bridge: AcpBridgeConfig;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configDir: string | undefined;
  readonly agy: AgyState;
  /** Makes each `agy` connection its own launch witness (`acp-connection-witnesses.adapter.ts`). */
  readonly witnesses: Pick<ConnectionWitnesses, "start">;
  /** The folder `agy` reads the session's MCP servers from (`acp-agy-registration.adapter.ts`). */
  readonly mcpFolder: string;
  transcriptPathOf(sessionId: string): string | undefined;
  log(line: string): void;
  /** The real path a settings file is read at, or none when it may not be read (`--agy-reads=off`). */
  resolve(path: string): Promise<string | undefined>;
}

/** The session's hooks, read once at start; none when no settings source has any. */
async function hookEdgesOf(options: HookProcessOptions): Promise<Pick<AcpSessionDeps, "hooks" | "startAgy">> {
  const { bridge, cwd, env } = options;
  const table: HookTable = await readHookTable({
    cwd,
    configDir: options.configDir,
    homeDir: env.HOME,
    claudeArgs: bridge.restArgv,
    extraSettingsPaths: bridge.extraSettingsPaths,
    log: options.log,
    resolve: options.resolve,
  });
  const startAgy = (
    launch: ClaudeLaunchArgs,
    { hookEnv }: { readonly hookEnv: Readonly<Record<string, string>> },
  ): ReturnType<AcpSessionDeps["startAgy"]> => {
    if (!options.agy.canRead) {
      return { connection: undefined, reason: UNREAD };
    }
    // One environment for the witness and the `agy` it watches: its shims resolve the shells that `agy`'s PATH finds.
    const childEnv = childEnvWith(env, hookEnv);
    const witness = options.witnesses.start(childEnv);
    if (witness === undefined) {
      return { connection: undefined, reason: NO_FOLDER };
    }
    const connection = createAgyConnection({
      binary: bridge.binary,
      cwd,
      env: childEnv,
      folders: [...launch.addDirs, options.mcpFolder],
      witness,
      bindings: launchBindingsOf(witness, options.log),
      children: processAgyChildren,
      agy: options.agy,
      log: options.log,
    });
    return { connection, reason: "" };
  };
  if (Object.keys(table).length === 0) {
    return { startAgy, hooks: undefined };
  }
  const runner = createHookRunner({ cwd, parentEnv: env, tempDirs: runtimeFoldersOf(env) });
  const override = Number(env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS);
  let sessionEndOverrideMs: number | undefined;
  if (Number.isFinite(override) && override > 0) {
    sessionEndOverrideMs = override;
  }
  return {
    startAgy,
    hooks: { table, runner, transcriptPathOf: options.transcriptPathOf, sessionEndOverrideMs },
  };
}

export { hookEdgesOf };
