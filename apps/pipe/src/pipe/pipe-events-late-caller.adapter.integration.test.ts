import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../acp/_acp-owned-processes.ts";
import { LAUNCHER_LIMIT_MS, launcherScene } from "./_pipe-launcher-scene.adapter.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";

/*
 * A caller that reads its launcher's stdout only after the child has died still receives every byte the child wrote.
 * The caller is a process of its own, since Bun drains a child's stdout as it arrives, and it waits for the child's
 * death through the gate: a pipe only the child holds open, which closes when the child ends and not before. A
 * launcher that ends without the child ever holding it opens it on the way out, so the caller is never left waiting.
 * It then waits out the launcher's grace for a silent stream, and reads.
 *
 * This shows that nothing is cut by the clock between the death and a read that comes later than the grace, through
 * the real launcher. It does not show how long the grace is or what it counts: `pipe-child-capture.adapter.test.ts`
 * holds that on a clock the test moves.
 */

afterAll(endOwned);

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const CHUNK_BYTES = 512;
const MS_PER_SECOND = 1000;
// The room the launcher is given to see the child die before the caller reads.
const SEE_DEATH_MS = 500;
const LATE_SECONDS: number = (DEFAULT_DRAIN_GRACE_MS + SEE_DEATH_MS) / MS_PER_SECOND;

/** The caller: the launcher's stdout goes to a reader that opens the gate, sees it close, waits, then reads. A launcher
 * that ends without the child ever holding the gate opens it itself on the way out, which lets the reader go. */
function lateReader(gate: string): string {
  return `{ "$0" "$@"; exec 8<>"${gate}"; } | (read _ < "${gate}"; sleep ${LATE_SECONDS}; cat)`;
}

/** Fills every pipe between the child and a caller that is not reading, counting whole chunks in
 * `count`, then exits while the last of them still wait in the child's own pipe. One chunk is at
 * most PIPE_BUF, so a write is whole or absent. The child holds the gate's write end from its first act
 * to its last, and its writer lets it go at once, so the gate closes when the child ends. */
function fillProgram(options: { readonly count: string; readonly gate: string }): string {
  const { count, gate } = options;
  return `
exec 9>"${gate}"
(
  exec 9>&-
  trap 'stop=1' USR1
  n=0
  while [ -z "$stop" ] && printf '%0${CHUNK_BYTES}d' 0; do n=$((n + 1)); echo "$n" > "${count}"; done
) 2>/dev/null &
w=$!
prev=
while :; do
  sleep 0.3
  cur=$(cat "${count}" 2>/dev/null)
  if [ -n "$cur" ] && [ "$cur" = "$prev" ]; then break; fi
  prev=$cur
done
kill -USR1 "$w"; sleep 0.2; kill "$w" 2>/dev/null; wait "$w" 2>/dev/null
exit 0
`;
}

test(
  "a caller that reads late receives every byte the child wrote before it exited",
  async () => {
    const scene = await launcherScene("late");
    const gate = `${scene.folder}/gate`;
    const count = `${scene.folder}/count`;
    const made = Bun.spawnSync(["/usr/bin/mkfifo", gate]);
    expect(made.exitCode).toBe(0);
    const env: Record<string, string> = {};
    env.PATH = "/usr/bin:/bin";
    env.XDG_STATE_HOME = scene.stateHome;
    const launcher = scene.led(
      Bun.spawn(
        [
          "/bin/sh",
          "-c",
          lateReader(gate),
          process.execPath,
          ENTRY,
          "--root",
          `${scene.folder}/absent`,
          "--events",
          scene.events,
          "--",
          "/bin/sh",
          "-c",
          fillProgram({ count, gate }),
        ],
        { env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      ),
    );
    try {
      const stdout = await new Response(launcher.stdout).bytes();
      expect(await launcher.exited).toBe(0);
      const chunks = Number(await Bun.file(count).text());
      expect(chunks).toBePositive();
      expect(stdout.byteLength).toBe(chunks * CHUNK_BYTES);
    } finally {
      scene.end();
    }
  },
  LAUNCHER_LIMIT_MS,
);
