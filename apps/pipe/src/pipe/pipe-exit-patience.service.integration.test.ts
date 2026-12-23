import { expect, test } from "bun:test";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { createExitPatience, readPatiently } from "./pipe-exit-patience.service.ts";
import type { ByteRead } from "./pipe-stream.types.ts";
import type { TimeoutOutcome } from "./pipe-stream-drain.service.ts";
import { SYSTEM_TIMER } from "./pipe-timer.service.ts";

const GRACE_MS = 300;
/** One tick of the patient read. */
const TICK_MS = 100;

function textOf(outcome: TimeoutOutcome<ByteRead>): string {
  if (outcome.kind !== "value" || outcome.value.done) {
    throw new Error("the read was given up or the stream ended");
  }
  return new TextDecoder().decode(outcome.value.value);
}

/** Waits, holding the event loop, until a child has made `path`. */
function holdUntilMade(path: string): void {
  while (Bun.spawnSync(["/bin/test", "-e", path]).exitCode !== 0) {
    Bun.sleepSync(1);
  }
}

function pipeOf(program: string): Bun.Subprocess<"ignore", "pipe", "ignore"> {
  return Bun.spawn(["/bin/sh", "-c", program], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}

// The tick a held loop finds overdue fires before the input that arrived during the hold is polled. The ticks here are
// the test's, so how long the child takes to print decides nothing.
test("input that arrives after a silent tick, the grace already spent, is still delivered", async () => {
  const child = Bun.spawn(["/bin/sh", "-c", "read -r go; printf waiting; sleep 5"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const timer = manualPipeTimer();
  try {
    const patience = { waitedMs: GRACE_MS, bytes: 0 };
    const reading = readPatiently(child.stdout.getReader().read(), patience, { graceMs: GRACE_MS, timer });
    timer.advance(TICK_MS);
    child.stdin.write("go\n");
    await child.stdin.flush();
    expect(textOf(await reading)).toBe("waiting");
  } finally {
    child.kill();
  }
});

test("a stream that stays silent is given up once the grace has been waited", async () => {
  const child = pipeOf("sleep 5");
  try {
    const patience = createExitPatience();
    const outcome = await readPatiently(child.stdout.getReader().read(), patience, {
      graceMs: GRACE_MS,
      timer: SYSTEM_TIMER,
    });
    expect(outcome.kind).toBe("timeout");
    expect(patience.waitedMs).toBeGreaterThanOrEqual(GRACE_MS);
  } finally {
    child.kill();
  }
});

test("with the grace spent, input that is there is still read, and silence is given up after two ticks", async () => {
  const said = `/tmp/seatd-patience-${crypto.randomUUID()}.said`;
  const child = pipeOf(`printf now; : > ${said}; sleep 5`);
  try {
    const reader = child.stdout.getReader();
    holdUntilMade(said);
    const patience = { waitedMs: GRACE_MS, bytes: 0 };
    expect(
      textOf(await readPatiently(reader.read(), patience, { graceMs: GRACE_MS, timer: SYSTEM_TIMER })),
    ).toBe("now");
    expect(
      (await readPatiently(reader.read(), patience, { graceMs: GRACE_MS, timer: SYSTEM_TIMER })).kind,
    ).toBe("timeout");
  } finally {
    child.kill();
    Bun.spawnSync(["rm", "-f", "--", said]);
  }
});
