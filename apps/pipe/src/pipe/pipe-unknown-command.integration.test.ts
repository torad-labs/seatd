import { afterAll, expect, test } from "bun:test";
import { endOwned, ownChild, ownFolder } from "../acp/_acp-owned-processes.ts";

/*
 * A launcher asked for a command it cannot find says so and ends as a shell does. `--acp` was what the Claude Desktop
 * bridge for `agy` was started as before it was `--agy`, and a launcher that old still asks for it: it is told the
 * flag the bridge has now and that the bridge speaks no ACP, and the old flag starts nothing.
 */

afterAll(endOwned);

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const NOT_FOUND_EXIT = 127;

/** What the launcher wrote on standard error, and the code it ended with, asked for `command` alone. */
async function launched(command: string): Promise<{ readonly said: string; readonly code: number }> {
  const home = `/tmp/seatd-unknown-command-${crypto.randomUUID()}`;
  ownFolder(home);
  // The folder holds no program, so the launcher finds neither the command nor anything to start itself through.
  const child = Bun.spawn([process.execPath, "--no-env-file", PIPE, command], {
    cwd: home,
    env: Object.fromEntries([
      ["HOME", home],
      ["PATH", home],
      ["XDG_RUNTIME_DIR", home],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  ownChild(child);
  const said = await new Response(child.stderr).text();
  return { said, code: await child.exited };
}

test("an unknown command is said not to be found, and the bridge's former flag is told the flag it has now", async () => {
  const unknown = await launched("seatd-no-such-program");
  const former = await launched("--acp");

  expect(unknown.said).toContain("seatd-pipe: seatd-no-such-program: command not found");
  expect(unknown.said).not.toContain("--agy");
  expect(unknown.code).toBe(NOT_FOUND_EXIT);
  expect(former.said).toContain("seatd-pipe: --acp: command not found");
  expect(former.said).toContain(
    "The Claude Desktop bridge for agy is --agy, and it does not speak ACP to agy.",
  );
  expect(former.code).toBe(NOT_FOUND_EXIT);
});
