import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { controlLine } from "./_acp-fake.ts";
import { agyLogIn, agysIn, hasAgyDone, layFakeAgy } from "./_acp-fake-agy-control.adapter.ts";
import type { FakeAgyPlan } from "./_acp-fake-agy-wire.adapter.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { type LauncherIdentity, launcherFlagsOf } from "./acp-launcher-identity.policy.ts";

/*
 * A real `seatd-pipe --agy` whose launcher dies. The launcher here is a process of the test's own that the translator
 * is told of as a launcher tells it (`--agy-launcher`), and the translator's parent is the test, which lives on: so
 * the translator's parent never changes, as it does not when a wrapper stands between a launcher and its translator,
 * and its input stays open. Only the host's answer for the launcher's pid can tell it the launcher is gone.
 *
 * The `agy` it starts ignores SIGTERM and stays after its input ends, as one slow to end does: nothing but a kill ends
 * it. That it is gone, and the translator with it, is asked of the system. Nothing waits a count of milliseconds; what
 * a test starts is ended by its own `finally`, and by the file's `afterAll` when Bun timed the test out first
 * (`_acp-owned-processes.ts`). An `agy` that outlives a failed test ends with the test's folder.
 */

afterAll(endOwned);

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const TEST_TIMEOUT_MS = 20_000;
const GONE = "seatd-pipe: the launcher is gone; closing the session";

type Translator = Bun.Subprocess<"pipe", "ignore", "pipe">;
function isEnded(child: Translator): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** A process of the test's own that a translator is told is its launcher, and which life of its pid it is. */
function standInLauncher(ends: End[]): { readonly identity: LauncherIdentity; die(): Promise<void> } {
  const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  ends.push(ownChild(child));
  const read = hostProcesses()?.identity(child.pid);
  if (read?.kind !== "known") {
    throw new Error("the host did not answer for a process the test started");
  }
  return {
    identity: { pid: child.pid, start: read.value.start },
    // Killed and reaped: no process has its pid when this settles.
    die: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

/** A launched translator told that `launcher` started it, whose `agy` does what `plan` says, asked to initialize. */
async function translatorUnder(
  root: string,
  how: { readonly ends: End[]; readonly launcher: LauncherIdentity; readonly plan: FakeAgyPlan },
): Promise<Translator> {
  await Bun.$`mkdir -p ${root}/project`.quiet();
  const flags = [
    `--agy-bin=${await layFakeAgy(root, how.plan)}`,
    ...launcherFlagsOf({ launcher: how.launcher }),
    "--stands-in-for=/usr/bin/claude",
  ];
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--agy", ...flags],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["TMPDIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  how.ends.push(ownChild(child));
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  return child;
}

async function agyPidIn(root: string): Promise<number> {
  const [agy] = await agysIn(root);
  if (agy === undefined) {
    throw new Error("no agy runs");
  }
  return agy.pid;
}

/** Runs `body` in a folder of the test's own, and ends everything registered with it. */
async function inWorld(body: (root: string, ends: End[]) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-acp-launcher-death-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(root)];
  try {
    await body(root, ends);
  } finally {
    endEach(ends);
  }
}

test.each([
  { label: "has a session open", plan: { isDeaf: true }, reached: "opened" },
  {
    label: "is still opening its agy, which never says that it is ready",
    plan: { isDeaf: true, isMute: true },
    reached: "started",
  },
] as const)(
  "a translator that $label when its launcher dies kills its agy and ends, though its parent lives and its input is open",
  async ({ plan, reached }) => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, { ends, launcher: launcher.identity, plan });
      await waitFor(
        async () => (await hasAgyDone(root, reached)) && (await agysIn(root)).length > 0,
        `agy having ${reached}`,
        () => isEnded(child),
      );
      const agy = await agyPidIn(root);
      expect(isProcessRunning(agy)).toBe(true);
      await launcher.die();
      await child.exited;
      // It ignores SIGTERM and stays past its input's end: it is gone because it was killed.
      await waitFor(
        () => !isProcessRunning(agy),
        "agy gone",
        () => false,
      );
      expect(await new Response(child.stderr).text()).toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);

test.each([
  { label: "died before the translator read anything", life: "dead" },
  { label: "is by now another life of its pid", life: "another" },
] as const)(
  "a translator whose launcher $label ends at once and starts no agy, though its parent lives",
  async ({ life }) => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      let told = launcher.identity;
      if (life === "dead") {
        await launcher.die();
      } else {
        // The pid still names a process, of another start: as a pid given again to a new process does.
        told = { pid: told.pid, start: `${told.start}1` };
      }
      const child = await translatorUnder(root, { ends, launcher: told, plan: {} });
      await child.exited;
      expect(await new Response(child.stderr).text()).toContain(GONE);
      expect(await agyLogIn(root)).toEqual([]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a translator whose launcher lives is not closed for it: its input's end closes it, and its agy is asked to end as ever",
  async () => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, {
        ends,
        launcher: launcher.identity,
        plan: {},
      });
      await waitFor(
        () => hasAgyDone(root, "opened"),
        "agy open",
        () => isEnded(child),
      );
      const agy = await agyPidIn(root);
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      await waitFor(
        () => !isProcessRunning(agy),
        "agy gone",
        () => false,
      );
      expect(await new Response(child.stderr).text()).not.toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a translator that is closing its session when its launcher dies kills the agy it was waiting on and ends",
  async () => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, {
        ends,
        launcher: launcher.identity,
        plan: { isDeaf: true },
      });
      await waitFor(
        () => hasAgyDone(root, "opened"),
        "agy open",
        () => isEnded(child),
      );
      const agy = await agyPidIn(root);
      // The translator's input ends while its launcher lives: it closes its session and asks `agy` to end, which
      // has read its own input's end and stays, so the session the translator has let go of is still closing.
      await child.stdin.end();
      await waitFor(
        () => hasAgyDone(root, "input ended"),
        "agy's input ended",
        () => isEnded(child),
      );
      expect(isProcessRunning(agy)).toBe(true);
      await launcher.die();
      await child.exited;
      await waitFor(
        () => !isProcessRunning(agy),
        "agy gone",
        () => false,
      );
      expect(await new Response(child.stderr).text()).toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a translator whose input ends does not leave behind an agy that stays: it ends once agy is gone",
  async () => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, {
        ends,
        launcher: launcher.identity,
        plan: { isDeaf: true },
      });
      await waitFor(
        () => hasAgyDone(root, "opened"),
        "agy open",
        () => isEnded(child),
      );
      const agy = await agyPidIn(root);
      // The launcher lives throughout. `agy` ignores the request to end and stays past its input's end.
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      // The translator has ended, so `agy` has: it was not left to run on behind it.
      expect(isProcessRunning(agy)).toBe(false);
      expect(await new Response(child.stderr).text()).not.toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);
