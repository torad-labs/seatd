import type { Capability } from "./capability-data.types.ts";

/** The actions a capability offers: a service's own narrowed list, else its endpoint's. A stream offers none. */
function actionsOf(cap: Capability): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  if (cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint.actions;
}

export { actionsOf };
