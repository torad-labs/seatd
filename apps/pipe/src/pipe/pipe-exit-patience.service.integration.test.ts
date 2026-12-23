import { expect, test } from "bun:test";
import { createExitPatience, readPatiently } from "./pipe-exit-patience.service.ts";
import type { ByteRead } from "./pipe-stream.types.ts";
import type { TimeoutOutcome } from "./pipe-stream-drain.service.ts";
import { SYSTEM_TIMER } from "./pipe-timer.service.ts";

const GRACE_MS = 300;
const HOLD_MS = 800;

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

test("input that arrived while the loop was held is delivered even with the grace already spent", async () => {
  const scratch = `/tmp/seatd-patience-${crypto.randomUUID()}`;
  const holder = pipeOf("printf go; sleep 5");
  const child = pipeOf(
    `while [ ! -e ${scratch}.go ]; do sleep 0.01; done; printf waiting; : > ${scratch}.said; sleep 5`,
  );
  try {
    // The hold starts inside another stream's read, as a blocking write of that stream's chunk to the caller
    // does: the input arrives during it, and the timers that came due run before the loop polls again.
    const held = holder.stdout
      .getReader()
      .read()
      .then(() => {
        Bun.spawnSync(["touch", `${scratch}.go`]);
        holdUntilMade(`${scratch}.said`);
        Bun.sleepSync(HOLD_MS);
      });
    // The grace is spent, and the tick that came due during the hold can run before the input is delivered:
    // giving the read up on that tick alone would lose it.
    const patience = { waitedMs: GRACE_MS, bytes: 0 };
    const reading = readPatiently(child.stdout.getReader().read(), patience, {
      graceMs: GRACE_MS,
      timer: SYSTEM_TIMER,
    });
    expect(textOf(await reading)).toBe("waiting");
    await held;
  } finally {
    holder.kill();
    child.kill();
    Bun.spawnSync(["rm", "-f", "--", `${scratch}.go`, `${scratch}.said`]);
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
