import { expect, test } from "bun:test";
import fc from "fast-check";
import { orderOf, type TurnEvent, type TurnScript, turnScriptArb } from "./_acp-background-turn-model.ts";
import { playTurn } from "./_acp-background-turn-run.ts";
import { checkLimitsOf, type Orderings, orderingsOf, propertyTimeoutOf } from "./_acp-model-runs.ts";

/*
 * The generated model of a person's turn on `agy` while commands run in the background
 * (`_acp-background-turn-model.ts`): a step of calls, each run in the foreground, sent to the background, a schedule,
 * or told in words the translator has never seen, maybe after a step of one foreground command, its two channels in
 * any order `agy`'s own loop allows, the driver's announcements and thoughts included after the reply, played through
 * the real `runAcpSession` on a manual clock (`_acp-background-turn-run.ts`). Its invariants: no end before `agy`
 * replies; once it replied and nothing further arrives, one end within two settle waits, whatever calls are still
 * open and whatever the driver said after, the session at rest with no turn of `agy`'s own begun, and the person's
 * next message given to `agy`; every card answered once, a foreground one with its own output; the reply's text shown
 * once, the driver's copy of it never. What this model leaves out is in its header. `ACP_BACKGROUND_MODEL_SEED`
 * replays a seed, which is in the property's name.
 *
 * The property checks a fixed number of orderings on every runner (`_acp-model-runs.ts`), so a pass covers the count in
 * its name whatever the machine. `ACP_BACKGROUND_MODEL_RUNS` asks for another count, for a long sweep; a failure found
 * past the default count replays with the same count and seed, on the same tree, by generating and shrinking again.
 */

/**
 * Orderings a check covers, in a few seconds. The rarest of `SITUATIONS` comes in about one draw in fourteen, so this
 * many reach it about fourteen times; every situation was reached within 72 draws of each of 200 seeds measured.
 */
const RUNS = 200;
const COVERAGE_SEED = 20_261_217;
const COVERAGE_RUNS = 1000;
const [DRAWN_SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);
const SEED = seedOf(Bun.env.ACP_BACKGROUND_MODEL_SEED);
const ORDERINGS: Orderings = orderingsOf(RUNS, {
  name: "ACP_BACKGROUND_MODEL_RUNS",
  text: Bun.env.ACP_BACKGROUND_MODEL_RUNS,
});

function seedOf(text: string | undefined): number {
  if (text === undefined) {
    return DRAWN_SEED;
  }
  const seed = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(seed)) {
    throw new Error(`ACP_BACKGROUND_MODEL_SEED must be an integer; got "${text}"`);
  }
  return seed;
}

function nameOf(event: TurnEvent): string {
  if ("call" in event) {
    return `${event.kind} ${event.call}`;
  }
  return event.kind;
}

function at(order: readonly TurnEvent[], kind: TurnEvent["kind"], call?: number): number {
  return order.findIndex(
    (event) => event.kind === kind && (call === undefined || nameOf(event) === `${kind} ${call}`),
  );
}

type Situation = (script: TurnScript, order: readonly TurnEvent[]) => boolean;

function isBackgroundedBeforeAnnounced(script: TurnScript, order: readonly TurnEvent[]): boolean {
  return script.calls.some(
    (kind, call) =>
      kind === "background" &&
      at(order, "result", call) < at(order, "announce", call) &&
      script.calls.some(
        (_, other) => other !== call && at(order, "announce", other) < at(order, "result", call),
      ),
  );
}

function isAnsweredAfterReply(script: TurnScript, order: readonly TurnEvent[]): boolean {
  return script.calls.some(
    (kind, call) => kind === "foreground" && at(order, "answer", call) > at(order, "reply"),
  );
}

function isAllAnsweredBeforeReply(script: TurnScript, order: readonly TurnEvent[]): boolean {
  return script.calls.every(
    (kind, call) => kind === "foreground" && at(order, "answer", call) < at(order, "reply"),
  );
}

