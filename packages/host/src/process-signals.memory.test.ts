import { describe, expect, test } from "bun:test";
import { processSignalsContract, type SignalChild, type SignalWorld } from "./process-signals.contract.ts";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "./process-signals.memory.ts";
import type { GroupLeader } from "./process-signals.port.ts";

/** The pid the memory world's first process gets after this one, and the first process, another user's. */
const FIRST_PID = 1000;
const INIT_PID = 1;

/** A memory process the suite watches: it has ended once the host has no process of its pid. */
function childIn(host: ProcessSignalsMemory, pid: number): SignalChild {
  return {
    pid,
    hasEnded: (): Promise<boolean> => Promise.resolve(host.lifeOf(pid).kind === "absent"),
  };
}

/** The next pid of the world's: one past the last it gave. */
function nextPidOf(counter: { last: number }): number {
  counter.last += 1;
  return counter.last;
}

/** The memory host as a world: each situation is a few processes put in its table. */
function memoryWorld(): SignalWorld {
  const host = createProcessSignalsMemory();
  const counter = { last: FIRST_PID };
  const pid = (): number => nextPidOf(counter);
  const left = (leaving: (leader: number) => void): ReturnType<SignalWorld["zombieLed"]> => {
    const leader = pid();
    host.run(leader);
    const member = pid();
    host.run(member, { group: leader });
    leaving(leader);
    return Promise.resolve({ pgid: leader, member: childIn(host, member) });
  };
  return {
    signals: host,
    running: (): Promise<SignalChild> => {
      const started = pid();
      host.run(started);
      return Promise.resolve(childIn(host, started));
    },
    zombie: (): ReturnType<SignalWorld["zombie"]> => {
      const exited = pid();
      const life = host.run(exited);
      host.exit(exited);
      return Promise.resolve(life);
    },
    zombieLed: (): ReturnType<SignalWorld["zombieLed"]> => left((leader: number) => host.exit(leader)),
    reapedLed: (): ReturnType<SignalWorld["reapedLed"]> => left((leader: number) => host.end(leader)),
    // The memory host holds no users but this one and another it may not signal: a member run as another user that
    // this user may signal is any member it may signal.
    canRunAsAnother: true,
    runAsAnotherLed: (): ReturnType<SignalWorld["reapedLed"]> => left((leader: number) => host.end(leader)),
    foreign: (): ReturnType<SignalWorld["foreign"]> => host.run(INIT_PID, { isForeign: true }),
    end: (): Promise<void> => Promise.resolve(),
  };
}

processSignalsContract("the memory host", memoryWorld);

describe("what only the memory host can stage of one process", () => {
  test("a pid the host stops answering for is unknown, never gone, until it answers again", () => {
    const host = createProcessSignalsMemory();
    const life = host.run(FIRST_PID);
    host.obscure(FIRST_PID);
    expect(host.lifeOf(FIRST_PID).kind).toBe("unreadable");
    expect(host.presenceOf(life)).toBe("unknown");
    expect(host.signal(life, "SIGTERM")).toBe("unknown");
    const group = { pgid: FIRST_PID, leader: { kind: "life", start: life.start } } as const;
    expect(host.signalGroup(group, "SIGTERM")).toBe("unknown");
    host.reveal(FIRST_PID);
    expect(host.presenceOf(life)).toBe("alive");
    expect(host.sent).toEqual([]);
  });

  test("a running process the table shows no row of, live or exited, is unknown, never gone, and is sent nothing", () => {
    const host = createProcessSignalsMemory();
    const life = host.run(FIRST_PID);
    host.hide(FIRST_PID);
    expect(host.presenceOf(life)).toBe("unknown");
    expect(host.signal(life, "SIGKILL")).toBe("unknown");
    expect(host.sent).toEqual([]);
  });
});

describe("what only the memory host can stage of a group", () => {
  test("a child's group is sent the signal though the host cannot read the child, or the member a reaped child left", () => {
    const running = createProcessSignalsMemory();
    running.run(FIRST_PID);
    running.obscure(FIRST_PID);
    const reaped = createProcessSignalsMemory();
    reaped.run(FIRST_PID);
    reaped.run(FIRST_PID + 1, { group: FIRST_PID });
    reaped.end(FIRST_PID);
    reaped.obscure(FIRST_PID + 1);
    for (const [host, isReaped] of [
      [running, false],
      [reaped, true],
    ] as const) {
      const label = `reaped: ${isReaped}`;
      const group = { pgid: FIRST_PID, leader: { kind: "child", isReaped } } as const;
      expect(host.signalGroup(group, "SIGTERM"), label).toBe("sent");
      expect(host.sent, label).toEqual([{ target: "group", id: FIRST_PID, signal: "SIGTERM" }]);
    }
  });

  // Here and not in the contract, which the running kernel answers too: were the rule ever lost, asking a real host
  // this would end everything its user runs.
  test("group 1 is unknown and is sent nothing, whatever is known of its leader", () => {
    const host = createProcessSignalsMemory();
    const { start } = host.run(INIT_PID);
    const leaders: readonly GroupLeader[] = [
      { kind: "life", start },
      { kind: "child", isReaped: false },
      { kind: "child", isReaped: true },
    ];
    for (const leader of leaders) {
      const label = JSON.stringify(leader);
      expect(host.signalGroup({ pgid: INIT_PID, leader }, "SIGKILL"), label).toBe("unknown");
    }
    expect(host.groupPresenceOf(INIT_PID)).toBe("unknown");
    expect(host.sent).toEqual([]);
  });
});

test("a process that takes another user's credentials is the same life, which this user may no longer signal", () => {
  const host = createProcessSignalsMemory();
  const life = host.run(FIRST_PID);
  host.disown(FIRST_PID);
  expect(host.presenceOf(life)).toBe("alive");
  expect(host.lifeOf(FIRST_PID).kind).toBe("unreadable");
  expect(host.signal(life, "SIGKILL")).toBe("refused");
  expect(host.sent).toEqual([]);
});
