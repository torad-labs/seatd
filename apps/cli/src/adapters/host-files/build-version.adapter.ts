import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * Whether a build runs on this host, and which version it is, asked of the build itself: `seatd upgrade` runs a new
 * build this way before it replaces anything, so a build this host cannot run (a C library older than its floor, the
 * wrong architecture) replaces nothing, and a build that names another version than the release it came in is refused.
 */

function causeOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** The `result.version` of a `--json` reply, or undefined when the reply holds none. */
function versionInReply(reply: unknown): string | undefined {
  if (typeof reply !== "object" || reply === null || !("result" in reply)) {
    return undefined;
  }
  const { result } = reply;
  if (
    typeof result === "object" &&
    result !== null &&
    "version" in result &&
    typeof result.version === "string"
  ) {
    return result.version;
  }
  return undefined;
}

/** The version the executable reports, run as `seatd --json version` against `root`, where no daemon answers; or why not. */
async function versionOfBuild(
  executable: string,
  input: { readonly root: string; readonly env: Readonly<Record<string, string | undefined>> },
): Promise<Result<string, string>> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([executable, "--json", "version", "--root", input.root], {
      env: { ...input.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error: unknown) {
    return err(`${executable} does not run here: ${causeOf(error)}`);
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) {
    let said = "";
    const first = stderr.trim().split("\n")[0] ?? "";
    if (first !== "") {
      said = `: ${first}`;
    }
    return err(`${executable} does not run here: it exited ${exitCode}${said}`);
  }
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch (error: unknown) {
    return err(`${executable} printed no version: ${causeOf(error)}`);
  }
  const version = versionInReply(reply);
  if (version === undefined) {
    return err(`${executable} printed no version`);
  }
  return ok(version);
}

export { versionOfBuild };
