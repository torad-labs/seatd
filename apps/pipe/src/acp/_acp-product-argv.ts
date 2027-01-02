import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { REPOSITORY } from "./_acp-product-build.adapter.ts";

/* How the packaged launcher is started for a Gemini session of a product test (`_acp-product-world.adapter.ts`). */

const HARNESS_MAP = `${REPOSITORY}fixtures/splice-harness-map/desktop-harnesses.v1.json`;
const GEMINI_MODEL = "claude-antigravity--gem-4-neon";

interface LaunchOptions {
  /** Desktop's arguments after the ones every session has; `--resume` or `--session-id` among them. */
  readonly sessionArgs?: readonly string[];
  /** The launcher is asked for its events (`--events`), as one an observer watches is: it then holds its program's output. */
  readonly isObserved?: boolean;
  /** Desktop is served by the `desktop` translator over agy's own adapter, and not by the bridge that draws for it. */
  readonly isTranslated?: boolean;
}

interface Launch {
  readonly argv: string[];
  /** The folder the launcher is to make for its events: new, and in the tree. */
  readonly eventsDir: string | undefined;
}

/** The launcher's command line as Desktop writes it for a Gemini session, its own options first. */
function desktopArgv(
  pipe: string,
  root: string,
  given: { readonly sessionArgs: readonly string[]; readonly eventsDir: string | undefined },
): string[] {
  const { sessionArgs } = given;
  const claudeArgs = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
  const permissionArgs = ["--permission-prompt-tool", "stdio", "--permission-mode", "default"];
  let observed: string[] = [];
  if (given.eventsDir !== undefined) {
    observed = ["--events", given.eventsDir];
  }
  return [
    pipe,
    ...observed,
    "--harness-map",
    HARNESS_MAP,
    "--",
    `${root}/bin/claude`,
    ...claudeArgs,
    ...permissionArgs,
    "--model",
    GEMINI_MODEL,
    ...sessionArgs,
  ];
}

/** The launcher's command line for the same session through agy's adapter. */
function translatedArgv(pipe: string, root: string): string[] {
  const route = ["--stream-v2", `${root}/journal`, "--adapter", "agy", "--translator", "desktop"];
  return [pipe, ...route, "--", `${root}/bin/agy`, "--model", GEMINI_MODEL];
}

/** Every folder is named by the tree's real path, since the launcher takes none that a link leads to. */
async function launchOf(pipe: string, root: string, options: LaunchOptions): Promise<Launch> {
  const real = (await realPathOf(root)) ?? root;
  if (options.isTranslated === true) {
    return { argv: translatedArgv(pipe, real), eventsDir: undefined };
  }
  const { sessionArgs = ["--session-id", crypto.randomUUID()] } = options;
  let eventsDir: string | undefined;
  if (options.isObserved === true) {
    eventsDir = `${real}/events`;
  }
  return { argv: desktopArgv(pipe, root, { sessionArgs, eventsDir }), eventsDir };
}

export type { LaunchOptions };
export { GEMINI_MODEL, HARNESS_MAP, launchOf };