/** The interleavings the model exists to reach, each read from a script and its order. */
const SITUATIONS: Readonly<Record<string, Situation>> = {
  "a command backgrounded before the driver announced it, another call of its step announced":
    isBackgroundedBeforeAnnounced,
  "two commands sent to the background in one step": (script: TurnScript): boolean =>
    script.calls.filter((kind) => kind === "background").length > 1,
  "a schedule": (script: TurnScript): boolean => script.calls.includes("schedule"),
  "a command still running in words never seen": (script: TurnScript): boolean =>
    script.calls.includes("unspoken"),
  "a foreground call the driver answers only after the reply": isAnsweredAfterReply,
  "a permission card": (_: TurnScript, order: readonly TurnEvent[]): boolean => at(order, "ask") >= 0,
  "Desktop says a message waits before the reply": (_: TurnScript, order: readonly TurnEvent[]): boolean =>
    at(order, "waiting") >= 0 && at(order, "waiting") < at(order, "reply"),
  "text before the calls": (script: TurnScript): boolean => script.hasText,
  "every call answered before the reply": isAllAnsweredBeforeReply,
  "the driver announces a call only after the reply": (
    script: TurnScript,
    order: readonly TurnEvent[],
  ): boolean => script.calls.some((_, call) => at(order, "announce", call) > at(order, "reply")),
  "the driver streams a thought after the reply": (_: TurnScript, order: readonly TurnEvent[]): boolean =>
    at(order, "thought") > at(order, "reply"),
  "a turn of two steps": (script: TurnScript): boolean => script.hasFirstStep,
  "agy ends its step in silence while its background work runs": (script: TurnScript): boolean =>
    script.isReplyEmpty && script.calls.some((kind) => kind !== "foreground"),
};

// The runner prints this name on a pass, so a green run says the seed and how many orderings it covered.
test(
  `once agy replied, the turn ends and the next message goes in, whatever is still open (seed ${SEED}, ${ORDERINGS.runs} orderings)`,
  async () => {
    let runs = 0;
    await fc.assert(
      fc.asyncProperty(turnScriptArb, async (script) => {
        runs += 1;
        const broken = await playTurn(script);
        expect({ order: orderOf(script).map(nameOf), broken }).toEqual({
          order: orderOf(script).map(nameOf),
          broken: [],
        });
      }),
      { ...checkLimitsOf(ORDERINGS), seed: SEED },
    );
    // A backstop, not the guarantee: fast-check fails a run cut short (`_acp-model-runs.ts`), so this cannot fail
    // today. It counts bodies started, not passed, and would catch a fast-check that one day let a short run pass.
    expect(runs).toBeGreaterThanOrEqual(ORDERINGS.runs);
  },
  propertyTimeoutOf(ORDERINGS),
);

/**
 * What a real `agy` did with a background `sleep`: it ended its step with no text, waiting for the command to wake it.
 * The turn ends there, with no reply to show, and the person's next message goes in at once.
 */
const A_SILENT_STEP_OVER_BACKGROUND_WORK: TurnScript = {
  calls: ["background"],
  hasText: false,
  isAskingLeave: false,
  hasWaiting: false,
  hasThought: false,
  hasFirstStep: false,
  isReplyEmpty: true,
  isEndAwaited: true,
  ranks: [],
};

test("a silent step while a background command runs ends the turn once, and the next message goes in", async () => {
  expect(await playTurn(A_SILENT_STEP_OVER_BACKGROUND_WORK)).toEqual([]);
});

test("a fixed draw of the model reaches every situation it names", () => {
  const reached = new Set<string>();
  for (const script of fc.sample(turnScriptArb, { seed: COVERAGE_SEED, numRuns: COVERAGE_RUNS })) {
    const order = orderOf(script);
    for (const [name, isIn] of Object.entries(SITUATIONS)) {
      if (isIn(script, order)) {
        reached.add(name);
      }
    }
  }
  const byName = (one: string, other: string): number => one.localeCompare(other);
  expect([...reached].sort(byName)).toEqual(Object.keys(SITUATIONS).sort(byName));
});
