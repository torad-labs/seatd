import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { createSessionWorld, endAll, type Started, startProgram } from "./_session-world.ts";
import { containmentMembershipContract } from "./containment-membership.contract.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import type { ProcessFacts } from "./process-facts.port.ts";
import { SCOPE_VARIABLE } from "./scope-variables.ts";
import { createSessionMembership, sweep } from "./session-membership.ts";

const factsOfThisPlatform: () => ProcessFacts = ofThisPlatform<() => ProcessFacts>({
  linux: createLinuxProcessFacts,
  darwin: createDarwinProcessFacts,
});
const facts = factsOfThisPlatform();

containmentMembershipContract("session containment, each leader on a terminal of its own", () =>
  createSessionWorld(facts, { hasTerminal: true }),
);

test("without a dedicated terminal only the leader's tree is listed, not a sibling", async () => {
  const world = createSessionWorld(facts);
  try {
    const seat = await world.contain();
    const other = await world.outsider();
    const members = world.membership.members(seat, { processes: 2 });
    expect(members).toMatchObject({
      kind: "known",
      value: { pids: [seat.leader, seat.child].sort((left, right) => left - right) },
    });
    expect(world.membership.membership(seat, other)).toBe("outside");
  } finally {
    await world.end();
  }
});

test("a process that cleared its environment on the seat's terminal, whose parent exited, is inside by it", async () => {
  const started: Started = { subprocesses: [], pids: [] };
  try {
    const id = "seatd-spawn-session-terminal-0000.scope";
    const program = await startProgram(started, { id, arguments: ["cleared-here"], hasTerminal: true });
    const membership = createSessionMembership({ facts });
    expect(membership.membership({ id, leader: program.leader }, program.pids[0] ?? 0)).toBe("inside");
  } finally {
    await endAll(started);
  }
});

/**
 * A shell on a terminal that starts a process of its own, and through a second shell a leader in `scope`; the second
 * shell exits, so the leader's parent is init's, on no terminal. It writes both pids once that shell is gone.
 */
function orphaning(scope: string): string {
  return `sleep 600 & echo "pid $!"; sh -c '${SCOPE_VARIABLE}=${scope} sleep 600 & echo "pid $!"'; echo ready; wait`;
}
const WRITTEN_PID = /pid (?<pid>\d+)/gu;

/**
 * Waits until the forked shell has become the sleep and shows the sleep's environment: until then it is the shell's,
 * without the scope. macOS shows nobody the environment of its own sleep.
 */
async function untilPlaced(pid: number, scope: string): Promise<void> {
  for (;;) {
    const read = facts.fact(pid);
    const environment = facts.environment(pid, [SCOPE_VARIABLE]);
    const isShown = environment.kind !== "known" || environment.value.get(SCOPE_VARIABLE) === scope;
    if (read.kind === "known" && read.value.command === "sleep" && isShown) {
      return;
    }
    await Bun.sleep(1);
  }
}

test("a leader orphaned on the terminal of what started it is swept alone, without the others on it", async () => {
  const id = "seatd-spawn-session-orphan-0000.scope";
  let written = "";
  const { promise: ready, resolve } = Promise.withResolvers<void>();
  const shell = Bun.spawn(["sh", "-c", orphaning(id)], {
    terminal: {
      data: (_terminal: unknown, chunk: Uint8Array): void => {
        written += new TextDecoder().decode(chunk);
        if (written.includes("ready")) {
          resolve();
        }
      },
    },
  });
  try {
    await ready;
    const [neighbor = 0, leader = 0] = [...written.matchAll(WRITTEN_PID)].map((match) =>
      Number(match.groups?.pid),
    );
    await untilPlaced(leader, id);
    const orphan = facts.fact(leader);
    const shared = facts.fact(neighbor);
    expect(orphan.kind === "known" && shared.kind === "known").toBe(true);
    expect(orphan.kind === "known" && orphan.value.terminal).toBe(
      shared.kind === "known" && shared.value.terminal,
    );
    expect(orphan.kind === "known" && orphan.value.parent).not.toBe(shell.pid);
    expect(sweep({ facts }, { id, leader, budget: { processes: 64 } })).toEqual({
      kind: "known",
      value: [leader],
    });
  } finally {
    // The leader first: the shell waits for the neighbor alone, and its exit hangs up on what is left.
    for (const match of [...written.matchAll(WRITTEN_PID)].reverse()) {
      process.kill(Number(match.groups?.pid), "SIGKILL");
    }
    shell.kill("SIGKILL");
    await shell.exited;
  }
});
