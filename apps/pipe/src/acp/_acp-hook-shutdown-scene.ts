import { ownChild } from "./_acp-owned-processes.ts";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";

/*
 * The held-turn translator of the hook shutdown cases: a real `seatd-pipe --agy` on an `agy` that never answers a
 * message, what it writes to Desktop, and the FIFO that stands in for a transcript on a hung disk.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** The runtime this scene spawns the bridge on, as `_acp-peer-crash-scene.ts` reaches it. */
const RUNTIME: string = Bun.argv[0] ?? "bun";

/** A translator on an `agy` that never answers a message, so a turn stays open while its transcript is written. */
function heldTurnTranslator(
  root: string,
  agy: string,
  session: string,
): Bun.Subprocess<"pipe", "pipe", "ignore"> {
  const child = Bun.spawn({
    cmd: [RUNTIME, PIPE, "--agy", `--agy-bin=${agy}`, `--session-id=${session}`],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  ownChild(child);
  return child;
}

/** Everything `child` writes to stdout, as it comes. */
function heard(child: Bun.Subprocess<"pipe", "pipe", "ignore">): { text(): string } {
  const said: string[] = [];
  void (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      said.push(new TextDecoder().decode(chunk));
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  return { text: (): string => said.join("") };
}

/** Puts a FIFO no one opens to read at the session's transcript, its folder's links resolved as the bridge does. */
async function stallTranscript(root: string, session: string): Promise<void> {
  const project = (await Bun.$`/bin/sh -c ${'cd "$1" && pwd -P'} sh ${`${root}/project`}`.text()).trim();
  const transcript = `${root}/.claude/projects/${claudeProjectFolderOf(project)}/${session}.jsonl`;
  const folder = transcript.slice(0, transcript.lastIndexOf("/"));
  await Bun.$`mkdir -p ${folder} && rm -f ${transcript} && mkfifo ${transcript}`.quiet();
}

export { heard, heldTurnTranslator, stallTranscript };
