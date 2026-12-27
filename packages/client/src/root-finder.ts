import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  chooseDefaultRoots,
  chooseNamedRoot,
  findingOfLookFailure,
  type ProofFinding,
  type RootRefusal,
  settleRoot,
} from "@seatd/protocol/root-folder";
import type { Environment } from "@seatd/protocol/variable-names";

/** The system's code on a failed look, when it gave one. */
function codeOf(lookError: unknown): string | undefined {
  if (typeof lookError !== "object" || lookError === null || !("code" in lookError)) {
    return undefined;
  }
  if (typeof lookError.code === "string") {
    return lookError.code;
  }
  return undefined;
}

/** What a failed look says for itself: an error's message, else the thrown value as text. */
function messageOf(lookError: unknown): string {
  if (lookError instanceof Error) {
    return lookError.message;
  }
  return String(lookError);
}

/** Whether the legacy root's host token is there. `Bun.file(...).stat()` follows a link, as the daemon's look does. */
async function findLegacyProof(path: string): Promise<ProofFinding> {
  try {
    const stats = await Bun.file(path).stat();
    if (stats.isFile()) {
      return { kind: "file" };
    }
    return { kind: "none" };
  } catch (lookError) {
    return findingOfLookFailure(codeOf(lookError), messageOf(lookError));
  }
}

/** The installed client's config: where it is, and what it holds. */
interface ClientConfig {
  readonly path: string;
  readonly config: unknown;
}

/**
 * The installed client's config, `client.json` in `$XDG_CONFIG_HOME/seatd` (else `~/.config/seatd`): undefined when
 * neither base is absolute or the file is absent. One that cannot be read is a refusal.
 */
async function readClientConfig(env: Environment): Promise<Result<ClientConfig | undefined, RootRefusal>> {
  let directory = env.XDG_CONFIG_HOME;
  if (directory?.startsWith("/") !== true) {
    const home = env.HOME?.trim();
    if (home?.startsWith("/") !== true) {
      return ok(undefined);
    }
    directory = `${home}/.config`;
  }
  const path = `${directory}/seatd/client.json`;
  try {
    return ok({ path, config: JSON.parse(await Bun.file(path).text()) });
  } catch (error) {
    if (isMissingFile(error)) {
      return ok(undefined);
    }
    return err({ kind: "unreadableProof", path, reason: fileErrorCause(error) });
  }
}

/**
 * The root the installed client's config names: undefined when there is no config, or it has no `root`. Unreadable
 * config and invalid roots are refusals, so a command never connects to a root it was not meant to.
 */
async function configuredClientRoot(env: Environment): Promise<Result<string | undefined, RootRefusal>> {
  const read = await readClientConfig(env);
  if (!read.ok) {
    return read;
  }
  if (read.value === undefined) {
    return ok(undefined);
  }
  const { path, config } = read.value;
  if (typeof config !== "object" || config === null || !("root" in config)) {
    return ok(undefined);
  }
  const { root } = config;
  if (typeof root !== "string") {
    return err({ kind: "unreadableProof", path, reason: "root must be an absolute path" });
  }
  if (!root.startsWith("/")) {
    return err({ kind: "relativeRoot", name: `${path} root`, value: root });
  }
  return ok(root);
}

/**
 * The daemon's root, found from an environment by the rule the daemon itself follows
 * (docs/cli-reference.md section 3): `SEATD_ROOT` or `TORAD_FLEET_ROOT`, else `~/.torad` when its host token
 * is there, else `$XDG_STATE_HOME/seatd`, else `~/.local/state/seatd`. A refusal, a conflict between
 * the root's two names among them, is returned for the caller to report.
 */
async function findRoot(env: Environment): Promise<Result<string, RootRefusal>> {
  const named = chooseNamedRoot(env);
  if (!named.ok) {
    return named;
  }
  if (named.value !== undefined) {
    return ok(named.value);
  }
  return await findDefaultRoot(env);
}

async function findDefaultRoot(env: Environment): Promise<Result<string, RootRefusal>> {
  const roots = chooseDefaultRoots(env);
  if (!roots.ok) {
    return roots;
  }
  return settleRoot(roots.value, await findLegacyProof(roots.value.legacyProof));
}

/**
 * The daemon's root for a command: `--root` as given, else the root the environment names (`SEATD_ROOT`), else the
 * installed client's `client.json`, else the root the daemon finds for itself (`findRoot`). The CLI and the web
 * gateway place the root by this one ordering, and report a refusal in the same words.
 */
async function resolveRuntimeRoot(input: {
  readonly rootFlag: string | undefined;
  readonly env: Environment;
}): Promise<Result<string, RootRefusal>> {
  if (input.rootFlag !== undefined) {
    return ok(input.rootFlag);
  }
  const named = chooseNamedRoot(input.env);
  if (!named.ok) {
    return named;
  }
  if (named.value !== undefined) {
    return ok(named.value);
  }
  const configured = await configuredClientRoot(input.env);
  if (!configured.ok) {
    return configured;
  }
  if (configured.value !== undefined) {
    return ok(configured.value);
  }
  return await findDefaultRoot(input.env);
}

/** True when the system said there is nothing at the path. Any other error means something is there. */
function isMissingFile(error: unknown): boolean {
  return codeOf(error) === "ENOENT";
}

/** Why a file call failed, in the system's own words and led by its code. */
function fileErrorCause(error: unknown): string {
  const message = messageOf(error);
  const code = codeOf(error);
  if (code === undefined || message.startsWith(code)) {
    return message;
  }
  return `${code}: ${message}`;
}

export { fileErrorCause, findRoot, isMissingFile, readClientConfig, resolveRuntimeRoot };
