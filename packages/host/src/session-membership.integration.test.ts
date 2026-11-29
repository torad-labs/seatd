import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { createSessionWorld, endAll, type Started, startProgram } from "./_session-world.ts";
import { containmentMembershipContract } from "./containment-membership.contract.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import type { ProcessFacts } from "./process-facts.port.ts";
import { createSessionMembership } from "./session-membership.ts";

/*
 * Session containment's membership passes the contract over real processes read through this platform's ProcessFacts
 * (.dev/plans/macos-support, milestone 10): on Linux in the ordinary check, and natively on a Mac, where it is the
 * membership the daemon composes. Its leaders run with no terminal and, a second time, each on a terminal of its own.
 */

const factsOfThisPlatform: () => ProcessFacts = ofThisPlatform<() => ProcessFacts>({
  linux: createLinuxProcessFacts,
  darwin: createDarwinProcessFacts,
});
const facts = factsOfThisPlatform();

containmentMembershipContract("session containment, over this host's processes", () =>
  createSessionWorld(facts),
);
containmentMembershipContract("session containment, each leader on a terminal of its own", () =>
  createSessionWorld(facts, { hasTerminal: true }),
);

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
