import { expect, test } from "bun:test";
import fc from "fast-check";
import { controlLine } from "./_acp-fake.ts";
import { closeAndSettle, settle } from "./_acp-model-world.ts";
import { applyOp, startModelRun } from "./_acp-session-model.ts";
import { type Invariant, type Violation, violationsOf } from "./_acp-session-model-checks.ts";
import { type ModelOp, modelOpArb } from "./_acp-session-model-ops.ts";

/*
 * The generated session model: random orderings of what Desktop and `agy` can do, driven through the real
 * `runAcpSession` with every edge in memory, the protocol invariants of `_acp-session-model-checks.ts` checked after
 * every operation and again once Desktop's input closes. Ordering bugs, silent drops and double answers fail here,
 * shrunk to the shortest sequence, with the seed and path that replay it (CONTRIBUTING.md, "The session model").
 *
 * Not generated, because what follows them needs real time to pass and the translator has no timer port to step:
 * - an unsolicited reply ended by quiet: acp-wakeup-state.service.ts:197 (`unsolicitedIdleMs`);
 * - a reply step settled by quiet: acp-turn-reply.service.ts:83 (`replySettleMs`);
 * - a discarded attempt `agy` never retries: acp-turn-discard.service.ts:26 (`retryWaitMs`);
 * - a typed skill held for `agy`'s roster: acp-turn-prompt.service.ts:53 (`rosterSettleMs`);
 * - a cancelled background prompt `agy` never answers: acp-inbox-steer.service.ts:157 (`cancelTimeoutMs`);
 * - an MCP call or approval card Desktop never answers: acp-session-bridge.service.ts:43,
 *   acp-start-session-approval.service.ts:163, acp-change-approval.service.ts:111 (`mcpCallTimeoutMs`);
 * - an immediate reply that never lands holding shutdown: acp-session-immediate.service.ts:191 (fixed 1 s);
 * - a peer inbox message's read: acp-inbox-cancel.service.ts:190 (`readSettleMs`; the model has no peer inbox).
 * The tunable durations are set far past a run, so none fires inside one; the fixed grace is reached only at the end,
 * when a reply has not landed.
 */

const MAX_OPS = 40;
/** Five to ten seconds on the build box, depending on its load. */
const RUNS = 5000;
const TIMEOUT_MS = 60_000;
/** Fixed per process and carried in the title, so even a failure fast-check does not catch (a hang) can be replayed. */
const [SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);

interface Exception {
  readonly invariant: Invariant;
  readonly subject: string;
  readonly verdict: "looks intended" | "looks like a defect";
  readonly why: string;
  readonly cite: string;
  /** The shortest sequence that shows it; the last test checks it still does. */
  readonly minimal: readonly ModelOp[];
}

/** Violations known and judged. Any violation not named here fails the model. */
const EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "a Desktop control request is answered by the end",
    subject: "seatd_drain_before_replace",
    verdict: "looks intended",
    why:
      "A drain is answered only once no turn of agy's own is running; an unsolicited update starts one that " +
      "only quiet ends. Input closing first leaves the drain unanswered, which the pipe treats as unconfirmed.",
    cite: "acp-session.service.ts:206, pipe/pipe-model-switch-wait.service.ts:27",
    minimal: [
      { kind: "initialize" },
      { kind: "update", update: "tool_call" },
      { kind: "control", subtype: "seatd_drain_before_replace" },
    ],
  },
];

function nameOf(violation: Violation): string {
  return `${violation.invariant}: ${violation.subject}`;
}

/** Every violation over `ops`, once each, after every operation and at the end. */
async function violationsOver(ops: readonly ModelOp[]): Promise<readonly Violation[]> {
  const run = startModelRun();
  const seen = new Map<string, Violation>();
  const note = (found: readonly Violation[]): void => {
    for (const violation of found) {
      seen.set(nameOf(violation), violation);
    }
  };
  for (const op of ops) {
    applyOp(run, op);
    await settle(run.world);
    note(violationsOf(run, { isEnd: false }));
  }
  await closeAndSettle(run.world);
  note(violationsOf(run, { isEnd: true }));
  return [...seen.values()];
}

function isExcepted(violation: Violation): boolean {
  return EXCEPTIONS.some(
    (exception) => exception.invariant === violation.invariant && exception.subject === violation.subject,
  );
}

test(
  `over any ordering of Desktop and agent operations, every protocol invariant holds (seed ${SEED})`,
  async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(modelOpArb, { maxLength: MAX_OPS, size: "max" }), async (ops) => {
        const found = await violationsOver(ops);
        expect(found.filter((violation) => !isExcepted(violation)).map(nameOf)).toEqual([]);
      }),
      { numRuns: RUNS, seed: SEED },
    );
  },
  TIMEOUT_MS,
);

test("the model sees a Desktop request answered twice", async () => {
  const run = startModelRun();
  run.desktopRequests.set("twice", "initialize");
  run.world.stdin.push(controlLine("twice", { subtype: "initialize" }));
  run.world.stdin.push(controlLine("twice", { subtype: "initialize" }));
  await closeAndSettle(run.world);
  expect(violationsOf(run, { isEnd: true }).map(nameOf)).toEqual([
    "a Desktop control request is answered at most once: initialize",
  ]);
});

test("each named exception still happens, so the table never outlives the behavior it excuses", async () => {
  const shown: string[] = [];
  for (const exception of EXCEPTIONS) {
    const found = await violationsOver(exception.minimal);
    shown.push(...found.filter((violation) => violation.subject === exception.subject).map(nameOf));
  }
  expect(shown).toEqual(EXCEPTIONS.map((exception) => `${exception.invariant}: ${exception.subject}`));
});
