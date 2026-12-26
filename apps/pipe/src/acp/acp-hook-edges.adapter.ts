import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { createAgyConnection } from "../adapters-v2/agy/agy-connection.adapter.ts";
import type { AcpSessionDeps } from "./acp.types.ts";
import { processAgyChildren } from "./acp-agy-children.adapter.ts";
import { ASIDE_WORKSPACE_MARK, ASIDE_WORKSPACE_MARK_TEXT } from "./acp-aside.policy.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { childEnvWith } from "./acp-hook-env.policy.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";
import { readHookSettings } from "./acp-hook-settings.adapter.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";

/*
 * The Claude Code settings hooks of a `seatd-pipe --agy` process, and the `agy` it starts with what SessionStart's
 * hooks exported. `agy`'s environment is the translator's and the session's `hookEnv`, each stripped of the
 * translator's credentials before they are merged (`acp-hook-env.policy.ts`), so no hook can bring a credential back.
 */

const DEFAULT_TEMP_DIR = "/tmp";
/** Why no `agy` is started: what it asks reaches the session through its private folder. */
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
  /** The real path a settings file is read at, or none for one in `agy`'s own tree. */
  resolve(path: string): Promise<string | undefined>;
}

/** The session's hooks, read once at start; none when no settings source has any. */
async function hookEdgesOf(
  options: HookProcessOptions,
): Promise<Pick<AcpSessionDeps, "hooks" | "hooksListing" | "startAgy">> {
  const { bridge, cwd, env } = options;
  const { table, listing } = await readHookSettings({
    cwd,
    configDir: options.configDir,
    homeDir: env.HOME,
    claudeArgs: bridge.restArgv,
    extraSettingsPaths: bridge.extraSettingsPaths,
    log: options.log,
    resolve: options.resolve,
  });
  const startAgy: AcpSessionDeps["startAgy"] = ({
    hookEnv,
    isAside,
  }: Parameters<AcpSessionDeps["startAgy"]>[0]) => {
    // One environment for the witness and the `agy` it watches: its shims resolve the shells that `agy`'s PATH finds.
    const childEnv = childEnvWith(env, hookEnv);
    const witness = options.witnesses.start(childEnv);
    if (witness === undefined) {
      return { connection: undefined, reason: NO_FOLDER };
    }
    let place: { readonly cwd?: string; readonly folders: readonly string[] } = {
      folders: [options.mcpFolder],
    };
    if (isAside === true) {
      const aside = `${witness.dir}/aside`;
      writePrivateFileSync(`${aside}/${ASIDE_WORKSPACE_MARK}`, ASIDE_WORKSPACE_MARK_TEXT);
      place = { cwd: aside, folders: [] };
    }
    const connection = createAgyConnection({
      binary: bridge.binary,
      ...place,
      env: childEnv,
      witness,
      bindings: launchBindingsOf(witness, options.log),
      children: processAgyChildren,
      agy: options.agy,
      log: options.log,
    });
    return { connection, reason: "" };
  };
  if (Object.keys(table).length === 0) {
    return { startAgy, hooks: undefined, hooksListing: listing };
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
    hooksListing: listing,
  };
}

export { hookEdgesOf };
