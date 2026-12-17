import { describe, expect, test } from "bun:test";
import { processSignalsContract, type SignalChild, type SignalWorld } from "./process-signals.contract.ts";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "./process-signals.memory.ts";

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
    reaped: (): Promise<number> => {
      const ended = pid();
      host.run(ended);
      host.end(ended);
      return Promise.resolve(ended);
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

describe("what only the memory host can stage", () => {
  test("a pid the host stops answering for is unknown, never gone, until it answers again", () => {
    const host = createProcessSignalsMemory();
    const life = host.run(FIRST_PID);
    host.obscure(FIRST_PID);
    expect(host.lifeOf(FIRST_PID).kind).toBe("unreadable");
    expect(host.presenceOf(life)).toBe("unknown");
    expect(host.signal(life, "SIGTERM")).toBe("unknown");
    expect(host.signalGroup({ pgid: FIRST_PID, leader: { kind: "unread" } }, "SIGTERM")).toBe("unknown");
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

  test("a reaped child's group whose live member's group cannot be read is sent the signal, never called gone", () => {
    const host = createProcessSignalsMemory();
    host.run(FIRST_PID);
    host.run(FIRST_PID + 1, { group: FIRST_PID });
    host.end(FIRST_PID);
    host.obscure(FIRST_PID + 1);
    const group = { pgid: FIRST_PID, leader: { kind: "child", isReaped: true } } as const;
    expect(host.signalGroup(group, "SIGTERM")).toBe("sent");
    expect(host.sent).toEqual([{ target: "group", id: FIRST_PID, signal: "SIGTERM" }]);
  });

  test("an unreaped child's group is sent the signal though the host does not answer for its leader", () => {
    const host = createProcessSignalsMemory();
    host.run(FIRST_PID);
    host.obscure(FIRST_PID);
    const group = { pgid: FIRST_PID, leader: { kind: "child", isReaped: false } } as const;
    expect(host.signalGroup(group, "SIGTERM")).toBe("sent");
    expect(host.sent).toEqual([{ target: "group", id: FIRST_PID, signal: "SIGTERM" }]);
  });
});
