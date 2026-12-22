import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { releasePlatformOf } from "../../upgrade/release-assets.policy.ts";

/*
 * What a build says of itself when run here, asked of the build in its own folder before `seatd upgrade` puts it in
 * place: its version, the database schema its daemon opens, and whether its screen library loads beside it, the
 * library its daemon opens at start. A build this host cannot run (a C library older than its floor, the wrong
 * architecture), or whose library does not load, replaces nothing. A build that does not answer in time is ended.
 */

/** How long a build may take to answer `version`: it starts, reads its folder and prints one line. */
const TRIAL_TIMEOUT_SECONDS = 30;
const MS_PER_SECOND = 1000;
const TRIAL_TIMEOUT_MS: number = TRIAL_TIMEOUT_SECONDS * MS_PER_SECOND;

/** What a build said of itself. `schema` and `screenLibrary` are absent from a build that predates them. */
interface BuildFacts {
  readonly version: string;
  /** The archive platform it is of; absent where it names none a release is built for. */
  readonly platform?: string | undefined;
  readonly schema?: number | undefined;
  readonly screenLibrary?: { readonly isLoaded: boolean; readonly reason?: string | undefined } | undefined;
}

function causeOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function libraryOf(value: unknown): BuildFacts["screenLibrary"] {
  if (!isRecord(value) || typeof value.loads !== "boolean") {
    return undefined;
  }
  if (typeof value.reason === "string") {
    return { isLoaded: value.loads, reason: value.reason };
  }
  return { isLoaded: value.loads };
}

/** The facts in a `version --json` reply, or undefined when it names no version. */
function factsInReply(reply: unknown): BuildFacts | undefined {
  if (!(isRecord(reply) && isRecord(reply.result)) || typeof reply.result.version !== "string") {
    return undefined;
  }
  const { version, platform, arch, schema, screenLibrary } = reply.result;
  let named: number | undefined;
  if (typeof schema === "number" && Number.isInteger(schema)) {
    named = schema;
  }
  return {
    version: String(version),
    platform: releasePlatformOf(String(platform), String(arch)),
    schema: named,
    screenLibrary: libraryOf(screenLibrary),
  };
}

/** The first line a program wrote to its error stream, as ": line", or "" when it wrote none. */
function firstLine(stderr: string): string {
  const first = stderr.trim().split("\n")[0] ?? "";
  if (first === "") {
    return "";
  }
  return `: ${first}`;
}

/** Runs the build at `executable` as `seatd --json version` against `root`, where no daemon answers; what it said. */
async function buildFacts(
  executable: string,
  input: { readonly root: string; readonly env: Readonly<Record<string, string | undefined>> },
): Promise<Result<BuildFacts, string>> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([executable, "--json", "version", "--root", input.root], {
      env: { ...input.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: TRIAL_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch (error: unknown) {
    return err(`${executable} does not run here: ${causeOf(error)}`);
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (child.signalCode === "SIGKILL") {
    return err(`${executable} did not answer within ${TRIAL_TIMEOUT_SECONDS} seconds`);
  }
  if (exitCode !== 0) {
    return err(`${executable} does not run here: it exited ${exitCode}${firstLine(stderr)}`);
  }
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch (error: unknown) {
    return err(`${executable} printed no version: ${causeOf(error)}`);
  }
  const facts = factsInReply(reply);
  if (facts === undefined) {
    return err(`${executable} printed no version`);
  }
  return ok(facts);
}

export type { BuildFacts };
export { buildFacts };
