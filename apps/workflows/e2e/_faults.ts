import type { Graph } from "../src/run/graph.types.ts";

/** What went wrong with a step, if anything did. A session that is still on its way, or on its way out, is no trouble. */
function troubleOf(run: Graph): string | undefined {
  return run.effects
    .flatMap(({ fault }) => fault ?? [])
    .find((fault) => !fault.startsWith("session is still "));
}

export { troubleOf };
