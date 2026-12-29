import { expect, test } from "bun:test";
import { createProcessFactsMemory, type ProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFact, ProcessFacts, ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { launchArrivalOf } from "./acp-launch-start.adapter.ts";

/*
 * The arrival recorded for a launch shim: its own pid and the start the host keeps for it, in the host's own form, and
 * only while the shim is an ancestor of the process that writes the record, never of that process itself.
 */

const INIT = 1;
const SHIM = 4242;
const SUBSHELL = 4243;
const SUBSTITUTION = 4244;
const STRANGER = 5000;
const SHIM_START = "48211937";

function processOf(pid: number, parent: number, start: string): ProcessFact {
  const parsed = parseProcessStart(start);
  if (parsed === undefined) {
    throw new Error(`${start} is not a process start`);
  }
  return {
    pid,
    start: parsed,
    parent,
    terminal: 0,
    group: pid,
    foregroundGroup: 0,
    isSessionLeader: false,
    run: "sleeping",
    cpuTicks: 0,
    command: "sh",
  };
}

/** A shim, the subshell it records in, and the command substitution that runs the helper. */
function shimWorld(): ProcessFactsMemory {
  const facts = createProcessFactsMemory();
  facts.put(processOf(SHIM, INIT, SHIM_START));
  facts.put(processOf(SUBSHELL, SHIM, "48211940"));
  facts.put(processOf(SUBSTITUTION, SUBSHELL, "48211941"));
  facts.put(processOf(STRANGER, INIT, "48300000"));
  return facts;
}

test("each supported ancestor depth records the shim's own start, never the helper's", () => {
  for (const parent of [SHIM, SUBSHELL, SUBSTITUTION]) {
    const label = `parent ${parent}`;
    const world = shimWorld();
    const asked = { pid: SHIM, parent, form: "micros" } as const;
    expect(launchArrivalOf(world, { ...asked, form: "ticks" }), label).toBe(
      `v1 ${SHIM} ticks ${SHIM_START}\n`,
    );
    const arrival = launchArrivalOf(world, asked);
    expect(arrival, label).toBe(`v1 ${SHIM} micros ${SHIM_START}\n`);
    expect(launchIdentityOf(arrival ?? ""), label).toEqual({
      kind: "one",
      pid: SHIM,
      start: SHIM_START,
      form: "micros",
    });
  }
});

test("without a proven ancestor and host start form there is no arrival", () => {
  const unverified = [
    { label: "a process that is not its ancestor", pid: STRANGER, form: "ticks" },
    { label: "a pid no process has", pid: 6000, form: "ticks" },
    { label: "the first process", pid: INIT, form: "ticks" },
    { label: "a pid that is no pid", pid: Number.NaN, form: "ticks" },
    { label: "a host with no form of its own", pid: SHIM, form: undefined },
  ] as const;
  for (const { label, pid, form } of unverified) {
    const asked = { pid, parent: SUBSTITUTION, form };
    expect(launchArrivalOf(shimWorld(), asked), label).toBeUndefined();
  }
});

test("the helper looks only so far up its parents: a shim further away is not answered", () => {
  const facts = createProcessFactsMemory();
  facts.put(processOf(SHIM, INIT, SHIM_START));
  const Depth = 8;
  let parent = SHIM;
  for (let step = 1; step <= Depth; step += 1) {
    facts.put(processOf(SHIM + step, parent, String(Number(SHIM_START) + step)));
    parent = SHIM + step;
  }
  expect(launchArrivalOf(facts, { pid: SHIM, parent, form: "ticks" })).toBeUndefined();
});

test("a pid whose process changed while it was being read is answered nothing", () => {
  const world = shimWorld();
  let reads = 0;
  // The shim's pid names another life from its second read on, as a pid reused under the helper would.
  const facts: ProcessFacts = {
    ...world,
    identity: (pid: number): Read<ProcessIdentity> => {
      if (pid === SHIM) {
        reads += 1;
        if (reads > 1) {
          world.put(processOf(SHIM, INIT, "48211999"));
        }
      }
      return world.identity(pid);
    },
  };
  expect(launchArrivalOf(facts, { pid: SHIM, parent: SHIM, form: "ticks" })).toBeUndefined();
});
