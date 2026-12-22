import { expect, test } from "bun:test";
import { createProcessFactsMemory, type ProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFact, ProcessFacts, ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { launchArrivalOf, launchStartOf } from "./acp-launch-start.adapter.ts";

/*
 * What a launch shim is answered when it asks for its own start: the start the host keeps for it, in the host's own
 * form, and only while the shim is an ancestor of the process that answers. The arrival recorded for a shim is of
 * that same pid and start, the shim's own, and never of the process that writes it.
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

test.each([
  { label: "its parent", parent: SHIM },
  { label: "its parent's parent", parent: SUBSHELL },
  { label: "three steps up", parent: SUBSTITUTION },
])("the shim is answered its own start when it is the helper's $label", ({ parent }) => {
  expect(launchStartOf(shimWorld(), { pid: SHIM, parent, form: "ticks" })).toBe(`ticks ${SHIM_START}`);
  expect(launchStartOf(shimWorld(), { pid: SHIM, parent, form: "micros" })).toBe(`micros ${SHIM_START}`);
});

test.each([
  { label: "a process that is not its ancestor", pid: STRANGER, parent: SUBSTITUTION, form: "ticks" },
  { label: "a pid no process has", pid: 6000, parent: SUBSTITUTION, form: "ticks" },
  { label: "the first process", pid: INIT, parent: SUBSTITUTION, form: "ticks" },
  { label: "a pid that is no pid", pid: Number.NaN, parent: SUBSTITUTION, form: "ticks" },
  { label: "a host with no form of its own", pid: SHIM, parent: SUBSTITUTION, form: undefined },
  { label: "a start to the second, which is no host's own", pid: SHIM, parent: SUBSTITUTION, form: "ctime" },
] as const)(
  "the helper answers nothing, and has no arrival to record, for $label",
  ({ pid, parent, form }) => {
    expect(launchStartOf(shimWorld(), { pid, parent, form })).toBeUndefined();
    expect(launchArrivalOf(shimWorld(), { pid, parent, form })).toBeUndefined();
  },
);

test.each([
  { label: "the helper's parent", parent: SHIM },
  { label: "three steps up from the helper", parent: SUBSTITUTION },
])("the arrival recorded for a shim that is $label names the shim, not the helper", ({ parent }) => {
  const arrival = launchArrivalOf(shimWorld(), { pid: SHIM, parent, form: "micros" });
  expect(arrival).toBe(`v1 ${SHIM} micros ${SHIM_START}\n`);
  // Read back as a stop reads it: one launch, the shim's pid and the start of that pid's life.
  expect(launchIdentityOf(arrival ?? "")).toEqual({
    kind: "one",
    pid: SHIM,
    start: SHIM_START,
    form: "micros",
  });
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
  expect(launchStartOf(facts, { pid: SHIM, parent, form: "ticks" })).toBeUndefined();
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
  expect(launchStartOf(facts, { pid: SHIM, parent: SHIM, form: "ticks" })).toBeUndefined();
  reads = 0;
  world.put(processOf(SHIM, INIT, SHIM_START));
  expect(launchArrivalOf(facts, { pid: SHIM, parent: SHIM, form: "ticks" })).toBeUndefined();
});
