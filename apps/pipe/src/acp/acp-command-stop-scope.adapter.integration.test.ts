import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { here, stopNamed, stopsUnder, tokenNamed, watchNamed } from "./_acp-launch-stops-scene.ts";
import { heard, inScene, isProcessRunning, launchCall, ownGroup } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";

/*
 * A pid and a start name a process only in one pid space, on one boot. A stop on a live connection is told where its
 * folder's launches were recorded and which host it runs on, as a stop of a folder taken over is. With either fact
 * missing, on either side, or the two sides unlike, nothing is verified: the Stop is refused as unverified, the
 * command is sent no signal and runs on, and it is not watched. The command is a real shell under the real hook and
 * shim, verified by the host's own process reads, that says each signal it is sent.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Says the stop signal it is sent, and ends. */
const YIELDING = "trap 'echo term; exit 0' TERM; echo ready; while :; do sleep 0.05; done";
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 300;
const HERE = here();

const UNANSWERABLE: readonly {
  readonly label: string;
  readonly origin: FolderOrigin;
  readonly host: FolderOrigin;
}[] = [
  { label: "this host's boot is not known", origin: HERE, host: { ...HERE, bootId: undefined } },
  { label: "this host's pid space is not known", origin: HERE, host: { ...HERE, pidDomain: undefined } },
  {
    label: "the boot the launch was recorded on is not known",
    origin: { ...HERE, bootId: undefined },
    host: HERE,
  },
  {
    label: "the pid space the launch was recorded in is not known",
    origin: { ...HERE, pidDomain: undefined },
    host: HERE,
  },
  {
    // Two unknowns that happen to be equal are no match.
    label: "neither side knows its boot",
    origin: { ...HERE, bootId: undefined },
    host: { ...HERE, bootId: undefined },
  },
  {
    label: "neither side knows its pid space",
    origin: { ...HERE, pidDomain: undefined },
    host: { ...HERE, pidDomain: undefined },
  },
  {
    label: "the launch was recorded on another boot",
    // Named as a platform names a boot: text that is no boot's identity would be refused for that alone.
    origin: { ...HERE, bootId: "22222222-2222-4222-8222-222222222222" },
    host: HERE,
  },
  {
    label: "the launch was recorded in another pid space",
    origin: { ...HERE, pidDomain: "pid:[another]" },
    host: HERE,
  },
];

test("the host the tests run on says its boot and its pid space", () => {
  // Without both, every case below would be refused for the same reason and prove nothing of the fact it names.
  expect(HERE.bootId).toBeDefined();
  expect(HERE.pidDomain).toBeDefined();
});

test.each(UNANSWERABLE)(
  "when $label, a Stop of a command that runs is refused as unverified, sends no signal, and watches nothing",
  async ({ origin, host }) => {
    await inScene(PLAIN, async (scene) => {
      const shell = await launchCall(scene, { callId: "call-a", command: COUNTING });
      const said = heard(shell);
      await said.until("ready");
      const lines: string[] = [];
      const stops = stopsUnder({
        witnessDir: scene.witness.dir,
        facts: hostProcesses,
        origin,
        host,
        log: (line: string): void => {
          lines.push(line);
        },
      });
      expect(await stopNamed(stops, "call-a")).toEqual({ outcome: "unverified" });
      expect(watchNamed(stops, "call-a")).toBeUndefined();
      expect(lines.join("\n")).toContain("the boot or the pid space its launch was recorded in is not known");
      // No mark of a stop is left either: nothing was done to the launch.
      const token = tokenNamed(stops, "call-a");
      expect(typeof token).toBe("string");
      expect(await Bun.file(`${scene.witness.dir}/signalled/${token}`).exists()).toBe(false);
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(shell.pid)).toBe(true);
      // Ended by the test, and everything it said read to its end: it was sent no signal.
      ownGroup(process, shell)();
      expect((await said.rest()).split("\n").filter((line) => line === "term")).toEqual([]);
      stops.close();
    });
  },
);

test("recorded on this host and asked on it, with boot and pid space known, the same Stop signals the command once", async () => {
  await inScene(PLAIN, async (scene) => {
    const shell = await launchCall(scene, { callId: "call-a", command: YIELDING });
    const said = heard(shell);
    await said.until("ready");
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      origin: HERE,
      host: HERE,
    });
    expect(await stopNamed(stops, "call-a")).toEqual({ outcome: "stopped" });
    expect((await said.rest()).split("\n").filter((line) => line === "term")).toHaveLength(1);
    stops.close();
  });
});
