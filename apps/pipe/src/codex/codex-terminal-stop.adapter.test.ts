import { expect, test } from "bun:test";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { ExactProcess, ProcessSignals } from "@seatd/host/process-signals.port";
import { hostProcesses } from "../composition/platform.ts";
import { createTerminalEnder } from "./codex-terminal-stop.adapter.ts";

/* What a stop says when the host's processes change while they are read, which real ones do not do on request. */

const CODEX = 100;
const WRAPPER = 101;
const WORKER = 102;
const LATE = 103;

function scene(): { readonly facts: ProcessFacts; readonly signals: ProcessSignals; end(pid: number): void } {
  const real = hostProcesses();
  if (real === undefined) {
    throw new Error("this platform's processes cannot be read");
  }
  const signals = createProcessSignalsMemory();
  const below = new Map([
    [CODEX, [WRAPPER]],
    [WRAPPER, [WORKER]],
    [WORKER, []],
  ]);
  const lives = new Map<number, ExactProcess>(
    [CODEX, WRAPPER, WORKER, LATE].map((pid) => [pid, signals.run(pid)]),
  );
  const isThere = (pid: number): boolean => {
    const life = lives.get(pid);
    return life !== undefined && signals.presenceOf(life) !== "gone";
  };
  const children = (pid: number): Read<readonly number[]> => {
    if (!isThere(pid)) {
      return { kind: "absent" };
    }
    if (pid === WORKER && !isThere(WRAPPER)) {
      // It has started another since, and is gone itself by the time that one has been read.
      return { kind: "known", value: [LATE] };
    }
    return { kind: "known", value: below.get(pid) ?? [] };
  };
  const lifeOf: ProcessSignals["lifeOf"] = (pid: number) => {
    const life = signals.lifeOf(pid);
    if (pid === LATE) {
      signals.end(WORKER);
    }
    return life;
  };
  return {
    facts: { ...real, children },
    signals: { ...signals, lifeOf },
    end: (pid: number): void => signals.end(pid),
  };
}

test("a command is not said to have ended when one it started may have been missed", async () => {
  const { facts, signals, end } = scene();
  const answer = await createTerminalEnder(
    { facts, signals },
    CODEX,
  )(() => {
    end(WRAPPER);
    return Promise.resolve(true);
  });
  expect(answer).toBe("unseen");
  expect(signals.lifeOf(LATE).kind).toBe("known");
});

test("a command is not said to have ended when one it started cannot be read", async () => {
  const { facts, signals, end } = scene();
  const lifeOf: ProcessSignals["lifeOf"] = (pid: number) => {
    if (pid === LATE) {
      return { kind: "unreadable", reason: "refused" };
    }
    return signals.lifeOf(pid);
  };
  const answer = await createTerminalEnder(
    { facts, signals: { ...signals, lifeOf } },
    CODEX,
  )(() => {
    end(WRAPPER);
    return Promise.resolve(true);
  });
  expect(answer).toBe("unseen");
  expect(signals.lifeOf(WORKER).kind).not.toBe("known");
});

test("a command is neither said to have ended nor to be gone when Codex goes before it answers", async () => {
  const { facts, signals } = scene();
  const answer = await createTerminalEnder({ facts, signals }, CODEX)(() => Promise.resolve(undefined));
  expect(answer).toBe("unseen");
});
