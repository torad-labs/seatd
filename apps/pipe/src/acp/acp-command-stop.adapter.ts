import type { ConnectionLaunches } from "./acp-session-deps.types.ts";

/** agy owns run_command and provides no per-invocation cancellation handle. A witness is not one. */
const agyCommandStops: ConnectionLaunches = {
  stopCommand: () => Promise.resolve({ outcome: "unidentified" }),
};

export { agyCommandStops };
