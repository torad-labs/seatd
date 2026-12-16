import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { nameOf } from "./_acp-ownership-accepted.ts";
import { FIRST_STEP, LATER_STEP, type ModelOp } from "./_acp-ownership-model-ops.ts";
import { playedOver } from "./_acp-ownership-played.ts";
import { backgrounded, LOSE, RESUMED, stopped, witnessed } from "./_acp-ownership-sequences.ts";

/*
 * A call's id does not say which use of it a launch is of. `agy` may use an id again, and its hook records the next
 * use's launch under that id before the translator has been told of that use: a use still waiting for its launch
 * would take it by the id, and its Stop would end a command Desktop was never shown. What tells one use's launch
 * from another's is the step the hook was asked at, which is the step `agy` names that use's task by. So a use `agy`
 * has named a task for takes a launch its id finds only when the launch was announced as that task.
 *
 * Played through the ownership oracle's own stage (`_acp-ownership-played.ts`): real sessions, translators, hook,
 * shims, folders, leases and shells, judged by its invariants. Beside the refusal stands its control, since refusing
 * is always allowed: the waiting use's own launch, announced late as its own task with the id never used again, is
 * still stopped. Each is asked on the row's connection, by the translator that lost it, and in the session resumed.
 */

afterAll(endOwned);

const TEST_MS = 60_000;

/** Call `b`'s first use is answered as left running as the task of its step: row 1, with no launch announced. */
const WAITING: readonly ModelOp[] = [backgrounded("b", FIRST_STEP)];
/** The hook is asked under the same id at a later step, before `agy` draws the id's next use: that use's launch. */
const NEXT_USES_LAUNCH: ModelOp = { kind: "witness", call: "b", step: LATER_STEP, isEarly: true };

/** Where row 1 is when its Stop is pressed. */
const STATES: readonly { readonly state: string; readonly after: readonly ModelOp[] }[] = [
  { state: "on its connection", after: [] },
  { state: "after its connection is lost", after: [LOSE] },
  { state: "in the session resumed", after: [LOSE, ...RESUMED] },
];

/** What a run came to, as a test holds it: each invariant that failed, each Stop, and the commands still running. */
async function cameOf(ops: readonly ModelOp[]): Promise<{
  readonly violations: readonly string[];
  readonly stops: readonly { readonly answer: string; readonly ended: number }[];
  readonly running: number;
}> {
  const played = await playedOver(ops, { host: process });
  const came = { violations: played.violations.map(nameOf), stops: played.stops, running: played.running };
  if (came.violations.length > 0) {
    await Bun.write(Bun.stderr, `${played.trace.map((line) => `  ${line}`).join("\n")}\n`);
  }
  return came;
}

test.each(STATES)(
  "a launch announced under a waiting use's id at another step, for a use not drawn, is not the waiting use's, its row $state: its Stop is refused, nothing is signalled, and the command runs on",
  async ({ after }) => {
    expect(await cameOf([...WAITING, NEXT_USES_LAUNCH, ...after, stopped(1)])).toEqual({
      violations: [],
      stops: [{ answer: "refused", ended: 0 }],
      running: 1,
    });
  },
  TEST_MS,
);

test.each(STATES)(
  "a waiting use's own launch, announced late as the task agy named it and with its id never used again, is still its, its row $state: its Stop ends that command",
  async ({ after }) => {
    expect(await cameOf([...WAITING, witnessed("b", FIRST_STEP), ...after, stopped(1)])).toEqual({
      violations: [],
      stops: [{ answer: "success", ended: 1 }],
      running: 0,
    });
  },
  TEST_MS,
);
