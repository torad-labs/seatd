function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value));
  }
}

function textOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return "";
}

/** One held tool as a person reads it: its name, then where it runs and what it holds. */
function heldLine(entry: unknown): string {
  const held = recordOf(entry);
  if (!held) {
    return "";
  }
  const places: string[] = [];
  if (typeof held.seat === "string") {
    places.push(`seat ${held.seat}`);
  }
  if (typeof held.workspace === "string") {
    places.push(`workspace ${held.workspace}`);
  }
  if (places.length === 0) {
    return `  ${textOf(held.tool)}\n`;
  }
  return `  ${textOf(held.tool)} (${places.join(", ")})\n`;
}

/**
 * What a person is told when a run returns with a failed cleanup: the run keeps its result, why
 * its tools could not be stopped, and which may still hold something. Empty when the cleanup did not fail.
 */
function cleanupNotice(id: string, reply: unknown): string {
  const fault = recordOf(recordOf(reply)?.cleanupFault);
  if (!fault) {
    return "";
  }
  let tools = "";
  if (Array.isArray(fault.held)) {
    tools = fault.held.map(heldLine).join("");
  }
  let stillHeld = "\n";
  if (tools !== "") {
    stillHeld = ` Its tools may still be running or holding their workspace:\n${tools}`;
  }
  return `Cleanup failed after run ${id} closed: ${textOf(fault.reason)}\nThe run's result stands.${stillHeld}`;
}

export { cleanupNotice };
