import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import { type Field, fieldLines } from "../style/blocks.policy.ts";
import { cellsOf, padToCells } from "../style/cells.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { agoText } from "./age-text.policy.ts";
import { deliveryMeaning } from "./delivery-meaning.policy.ts";

/** The ladder a message climbs, in order, from the outbox to the seat's transcript. */
const LADDER: readonly string[] = ["queued", "actuating", "actuated", "confirmed"];
/** The last rung a message that ended off the ladder had passed: unverifiable was actuated, failed only queued. */
const LAST_PASSED_OFF_LADDER: Readonly<Record<string, number>> = { unverifiable: 2 };
const STEP_CELLS = Math.max(...[...LADDER, "unverifiable"].map((step) => step.length));
const ROW_INDENT = "  ";

/** Where a rung stands against the message: the one it is in, one it passed, or one it has not reached. */
type RungStanding = "current" | "passed" | "pending";

/** The index of the last rung the message passed, -1 for none. */
function lastPassed(state: string): number {
  const onLadder = LADDER.indexOf(state);
  if (onLadder >= 0) {
    return onLadder - 1;
  }
  return LAST_PASSED_OFF_LADDER[state] ?? 0;
}

function standingOf(input: {
  readonly step: string;
  readonly index: number;
  readonly state: string;
}): RungStanding {
  if (input.step === input.state) {
    return "current";
  }
  if (input.index <= lastPassed(input.state)) {
    return "passed";
  }
  return "pending";
}

/** A rung's mark and state word, drawn for where it stands. */
function rungPieces(step: string, input: { readonly standing: RungStanding; readonly look: Look }): Piece[] {
  const glyphs = glyphsOf(input.look);
  switch (input.standing) {
    case "current":
      return [toned("accent", glyphs.pointer), " ", stateWord(step)];
    case "passed":
      return [toned("good", glyphs.passed), " ", step];
    default:
      return [toned("dim", glyphs.pending), " ", toned("dim", step)];
  }
}

/** One rung, and when it happened where that is known: when the message was queued, and when it last changed. */
function rungLine(
  step: string,
  input: {
    readonly standing: RungStanding;
    readonly row: DeliveryStatusResult;
    readonly look: Look;
    readonly now: number;
  },
): Line {
  const { row, now } = input;
  const when: string[] = [];
  if (step === LADDER[0]) {
    when.push(`queued ${agoText({ at: row.enqueuedAt, now })}`);
  }
  if (input.standing === "current") {
    when.push(`changed ${agoText({ at: row.updatedAt, now })}`);
  }
  const line: Line = [ROW_INDENT, ...rungPieces(step, input)];
  if (when.length === 0) {
    return line;
  }
  return [...line, padToCells("", STEP_CELLS - cellsOf(step)), "  ", toned("dim", when.join(", "))];
}

/** The ladder, the state the message is in marked; a state off the ladder, as failed is, after it. */
function ladderLines(row: DeliveryStatusResult, input: { readonly look: Look; readonly now: number }): Block {
  const steps: string[] = [...LADDER];
  if (!steps.includes(row.state)) {
    steps.push(row.state);
  }
  return steps.map((step, index) =>
    rungLine(step, { ...input, row, standing: standingOf({ step, index, state: row.state }) }),
  );
}

/** What the state means for the sender and the step that settles what it leaves open, where there is ground for either. */
function meaningFields(row: DeliveryStatusResult): Field[] {
  const { means, next } = deliveryMeaning(row);
  const fields: Field[] = [];
  if (means !== undefined) {
    fields.push({ label: "means", value: [means] });
  }
  if (next !== undefined) {
    fields.push({ label: "next", value: [next] });
  }
  return fields;
}

/**
 * The facts beside the ladder: attempts, why it failed, what the state means for the sender, the last check, and
 * who sent what to whom.
 */
function factFields(row: DeliveryStatusResult): Field[] {
  const fields: Field[] = [{ label: "attempts", value: [String(row.attempts)] }];
  if (row.failureReason !== undefined) {
    fields.push({ label: "reason", value: [toned("bad", row.failureReason)] });
  }
  fields.push(...meaningFields(row));
  if (row.lastCheck !== undefined) {
    fields.push({ label: "last check", value: [row.lastCheck] });
  }
  fields.push(
    { label: "from", value: [toned("name", row.sender)] },
    { label: "to", value: [toned("name", row.recipient)] },
    { label: "text", value: [row.text] },
  );
  return fields;
}

/**
 * `deliveryStatus` as a timeline: the message, the ladder of states in order with the one it is in marked and
 * how long ago it was queued and last changed, then its attempts, failure reason, what the state means and last check.
 */
export function deliveryBlock(
  row: DeliveryStatusResult,
  input: { readonly look: Look; readonly now: number },
): Block {
  return [
    [toned("heading", "message"), " ", toned("name", row.messageId)],
    ...ladderLines(row, input),
    ...fieldLines(factFields(row), ROW_INDENT),
  ];
}
