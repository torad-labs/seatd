import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { inFolder } from "../adapters/host-files/_driven-scene.ts";
import { env, sender, source } from "../adapters/host-files/_managed-launch.ts";

/* A launcher told to stop while it starts its program, and what it leaves for a daemon that it did not outlive. */

const LAUNCHER = Bun.fileURLToPath(new URL("./_stopped-launcher.adapter.ts", import.meta.url));
/** It ends at the end of its input too, so a launcher that dies of its signal leaves nothing running. */
const PROGRAM = "/bin/cat";
const RECORDED = "--record-program";
const TERM_EXIT = 143;

interface Ended {
  readonly exitCode: number | null;
  readonly signalCode: Bun.Subprocess["signalCode"];
  /** What it wrote down of its program. */
  readonly record: unknown;
}

/** Tells a launcher to stop at `moment` of its start, and answers how it ended. */
async function stoppedAt(
  moment: "listening" | "started",
  { program, flags }: { readonly program: string; readonly flags: readonly string[] },
): Promise<Ended> {
  return await inFolder(async (root) => {
    const asked = ["--managed-v2", `${root}/run`, "--name", sender, "--root", root, ...flags];
    const launcher = Bun.spawn([process.execPath, LAUNCHER, moment, ...asked, "--", program], {
      cwd: root,
      env: { ...env, [SEATD_VARIABLE.managedSource.current]: source },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await launcher.exited;
      const { exitCode, signalCode } = launcher;
      const saved = Bun.file(`${root}/run/program.json`);
      let record: unknown;
      if (await saved.exists()) {
        record = await saved.json();
      }
      return { exitCode, signalCode, record };
    } finally {
      launcher.kill("SIGKILL");
      await launcher.exited;
    }
  });
}

test.each([
  ["as soon as the launcher hears signals", "listening"],
  ["as soon as its program is there", "started"],
] as const)(
  "a stop that comes %s reaches the program, and is written down with its end",
  async (_when, moment) => {
    expect(await stoppedAt(moment, { program: PROGRAM, flags: [RECORDED] })).toEqual({
      exitCode: TERM_EXIT,
      signalCode: null,
      record: {
        isBridge: false,
        pid: expect.any(Number),
        start: expect.any(String),
        exit: { isStopped: true, signal: "SIGTERM" },
      },
    });
  },
);

test("a stop that comes as soon as its program is there reaches one that is not written down", async () => {
  expect(await stoppedAt("started", { program: PROGRAM, flags: [] })).toEqual({
    exitCode: TERM_EXIT,
    signalCode: null,
    record: undefined,
  });
});

test("a program that could not be started is written down as ended, a stop on its way or not", async () => {
  const ended = { exitCode: 1, signalCode: null, record: { isBridge: false, exit: {} } };
  const asked = { program: "/no/such/program", flags: [RECORDED] };
  expect(await Promise.all([stoppedAt("listening", asked), stoppedAt("started", asked)])).toEqual([
    ended,
    ended,
  ]);
});
