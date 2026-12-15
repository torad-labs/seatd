import { expect, test } from "bun:test";
import { createExitPatience, readPatiently } from "./pipe-exit-patience.service.ts";
import type { TimeoutOutcome } from "./pipe-stream-drain.service.ts";

const GRACE_MS = 300;
const HOLD_MS = 800;
const SETTLE_MS = 300;

type Read = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

function textOf(outcome: TimeoutOutcome<Read>): string {
  if (outcome.kind !== "value" || outcome.value.done) {
    throw new Error("the read was given up or the stream ended");
  }
  return new TextDecoder().decode(outcome.value.value);
}

function pipeOf(program: string): Bun.Subprocess<"ignore", "pipe", "ignore"> {
  return Bun.spawn(["/bin/sh", "-c", program], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}

test("input that was already waiting is delivered when the loop was held for longer than the grace", async () => {
  const child = pipeOf("printf waiting; sleep 5");
  try {
    const reading = readPatiently(child.stdout.getReader().read(), createExitPatience(), GRACE_MS);
    // As a blocking write to a slow caller does: nothing runs, the input arrives and the timers come due.
    Bun.sleepSync(HOLD_MS);
    expect(textOf(await reading)).toBe("waiting");
  } finally {
    child.kill();
  }
});

test("a stream that stays silent is given up once the grace has been waited", async () => {
  const child = pipeOf("sleep 5");
  try {
    const patience = createExitPatience();
    const outcome = await readPatiently(child.stdout.getReader().read(), patience, GRACE_MS);
    expect(outcome.kind).toBe("timeout");
    expect(patience.waitedMs).toBeGreaterThanOrEqual(GRACE_MS);
  } finally {
    child.kill();
  }
});

test("with the grace spent, input that is there is still read, and silence is given up at once", async () => {
  const child = pipeOf("printf now; sleep 5");
  try {
    const reader = child.stdout.getReader();
    Bun.sleepSync(SETTLE_MS);
    const patience = { waitedMs: GRACE_MS, bytes: 0 };
    expect(textOf(await readPatiently(reader.read(), patience, GRACE_MS))).toBe("now");
    expect((await readPatiently(reader.read(), patience, GRACE_MS)).kind).toBe("timeout");
  } finally {
    child.kill();
  }
});
