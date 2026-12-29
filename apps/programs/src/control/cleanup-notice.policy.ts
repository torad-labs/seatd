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

/** One thing in the way: a workspace an earlier run holds, or a batch place a slot holds. */
function holderLines(entry: Fields): string {
  let what = `slot ${textOf(entry.slot)} of batch ${textOf(entry.batch)} (run ${textOf(entry.run)})`;
  if (typeof entry.workspace === "string") {
    what = `workspace ${entry.workspace}, held by run ${textOf(entry.run)}`;
  }
  const tools = recordsOf(entry.tools).map((tool) => toolLine(tool, "    "));
  return `  ${what}: ${textOf(entry.reason)}\n${tools.join("")}`;
}

/**
 * A run returned with a failed cleanup: the run keeps its result, why its tools could not be
 * stopped, and which may still hold something. Empty when the cleanup did not fail.
 */
function cleanupNotice(id: string, reply: Fields): string {
  const fault = recordOf(reply.cleanupFault);
  if (!fault) {
    return "";
  }
  const tools = recordsOf(fault.held).map((tool) => toolLine(tool, "  "));
  let stillHeld = "\n";
  if (tools.length > 0) {
    stillHeld = ` Its tools may still be running or holding their workspace:\n${tools.join("")}`;
  }
  return `Cleanup failed after run ${id} closed: ${textOf(fault.reason)}\nThe run's result stands.${stillHeld}`;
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
  return `${tookNotice(fields)}${cleanupNotice(id, fields)}${placesNotice(id, fields, suffix)}`;
}

function waitingOn(reply: unknown): Fields[] {
  return recordsOf(recordOf(reply)?.waitingOn);
}

/**
 * The answer was that `id` stands behind what failed cleanups hold: what holds it and why, and the
 * three things that can be done. Empty when it stands behind nothing.
 */
function waitingNotice(id: string, reply: unknown, suffix: string): string {
  const holders = waitingOn(reply);
  if (holders.length === 0) {
    return "";
  }
  return `${id} cannot go on yet. Failed cleanups still hold what it needs:\n${holders.map(holderLines).join("")}It is waiting and goes on by itself as soon as that is free.\nTo stop those tools and go on now: seatd take ${id}${suffix}\nTo give up: seatd cancel ${id}${suffix}\n`;
}

/** `seatd take` could not free everything: what still holds, and the way that is left. */
function stillHeldMessage(id: string, reply: unknown): string {
  const holders = waitingOn(reply);
  if (holders.length === 0) {
    return "";
  }
  return `${id} is still held. These tools could not be stopped:\n${holders.map(holderLines).join("")}Stop them by hand, then free a workspace with: seatd reset-workspace ABSOLUTE_PATH`;
}

export { heldNotices, stillHeldMessage, waitingNotice };
