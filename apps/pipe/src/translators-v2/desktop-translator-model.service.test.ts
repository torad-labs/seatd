import { expect, test } from "bun:test";
import fc from "fast-check";
import { DEFAULT_FLAGS } from "../acp/_acp-model-config.ts";
import { checkLimitsOf, orderingsOf, passOf, propertyTimeoutOf } from "../acp/_acp-model-runs.ts";
import { launchFlagsArb, type ModelOp, modelOpArb } from "../acp/_acp-session-model-ops.ts";
import { runBothRoutes } from "./_desktop-model.ts";

/*
 * Desktop hears the same of its messages from the `desktop` translator as from the bridge that ran them
 * (`_desktop-model.ts`), whatever happens and in whatever order: each is answered as often, as run or not and as
 * stopped or not, and the session is said to be in the same states, before and after the same answers. So on the
 * translator's route alone no message is answered twice, or never, and no turn is said to be over before its answer.
 *
 * Two operations are left out. A message Desktop withdraws is answered by a control response, and this replay sends the
 * translator Desktop's messages alone. A question under an id `agy` used before breaks the protocol the facts are held
 * to, which gives a prompt one id for good.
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

/**
 * A known gap of the record: `agy` answers a turn's own prompt and then fails one steered into it. The turn is said to
 * have succeeded, and its own message never to have been read. Both routes answer it alike.
 */
const UNREAD_OPENER = "the facts do not hold together: Error: opener never entered";

const opArb: fc.Arbitrary<ModelOp> = modelOpArb
  .filter((op) => op.kind !== "cancel_message")
  .map((op) => {
    if (op.kind === "ask") {
      return { ...op, isIdReused: false };
    }
    return op;
  });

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
        expect([undefined, UNREAD_OPENER]).toContain(contradiction);
      },
    );
    await passOf(
      fc.check(property, { ...checkLimitsOf(ORDERINGS), seed: SEED }),
      () => `DESKTOP_MODEL_SEED=${SEED} DESKTOP_MODEL_RUNS=${ORDERINGS.runs} bun test ${THIS_FILE}`,
    );
  },
  propertyTimeoutOf(ORDERINGS),
);

test("a turn's own prompt answered before a steered one failed is said to be unread: a known gap", async () => {
  const { over, contradiction } = await runBothRoutes([
    { kind: "user" },
    { kind: "user" },
    { kind: "finish", end: "failed" },
  ]);
  expect(over.translator).toEqual(over.bridge);
  expect(contradiction).toBe(UNREAD_OPENER);
});

test("a message agy failed before it finished the turn it was sent into is the next turn's alone", async () => {
  const { over, contradiction } = await runBothRoutes(
    [
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      { kind: "finish", end: "failed" },
    ],
    { ...DEFAULT_FLAGS, agentVariant: "queue" },
  );
  expect(over.translator).toEqual(over.bridge);
  expect(contradiction).toBeUndefined();
});

test("a card withdrawn as Desktop's input closes leaves the session in the state it was in", async () => {
  const { quiet } = await runBothRoutes([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "finish", end: "end_turn" },
    { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
    { kind: "close_input" },
  ]);
  expect(quiet.bridge.at(-1)).toBe("session running");
  expect(quiet.translator).toEqual(quiet.bridge);
});

test("a message given back by a lost agy and stopped while another opens is answered once, as stopped", async () => {
  const { quiet } = await runBothRoutes([
    { kind: "user" },
    { kind: "slow_open", isSlow: true },
    { kind: "exit", isPromptFirst: false },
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
