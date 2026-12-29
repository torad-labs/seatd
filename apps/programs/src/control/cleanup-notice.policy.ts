/** The words a person reads on stderr about failed cleanups: what they hold, and what can be done about it. */

type Fields = Readonly<Record<string, unknown>>;

function recordOf(value: unknown): Fields | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value));
  }
}

function recordsOf(value: unknown): Fields[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry: unknown): Fields[] => {
    const fields = recordOf(entry);
    if (fields) {
      return [fields];
    }
    return [];
  });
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

/** One tool as a person reads it: its name, where it runs, what it holds and what is known of it. */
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
    state = `${state} (${tool.detail})`;
  }
  return `${indent}${textOf(tool.tool)}${where}${state}\n`;
}

/**
 * One thing in the way, by what it is: a batch slot that waits for a workspace, a slot that ended
 * uncertain, a slot whose cleanup failed, a workspace an earlier run holds, or a run whose tools
 * could not be stopped.
 */
function holderLines(entry: Fields): string {
  const slot = `slot ${textOf(entry.slot)} of batch ${textOf(entry.batch)}`;
  let what = `run ${textOf(entry.run)}`;
  if (typeof entry.slot === "string" && typeof entry.workspace === "string") {
    what = `${slot} waits for workspace ${entry.workspace}, held by run ${textOf(entry.run)}`;
  } else if (typeof entry.slot === "string" && entry.isAnswerNeeded === true) {
    what = `${slot} (run ${textOf(entry.run)}) ended uncertain`;
  } else if (typeof entry.slot === "string") {
    what = `${slot} (run ${textOf(entry.run)})`;
  } else if (typeof entry.workspace === "string") {
    what = `workspace ${entry.workspace}, held by run ${textOf(entry.run)}`;
  }
  const tools = recordsOf(entry.tools).map((tool) => toolLine(tool, "    "));
  return `  ${what}: ${textOf(entry.reason)}\n${tools.join("")}`;
}

/**
 * A run returned with a failed cleanup: the run keeps its result, why its tools could not be
 * stopped, which may still hold something, and the command that stops them. Empty when the cleanup
 * did not fail.
 */
function cleanupNotice(id: string, reply: Fields, suffix: string): string {
  const fault = recordOf(reply.cleanupFault);
  if (!fault) {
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

/** Runs started under this one closed with a failed cleanup: which, why, and the command that stops their tools. */
function belowNotice(id: string, reply: Fields, suffix: string): string {
  const below = recordsOf(reply.heldBelow);
  if (below.length === 0) {
    return "";
  }
  const lines = below.map((entry) => {
    const fault = recordOf(entry.cleanupFault) ?? {};
    const tools = recordsOf(fault.held).map((tool) => toolLine(tool, "    "));
    return `  run ${textOf(entry.run)}: ${textOf(fault.reason)}\n${tools.join("")}`;
  });
  return `Runs that ${id} started closed with a failed cleanup, and their tools may still be running:\n${lines.join("")}To stop them and free what they hold: seatd take ${id}${suffix}\n`;
}

/** A workspace was taken over from an earlier run: one line saying which run left it and why. */
function tookNotice(reply: Fields): string {
  return recordsOf(reply.took)
    .map(
      (entry) =>
        `Took workspace ${textOf(entry.workspace)}, left by run ${textOf(entry.run)}: ${textOf(entry.reason)}\n`,
    )
    .join("");
}

/** A batch answered while slots whose cleanup failed still hold places. */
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
  const fields = recordOf(reply);
  if (!fields) {
    return "";
  }
  return [
    tookNotice(fields),
    cleanupNotice(id, fields, suffix),
    belowNotice(id, fields, suffix),
    placesNotice(id, fields, suffix),
  ].join("");
}

function waitingOn(reply: unknown): Fields[] {
  return recordsOf(recordOf(reply)?.waitingOn);
}

/** Whether something `reply` waits on comes free without an answer, so that waiting can end by itself. */
function freesItself(reply: unknown): boolean {
  return waitingOn(reply).some((entry) => entry.isAnswerNeeded !== true);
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
  reply: unknown,
  { suffix, isWaiting }: { readonly suffix: string; readonly isWaiting: boolean },
): string {
  const holders = waitingOn(reply);
  if (holders.length === 0) {
    return "";
  }
  let state = "It is not waiting: nothing here comes free by itself.\n";
  if (isWaiting) {
    state = "It is waiting and goes on by itself as soon as that is free.\n";
  } else if (freesItself(reply)) {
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
function stillHeldMessage(id: string, reply: unknown): string {
  const holders = waitingOn(reply);
  if (holders.length === 0) {
    return "";
  }
  return `${id} is still held. These tools could not be stopped:\n${holders.map(holderLines).join("")}End a tool's seat with: seatd kill SEAT. Then free its workspace with: seatd reset-workspace ABSOLUTE_PATH`;
}

export { freesItself, heldNotices, stillHeldMessage, waitingNotice };
