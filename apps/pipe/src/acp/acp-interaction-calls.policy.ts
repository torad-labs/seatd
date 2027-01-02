/*
 * The id the interaction trace has for a call. The drawer's id for one is its own on its connection alone, since `agy`
 * may use an id again after it is opened again. The trace's is never used twice in a session: a call of a later
 * connection has that connection's number at the end of its id.
 */

const NUMBERED = /_g\d+$/u;

/** The trace's id for the call the drawer of connection `generation` knows as `drawn`. */
function toldCallOf(generation: number, drawn: string): string {
  // An id that ends like a numbered one is numbered on the first connection too, so that no two calls share one.
  if (generation === 1 && !NUMBERED.test(drawn)) {
    return drawn;
  }
  return `${drawn}_g${generation}`;
}

/** The id the drawer knows the call by that the trace told as `told`. */
function drawnCallOf(told: string): string {
  return told.replace(NUMBERED, "");
}

export { drawnCallOf, toldCallOf };
