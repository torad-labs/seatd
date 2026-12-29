import { scopeText } from "@seatd/protocol/changed-scope";
import type { SeatClassificationResult } from "@seatd/protocol/seat-classification";
import type { SeatInfoResult } from "@seatd/protocol/verb-seat-info";
import type { SeatProcessCheckResult } from "@seatd/protocol/verb-seat-process-check";
import type { WhoamiResult } from "@seatd/protocol/verb-whoami";
import { type Field, fieldLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { launchFields } from "./launch-view.policy.ts";

/** How far a seat's rows sit in under its name. */
const ROW_INDENT = "  ";

/** A fact that may be missing, as a person reads it: the value, or "none". */
function orNone(value: number | string | undefined): string {
  if (value === undefined) {
    return "none";
  }
  return String(value);
}

/** What a check proved: true, false, or unknown where it proved neither. */
function provenText(value: boolean | undefined): string {
  if (value === undefined) {
    return "unknown";
  }
  return String(value);
}

/** How the seat's process ended, for a seat whose process did. */
function endFields(result: SeatInfoResult): Field[] {
  const fields: Field[] = [];
  if (result.exitCode !== undefined) {
    fields.push({ label: "exit code", value: [String(result.exitCode)] });
  }
  if (result.signal !== undefined) {
    fields.push({ label: "signal", value: [toned("bad", result.signal)] });
  }
  return fields;
}

/** The foreground program of the seat's terminal, by its leader. */
function foregroundText(result: SeatInfoResult): string {
  if (result.foreground === undefined) {
    return "none";
  }
  return `${result.foreground.command} (pid ${result.foreground.pid})`;
}

/** The seat's name, a heading for its rows. */
function seatHead(seat: string): Line {
  return [toned("name", seat)];
}

/** What the seat was started as: its kind where it is not interactive, whether it is ephemeral, and its tags. */
export function classificationFields(result: SeatClassificationResult): Field[] {
  const fields: Field[] = [];
  if (result.kind !== undefined && result.kind !== "interactive") {
    fields.push({ label: "kind", value: [result.kind] });
  }
  if (result.isEphemeral === true) {
    fields.push({ label: "ephemeral", value: ["yes"] });
  }
  const tagEntries = Object.entries(result.tags ?? {});
  if (tagEntries.length > 0) {
    fields.push({ label: "tags", value: [tagEntries.map(([key, value]) => `${key}=${value}`).join(", ")] });
  }
  return fields;
}

/**
 * `seatInfo`: the seat's name, then its state, process, terminal and keeping as aligned rows, then what it runs and
 * who started it when the daemon says; `now` turns its start into an age.
 */
export function seatInfoBlock(result: SeatInfoResult, now?: number): Block {
  let retained = "no";
  if (result.isRetainedOnExit) {
    retained = "yes";
  }
  const fields: Field[] = [
    { label: "state", value: [stateWord(result.state), scopeText(result)] },
    { label: "pid", value: [orNone(result.pid)] },
    ...endFields(result),
    { label: "foreground", value: [foregroundText(result)] },
    { label: "viewers", value: [String(result.viewers)] },
    { label: "kept on exit", value: [retained] },
    { label: "output log", value: [orNone(result.outputLog)] },
  ];
  if (result.hostSession !== undefined) {
    // The Claude Desktop session that started a pipe seat, whose id reaches it as its name does (docs/architecture.md).
    fields.push({ label: "desktop", value: [result.hostSession] });
  }
  fields.push(...classificationFields(result));
  if (result.launch !== undefined) {
    fields.push(...launchFields(result.launch, now));
  }
  return [seatHead(result.seat), ...fieldLines(fields, ROW_INDENT)];
}

/** `seatProcessCheck`: the seat's name, then the verdict on the process and what it was checked against. */
export function seatProcessCheckBlock(result: SeatProcessCheckResult): Block {
  const fields: Field[] = [
    { label: "verdict", value: [stateWord(result.state)] },
    { label: "pid", value: [String(result.pid)] },
    { label: "start", value: [result.procStart] },
    { label: "foreground", value: [provenText(result.isForeground)] },
  ];
  return [seatHead(result.seat), ...fieldLines(fields, ROW_INDENT)];
}

/** `whoami`: who the token names, and which kind of caller that is when the daemon says. */
export function whoamiBlock(result: WhoamiResult, look: Look): Block {
  const line: Piece[] = [toned("name", result.seat)];
  if (result.kind !== undefined) {
    line.push(toned("dim", ` ${glyphsOf(look).dot} ${result.kind} token`));
  }
  return [line];
}
