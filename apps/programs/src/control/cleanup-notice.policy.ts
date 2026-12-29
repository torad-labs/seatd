import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";

function recordOf(value: unknown): Fields | undefined {
  if (isObject(value)) {
    return value;
  }
}

function recordsOf(value: unknown): Fields[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isObject);
}

function textOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return "";
}

const STATE_WORDS: Readonly<Record<string, string>> = {
  alive: "still running",
  gone: "ended",
  unknown: "state not known",
};

function toolLine(tool: Fields, indent: string): string {
  const places: string[] = [];
  if (typeof tool.seat === "string") {
    places.push(`seat ${tool.seat}`);
  }
  if (typeof tool.workspace === "string") {
    places.push(`workspace ${tool.workspace}`);
  }
  let where = "";
  if (places.length > 0) {
    where = ` (${places.join(", ")})`;
  }
  let state = "";
  if (typeof tool.state === "string" && Object.hasOwn(STATE_WORDS, tool.state)) {
    state = `: ${STATE_WORDS[tool.state]}`;
  }
  if (typeof tool.detail === "string") {
    state += ` (${tool.detail})`;
  }
  return `${indent}${textOf(tool.tool)}${where}${state}\n`;
}

function holderLines(entry: Fields): string {
  const run = `run ${textOf(entry.run)}`;
  const slot = `slot ${textOf(entry.slot)} of batch ${textOf(entry.batch)}`;
  let what = run;
  if (typeof entry.workspace === "string") {
    what = `workspace ${entry.workspace}, held by ${run}`;
    if (typeof entry.slot === "string") {
      what = `${slot} waits for ${what}`;
    }
  } else if (typeof entry.slot === "string") {
    what = `${slot} (${run})`;
    if (entry.isAnswerNeeded === true) {
      what += " ended uncertain";
    }
  }
  const tools = recordsOf(entry.tools).map((tool) => toolLine(tool, "    "));
  return `  ${what}: ${textOf(entry.reason)}\n${tools.join("")}`;
}

function cleanupNotice(id: string, reply: Fields, suffix: string): string {
  const fault = reply.cleanupFault;
  if (!isObject(fault)) {
    return "";
  }
  const failed = `Cleanup failed after run ${id} closed: ${textOf(fault.reason)}\n`;
  if (typeof fault.recoveredAt === "number") {
    return `${failed}It was finished later: the run's tools are stopped and hold nothing.\n`;
  }
  const tools = recordsOf(fault.held).map((tool) => toolLine(tool, "  "));
  let stillHeld = "\n";
  if (tools.length > 0) {
    stillHeld = ` Its tools may still be running or holding their workspace:\n${tools.join("")}`;
  }
  return `${failed}The run's result stands.${stillHeld}To stop them and free what they hold: seatd take ${id}${suffix}\n`;
}

function belowNotice(id: string, reply: Fields, suffix: string): string {
  const below = recordsOf(reply.heldBelow);
  if (below.length === 0) {
    return "";
  }
  const lines = below.map((entry) => {
    const fault = recordOf(entry.cleanupFault);
    return holderLines({ run: entry.run, reason: fault?.reason, tools: fault?.held });
  });
  return `Runs that ${id} started closed with a failed cleanup, and their tools may still be running:\n${lines.join("")}To stop them and free what they hold: seatd take ${id}${suffix}\n`;
}

function tookNotice(reply: Fields): string {
  return recordsOf(reply.took)
    .map(
      (entry) =>
        `Took workspace ${textOf(entry.workspace)}, left by run ${textOf(entry.run)}: ${textOf(entry.reason)}\n`,
    )
    .join("");
}

function placesNotice(id: string, reply: Fields, suffix: string): string {
  const held = recordsOf(reply.held);
  if (held.length === 0) {
    return "";
  }
  return `Batch ${id}: failed cleanups keep these places charged:\n${held.map(holderLines).join("")}To stop their tools and free the places: seatd take ${id}${suffix}\n`;
}

/**
 * Everything a finished answer says about failed cleanups. `suffix` is what a suggested command
 * needs after it to reach the same store.
 */
function heldNotices(id: string, reply: unknown, suffix: string): string {
  if (!isObject(reply)) {
    return "";
  }
  return [
    tookNotice(reply),
    cleanupNotice(id, reply, suffix),
    belowNotice(id, reply, suffix),
    placesNotice(id, reply, suffix),
  ].join("");
}

function waitingOn(reply: unknown): Fields[] {
  return recordsOf(recordOf(reply)?.waitingOn);
}

function freesItself(holders: readonly Fields[]): boolean {
  return holders.some((entry) => entry.isAnswerNeeded !== true);
}

/** The command that closes one uncertain slot, for each such slot in the way. */
function abandonLines(holders: readonly Fields[], suffix: string): string {
  return holders
    .filter((entry) => typeof entry.slot === "string" && entry.isAnswerNeeded === true)
    .map(
      (entry) =>
        `To close slot ${textOf(entry.slot)} as uncertain yourself: seatd abandon ${textOf(entry.batch)} ${textOf(entry.slot)} ${textOf(entry.run)}${suffix}\n`,
    )
    .join("");
}

/**
 * The answer was that `id` cannot go on: what stands in its way and why, and what can be done.
 * `isWaiting` says the command now waits for what comes free by itself. Empty when nothing is in the way.
 */
function waitingNotice(
  id: string,
  holders: readonly Fields[],
  { suffix, isWaiting }: { readonly suffix: string; readonly isWaiting: boolean },
): string {
  if (holders.length === 0) {
    return "";
  }
  let state = "It is not waiting: nothing here comes free by itself.\n";
  if (isWaiting) {
    state = "It is waiting and goes on by itself as soon as that is free.\n";
  } else if (freesItself(holders)) {
    state = "";
  }
  return [
    `${id} cannot go on yet. This stands in its way:\n${holders.map(holderLines).join("")}`,
    state,
    `To stop what still runs, close what is uncertain and go on now: seatd take ${id}${suffix}\n`,
    abandonLines(holders, suffix),
    `To give up: seatd cancel ${id}${suffix}\n`,
  ].join("");
}

/** `seatd take` could not free everything: what still holds, and the way that is left. */
function stillHeldMessage(id: string, holders: readonly Fields[]): string {
  return `${id} is still held. These tools could not be stopped:\n${holders.map(holderLines).join("")}End a tool's seat with: seatd kill SEAT. Then free its workspace with: seatd reset-workspace ABSOLUTE_PATH`;
}

export { freesItself, heldNotices, stillHeldMessage, waitingNotice, waitingOn };
