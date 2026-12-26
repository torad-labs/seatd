import { afterAll, expect, test } from "bun:test";
import { hostProcesses, signalsOver } from "../composition/platform.ts";
import { createTerminalEnder } from "./codex-terminal-stop.adapter.ts";

/*
 * Ending a background command of Codex, on real processes. The stand-in for Codex starts a command the way Codex
 * 0.170.0 does in its sandbox: the process it started is only a wrapper, and killing that leaves the command running
 * in a session of its own.
 */

const DEADLINE_MS = 5000;
const POLL_MS = 20;
const roots: Bun.Subprocess[] = [];

function host(): Parameters<typeof createTerminalEnder>[0] {
  const facts = hostProcesses();
  if (facts === undefined) {
    throw new Error("this platform's processes cannot be read");
  }
  return { facts, signals: signalsOver(facts) };
}

/** A process with `wrappers` children, each of which holds a command that leads a session of its own. */
async function codexWith(wrappers: number): Promise<{ readonly root: number; readonly children: number[] }> {
  const wrapper = `const c = Bun.spawn(["sleep", "60"], { detached: true }); await c.exited;`;
  const program =
    `for (let i = 0; i < ${wrappers}; i += 1) Bun.spawn([process.execPath, "-e", ${JSON.stringify(wrapper)}]);` +
    "setInterval(() => undefined, 1000);";
  const root = Bun.spawn([process.execPath, "-e", program]);
  roots.push(root);
  const { facts } = host();
  const until = performance.now() + DEADLINE_MS;
  const below = (pid: number): readonly number[] => {
    const read = facts.children(pid);
    if (read.kind !== "known") {
      return [];
    }
    return read.value;
  };
  const isUp = (): boolean => {
    const children = below(root.pid);
    return children.length === wrappers && children.every((child) => below(child).length === 1);
  };
  const waited = async (): Promise<void> => {
    if (!isUp() && performance.now() < until) {
      await Bun.sleep(POLL_MS);
      await waited();
    }
  };
  await waited();
  return { root: root.pid, children: [...below(root.pid)] };
}

function kill(pids: readonly number[]): () => Promise<boolean> {
  const { signals } = host();
  return () => {
    for (const pid of pids) {
      const life = signals.lifeOf(pid);
      if (life.kind === "known") {
        signals.signal(life.value, "SIGKILL");
      }
    }
    return Promise.resolve(true);
  };
}

function commandsUnder(children: readonly number[]): number[] {
  const { facts } = host();
  return children.flatMap((child) => {
    const read = facts.children(child);
    if (read.kind !== "known") {
      return [];
    }
    return [...read.value];
  });
}

afterAll(async () => {
  const ends = roots.map(async (root) => {
    const wrappers = commandsUnder([root.pid]);
    await kill([...commandsUnder(wrappers), ...wrappers])();
    root.kill("SIGKILL");
  });
  await Promise.all(ends);
});

test("a command that outlives the wrapper Codex killed is ended too, and nothing else is", async () => {
  const { root, children } = await codexWith(2);
  const [ended = 0, kept = 0] = children;
  const [command = 0] = commandsUnder([ended]);
  const [other = 0] = commandsUnder([kept]);
  const { signals } = host();
  const life = signals.lifeOf(command);
  expect(await createTerminalEnder(host(), root)(kill([ended]))).toBe("ended");
  expect(life.kind).toBe("known");
  expect(signals.lifeOf(command).kind).toBe("absent");
  expect(signals.lifeOf(other).kind).toBe("known");
});

test("commands asked to end together are each ended, with what outlived their wrappers", async () => {
  const { root, children } = await codexWith(2);
  const commands = commandsUnder(children);
  const { signals } = host();
  const end = createTerminalEnder(host(), root);
  expect(await Promise.all(children.map((child) => end(kill([child]))))).toEqual(["ended", "ended"]);
  expect(commands.map((pid) => signals.lifeOf(pid).kind)).toEqual(["absent", "absent"]);
});

test("nothing is ended when whose the leftovers are cannot be told, or Codex ended nothing", async () => {
  const { root, children } = await codexWith(2);
  const commands = commandsUnder(children);
  const { signals } = host();
  const end = createTerminalEnder(host(), root);
  expect(await end(() => Promise.resolve(false))).toBe("refused");
  expect(await end(() => Promise.resolve(true))).toBe("unseen");
  expect(await end(kill(children))).toBe("unseen");
  expect(commands.map((pid) => signals.lifeOf(pid).kind)).toEqual(["known", "known"]);
  await kill(commands)();
});
