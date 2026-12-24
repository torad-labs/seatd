import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { unaskedFaults } from "./_acp-stop-claims.ts";
import { startJob } from "./_acp-stop-commands.ts";
import { notingCommand } from "./_acp-stop-jobs.ts";
import { heldPromptsOf, inSession } from "./_acp-stop-scene.ts";
import { behindLauncher, outliving } from "./_acp-stop-session-scene.ts";

/*
 * The launcher killed while its program is observed. A launcher asked for its events (`--events`) starts its
 * program through the observation, which holds what the program writes. The translator such a launcher starts for a
 * Gemini session is told which process its launcher is, as any is, and when that launcher is killed it loses the
 * reader of its output along with it. It must then end as the translator of a launcher that observes nothing does:
 * itself and its `agy` within the bound, and the command its turn started neither ended nor signalled.
 *
 * Both launchers are the packaged `seatd-pipe`, started as Claude Desktop starts it (`_acp-product-world.adapter.ts`),
 * and killed alone: nothing they started is signalled by the test. The one that observes nothing is the control.
 */

const TEST_TIMEOUT_MS = 60_000;
/**
 * How long the translator and its `agy` may outlive a launcher that was killed: twice the five seconds the
 * launcher itself gives a translator it is ending.
 */
const OUTLIVE_BOUND_MS = 10_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

/** The command line the process was started with, asked of the system. */
function commandLineOf(pid: number): string {
  const listed = Bun.spawnSync(["ps", "-o", "args=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  if (listed.exitCode !== 0) {
    throw new Error(`ps did not list process ${pid}: ${listed.stderr.toString().trim()}`);
  }
  return listed.stdout.toString().trim();
}

test.each([
  { label: "publishes its events", isObserved: true },
  { label: "observes nothing", isObserved: false },
])(
  "the translator of a launcher that $label is told that launcher, and ends with its agy within a bound once the launcher is killed",
  async ({ isObserved }) => {
    await inSession(
      async (session) => {
        const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
        // The turn is open, as when Desktop kills the CLI mid-turn: `agy` still holds the person's message.
        expect(await heldPromptsOf(session)).toHaveLength(1);
        const behind = await behindLauncher(session);
        const translators = [...behind].filter(([, what]) => what === "the translator").map(([pid]) => pid);
        expect(translators).toHaveLength(1);
        // The launcher that started it is the process it was told of: the one about to be killed.
        const told = translators.map(commandLineOf);
        expect(told.map((line) => line.includes(` --agy-launcher=${session.world.launcherPid}.`))).toEqual([
          true,
        ]);
        // The launcher that publishes its events has made their folder and its socket; the other has none.
        const { eventsDir } = session.world;
        expect(eventsDir !== undefined).toBe(isObserved);
        expect(eventsDir !== undefined && peerPathExists(`${eventsDir}/events.sock`)).toBe(isObserved);

        session.world.killLauncher();
        // Nobody is left to read them or to answer them: neither goes on past the bound.
        expect(await outliving(behind, OUTLIVE_BOUND_MS)).toEqual([]);
        // Nobody pressed Stop: the command the turn started is ended and signalled by nothing.
        expect(await unaskedFaults(session, left.job)).toEqual([]);
      },
      { isObserved },
    );
  },
);
