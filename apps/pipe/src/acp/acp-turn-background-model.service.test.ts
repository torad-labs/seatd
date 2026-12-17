import { expect, test } from "bun:test";
import fc from "fast-check";
import { orderOf, type TurnEvent, type TurnScript, turnScriptArb } from "./_acp-background-turn-model.ts";
import { playTurn } from "./_acp-background-turn-run.ts";

/*
 * The generated model of a person's turn on `agy` while commands run in the background (`_acp-background-turn-model.ts`):
 * a step of calls, each run in the foreground, sent to the background, a schedule, or told in words the translator
 * has never seen, maybe after a step of one foreground command, its two channels in any order `agy`'s own loop
 * allows, ACP's announcements and thoughts included after the reply, before its settle wait ends the turn or only after
 * it has, and more ACP after all else with the transcript
 * silent, played through the real `runAcpSession` on a manual clock (`_acp-background-turn-run.ts`). Its invariants:
 * no end before `agy` replies; once it replied and nothing further arrives, one end within two settle waits, whatever
 * calls are still open and whatever ACP said after, the session at rest with no turn of `agy`'s own begun, and the
 * person's next message given to `agy`; every card answered once, a foreground one with its own output, a card ACP
 * tells only after the turn ended shown and answered in the next message's turn; the reply's text shown once, ACP's copies never. What this
 * model leaves out is in its header. `ACP_BACKGROUND_MODEL_SEED` replays a seed, which is in the property's name.
 */

const RUNS = 200;
/** A slow runner checks fewer orderings, never fewer than this. */
const MIN_RUNS = 100;
const BUDGET_MS = 40_000;
const TIMEOUT_MS = 90_000;
const COVERAGE_SEED = 20_261_217;
const COVERAGE_RUNS = 1000;
const [DRAWN_SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);
const SEED = seedOf(Bun.env.ACP_BACKGROUND_MODEL_SEED);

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
  "a command backgrounded before ACP announced it, another call of its step announced":
    isBackgroundedBeforeAnnounced,
  "two commands sent to the background in one step": (script: TurnScript): boolean =>
    script.calls.filter((kind) => kind === "background").length > 1,
  "a schedule": (script: TurnScript): boolean => script.calls.includes("schedule"),
  "a command still running in words never seen": (script: TurnScript): boolean =>
    script.calls.includes("unspoken"),
  "a foreground call ACP answers only after the reply": isAnsweredAfterReply,
  "a permission card": (_: TurnScript, order: readonly TurnEvent[]): boolean => at(order, "ask") >= 0,
  "Desktop says a message waits before the reply": (_: TurnScript, order: readonly TurnEvent[]): boolean =>
    at(order, "waiting") >= 0 && at(order, "waiting") < at(order, "reply"),
  "text before the calls": (script: TurnScript): boolean => script.hasText,
  "every call answered before the reply": isAllAnsweredBeforeReply,
  "ACP announces a call only after the reply": (script: TurnScript, order: readonly TurnEvent[]): boolean =>
    script.calls.some((_, call) => at(order, "announce", call) > at(order, "reply")),
  "ACP streams a thought after the reply": (_: TurnScript, order: readonly TurnEvent[]): boolean =>
    at(order, "thought") > at(order, "reply"),
  "a turn of two steps": (script: TurnScript): boolean => script.hasFirstStep,
  "a thought after all else in a turn with no background work": (script: TurnScript): boolean =>
    script.lateLines.includes("thought") && script.calls.every((kind) => kind === "foreground"),
  "the reply's text again after all else": (script: TurnScript): boolean =>
    script.lateLines.includes("repeat"),
  "a call the transcript never records, after all else": (script: TurnScript): boolean =>
    script.lateLines.includes("unrecorded"),
  "ACP after all else once Desktop saw the turn end": (script: TurnScript): boolean =>
    script.isEndAwaited && script.lateLines.length > 0,
  "agy ends its step in silence while its background work runs": (script: TurnScript): boolean =>
    script.isReplyEmpty && script.calls.some((kind) => kind !== "foreground"),
  "ACP tells the turn's calls only after the reply's settle wait ended the turn": (
    script: TurnScript,
    order: readonly TurnEvent[],
  ): boolean =>
    script.isLagPastTheEnd &&
    script.calls.some((_, call) => at(order, "announce", call) > at(order, "reply")),
};

test(
  `once agy replied, the turn ends and the next message goes in, whatever is still open (seed ${SEED})`,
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
      { numRuns: RUNS, seed: SEED, interruptAfterTimeLimit: BUDGET_MS, markInterruptAsFailure: false },
    );
    expect(runs).toBeGreaterThanOrEqual(MIN_RUNS);
  },
  TIMEOUT_MS,
);

/** The ranks of the order a loaded runner reached, as its run printed them. */
const CI_RANKS =
  "[1122391218,11,1676231246,1153113438,28,1777283867,1062955852,2147483626,1561356564,962597775,10,1017153458," +
  "1343942066,1670170444,2046596353,19]";

function ranksOf(text: string): number[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((rank): rank is number => typeof rank === "number");
}

/**
 * The order a loaded runner reached while this scene's settle wait was real time: ACP announced the turn's calls only
 * once the wait had ended the turn, and their cards were never answered.
 */
const CALLS_TOLD_AFTER_THE_END: TurnScript = {
  calls: ["foreground", "unspoken", "background"],
  hasText: true,
  isAskingLeave: false,
  hasWaiting: false,
  hasThought: false,
  hasFirstStep: true,
  isLagPastTheEnd: true,
  isReplyEmpty: false,
  isEndAwaited: false,
  lateLines: [],
  ranks: ranksOf(CI_RANKS),
};

test("calls ACP tells only after the turn ended are shown and answered in the next message's turn, once", async () => {
  expect(await playTurn(CALLS_TOLD_AFTER_THE_END)).toEqual([]);
});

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
  isLagPastTheEnd: false,
  isReplyEmpty: true,
  isEndAwaited: true,
  lateLines: [],
  ranks: [],
};

test("a silent step while a background command runs ends the turn once, and the next message goes in", async () => {
  expect(await playTurn(A_SILENT_STEP_OVER_BACKGROUND_WORK)).toEqual([]);
});

/**
 * A reply recorded after a step whose text follows text no step holds, ACP telling the call and streaming the reply
 * only after the turn ended, and then sending it again. The reply is drawn from the transcript in its own turn, and
 * ACP's stream and copy of it are never shown.
 */
const A_REPLY_AFTER_TEXT_NO_STEP_HOLDS: TurnScript = {
  calls: ["foreground"],
  hasText: true,
  isAskingLeave: false,
  hasWaiting: false,
  hasThought: false,
  hasFirstStep: false,
  isLagPastTheEnd: true,
  isReplyEmpty: false,
  isEndAwaited: false,
  lateLines: ["repeat"],
  ranks: ranksOf("[0, 0, 20]"),
};

test("a reply after text no step holds is drawn in its turn, and ACP's late stream and copy of it never", async () => {
  expect(await playTurn(A_REPLY_AFTER_TEXT_NO_STEP_HOLDS)).toEqual([]);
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
