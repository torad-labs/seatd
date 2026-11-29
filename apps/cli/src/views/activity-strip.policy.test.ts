import { describe, expect, test } from "bun:test";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { activityStrip, minuteScale, minuteStates } from "./activity-strip.policy.ts";

/*
 * The strip of a seat's last minutes: each cell the state that held most of its minute, a minute the record does
 * not reach left as a dot, under a scale of minutes ago.
 */

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;
/** A five-minute window, and times inside it as minutes before now. */
const WINDOW = { now: NOW, minutes: 5 } as const;
const AGO = { beforeTheWindow: 9, idleMostOfItsMinute: 2.6, recordBegins: 2 } as const;
/** The strips the scale is drawn over, in minutes. */
const STRIPS = { hour: 60, short: 5 } as const;

function minutesAgo(minutes: number): number {
  return NOW - minutes * MINUTE;
}

describe("a strip's cells", () => {
  test("each minute takes the state that held most of it, the one in force before the window included", () => {
    const record = {
      held: { state: "working", at: minutesAgo(AGO.beforeTheWindow) },
      changes: [{ state: "idle", at: minutesAgo(AGO.idleMostOfItsMinute) }],
    } as const;
    expect(minuteStates(record, WINDOW)).toEqual(["working", "working", "idle", "idle", "idle"]);
  });

  test("a minute before the record began holds no state, and draws as a dot", () => {
    const record = { held: null, changes: [{ state: "working", at: minutesAgo(AGO.recordBegins) }] } as const;
    expect(minuteStates(record, WINDOW)).toEqual([undefined, undefined, undefined, "working", "working"]);
    expect(plainText(activityStrip(record, { ...WINDOW, look: PLAIN_LOOK }))).toBe("···●●");
  });

  test("a seat that is dead or unknown draws in its own glyph, so a pipe tells the states apart", () => {
    const record = {
      held: { state: "unknown", at: minutesAgo(AGO.beforeTheWindow) },
      changes: [{ state: "dead", at: minutesAgo(AGO.recordBegins) }],
    } as const;
    expect(plainText(activityStrip(record, { ...WINDOW, look: PLAIN_LOOK }))).toBe("???✗✗");
  });
});

describe("the scale over a strip", () => {
  test("marks minutes ago at a step that leaves a few marks, and now at its end", () => {
    const hour = minuteScale(STRIPS.hour);
    expect(hour.length).toBe(STRIPS.hour);
    expect(hour.startsWith("60m       50m       40m")).toBe(true);
    expect(hour.endsWith("10m    now")).toBe(true);
  });

  test("leaves out a mark that has no room", () => {
    expect(minuteScale(STRIPS.short)).toBe("5m");
  });
});
