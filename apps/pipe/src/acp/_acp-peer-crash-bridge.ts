import { ownChild } from "./_acp-owned-processes.ts";
import { type Ending, endingOf } from "./_acp-wait.ts";

/*
 * The bridges of the crash-and-reopen cases (`_acp-peer-crash-scene.ts`) and of the seated ones
 * (`_acp-peer-seated-scene.ts`), and what each writes to Desktop.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** The runtime this scene spawns the bridge on, as `_remote-ssh-fixture.ts` reaches it. */
const RUNTIME: string = Bun.argv[0] ?? "bun";
/** The bridge on the `agy` its PATH finds first, the stand-in of the case. `env` is added to its environment. */
function translator(
  root: string,
  args: readonly string[],
  env: readonly (readonly [string, string])[] = [],
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const child = Bun.spawn({
    cmd: [RUNTIME, PIPE, "--agy", ...args],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", `${root}/bin:${Bun.env.PATH ?? "/usr/bin:/bin"}`],
      ...env,
    ]),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // Owned in the statement that starts it: a test the runner gives up on still has its bridge ended.
  ownChild(child);
  return child;
}

/** What the bridge has written to Desktop, and what ends a wait on it: the bridge having exited, with what it said. */
function said(child: Bun.Subprocess<"pipe", "pipe", "pipe">): { text(): string; readonly ending: Ending } {
  const chunks: string[] = [];
  const reading = (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      chunks.push(new TextDecoder().decode(chunk));
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  // A line the bridge wrote just before it exited is in `text()` before the wait says it never saw it.
  return { text: (): string => chunks.join(""), ending: endingOf(child, { readers: [reading] }) };
}

async function ended(child: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
}

export { ended, said, translator };
