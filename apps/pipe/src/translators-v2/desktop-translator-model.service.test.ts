import { expect, test } from "bun:test";
import fc from "fast-check";
import { checkLimitsOf, orderingsOf, passOf, propertyTimeoutOf } from "../acp/_acp-model-runs.ts";
import { launchFlagsArb, type ModelOp, modelOpArb } from "../acp/_acp-session-model-ops.ts";
import { runBothRoutes } from "./_desktop-model.ts";

/*
 * Desktop hears the same of its messages from the `desktop` translator as from the bridge that ran them
 * (`_desktop-model.ts`), whatever happens and in whatever order: each is answered as often, as run or not and as
 * stopped or not, and the session is said to be in the same states, before and after the same answers. So on the
 * translator's route alone no message is answered twice, or never, and no turn is said to be over before its answer.
 *
 * One operation is left out: a message Desktop withdraws is answered by a control response, and this replay sends the
 * translator Desktop's messages alone.
 */

const DEFAULT_RUNS = 1000;
const DEFAULT_SEED = 20_261_222;
const MAX_OPS = 40;
const ORDERINGS = orderingsOf(DEFAULT_RUNS, {
  name: "DESKTOP_MODEL_RUNS",
  text: Bun.env.DESKTOP_MODEL_RUNS,
});
const SEED = Number(Bun.env.DESKTOP_MODEL_SEED ?? DEFAULT_SEED);
const THIS_FILE = "apps/pipe/src/translators-v2/desktop-translator-model.service.test.ts";

const opArb: fc.Arbitrary<ModelOp> = modelOpArb.filter((op) => op.kind !== "cancel_message");

test(
  `Desktop hears the same answers from the translator as from the bridge, in ${ORDERINGS.runs} orderings`,
  async () => {
    const property = fc.asyncProperty(
      launchFlagsArb,
      fc.array(opArb, { maxLength: MAX_OPS, size: "max" }),
      async (flags, ops) => {
        const { quiet, over, misshown, contradiction } = await runBothRoutes(ops, flags);
        expect(quiet.translator).toEqual(quiet.bridge);
        expect(over.translator).toEqual(over.bridge);
        expect(misshown).toEqual([]);
        expect(contradiction).toBeUndefined();
      },
    );
    await passOf(
      fc.check(property, { ...checkLimitsOf(ORDERINGS), seed: SEED }),
      () => `DESKTOP_MODEL_SEED=${SEED} DESKTOP_MODEL_RUNS=${ORDERINGS.runs} bun test ${THIS_FILE}`,
    );
  },
  propertyTimeoutOf(ORDERINGS),
);

test("a turn of two messages that agy fails is answered alike, and says of neither that agy read it", async () => {
  const { over, contradiction } = await runBothRoutes([
    { kind: "user" },
    { kind: "user" },
    { kind: "finish", end: "failed" },
  ]);
  expect(over.translator).toEqual(over.bridge);
  expect(contradiction).toBeUndefined();
});

test("a call told after its result is over with its turn: the next one, stopped, cut no call", async () => {
  const { over } = await runBothRoutes([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "update", update: "tool_call_update" },
    { kind: "update", update: "tool_call" },
    { kind: "user" },
    { kind: "finish", end: "cancelled" },
    { kind: "finish", end: "cancelled" },
  ]);
  expect(over.bridge).toContain('user-2 {"error":true,"stop":"cancelled","by":"aborted_streaming"}');
  expect(over.translator).toEqual(over.bridge);
});

test("a card withdrawn as Desktop's input closes leaves the session in the state it was in", async () => {
  const { over } = await runBothRoutes([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "ask", ask: "leave", isUnread: true },
    { kind: "close_input" },
  ]);
  expect(over.bridge).toEqual([
    "session running",
    "session requires_action",
    "session running",
    'user-1 {"error":false,"stop":"end_turn","by":null}',
    "session idle",
  ]);
  expect(over.translator).toEqual(over.bridge);
});

test("a message given back by a lost agy and stopped while another opens is answered once, as stopped", async () => {
  const { quiet } = await runBothRoutes([
    { kind: "user" },
    { kind: "slow_open", isSlow: true },
    { kind: "exit" },
    { kind: "interrupt" },
    { kind: "deliver" },
  ]);
  expect(quiet.bridge).toEqual([
    "session running",
    'user-1 {"error":true,"stop":"cancelled","by":"aborted_streaming"}',
    "session idle",
  ]);
  expect(quiet.translator).toEqual(quiet.bridge);
});
