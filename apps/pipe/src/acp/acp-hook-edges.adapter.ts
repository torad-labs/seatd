import type { AcpSessionDeps, ClaudeLaunchArgs } from "./acp.types.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { UnwitnessedRows } from "./acp-carried-unkept.adapter.ts";
import { createBunAcpConnection } from "./acp-channel.adapter.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import type { HookTable } from "./acp-hook-edge.types.ts";
import { childEnvWith } from "./acp-hook-env.policy.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";
import { readHookTable } from "./acp-hook-settings.adapter.ts";
import { withLaunchBindings } from "./acp-launch-bindings.adapter.ts";

/*
 * The Claude Code settings hooks of a `seatd-pipe --acp` process, and the `agy` it starts with what SessionStart's
 * hooks exported. `agy`'s environment is the translator's and the session's `hookEnv`, each stripped of the
 * translator's credentials before they are merged (`acp-hook-env.policy.ts`), so no hook can bring a credential back.
 */

const DEFAULT_TEMP_DIR = "/tmp";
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
  /**
   * Makes each `agy` connection its own launch witness (`acp-connection-witnesses.adapter.ts`), and holds the rows of
   * a connection that got none; with none given, launches are unwitnessed and no row outlives its connection.
   */
  readonly witnesses?: Pick<ConnectionWitnesses, "start" | "unwitnessed"> | undefined;
  /** The folder `agy` reads the session's MCP servers from (`acp-agy-registration.adapter.ts`); none without one. */
  readonly mcpFolder?: string | undefined;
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
  const startAgy: AcpSessionDeps["startAgy"] = (
    launch: ClaudeLaunchArgs,
    started?: { readonly hookEnv: Readonly<Record<string, string>> },
  ) => {
    // One environment for the witness and the `agy` it watches: its shims resolve the shells that `agy`'s PATH finds.
    const childEnv = childEnvWith(env, started?.hookEnv ?? {});
    const witness = options.witnesses?.start(childEnv);
    const opened = createBunAcpConnection(launch, {
      bridge,
      cwd,
      env: childEnv,
      witness,
      mcpFolder: options.mcpFolder,
    });
    const unwitnessed = (generation: string): UnwitnessedRows | undefined =>
      options.witnesses?.unwitnessed(generation);
    return Promise.resolve(withLaunchBindings(opened, { witness, unwitnessed, log: options.log }));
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
