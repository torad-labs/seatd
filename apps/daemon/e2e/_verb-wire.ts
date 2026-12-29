import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Cleanups } from "./_cleanups.ts";
import type { BootedDaemon } from "./_harness.ts";
import { connectRaw } from "./_raw-connection.ts";

/** A raw connection that asks one verb: each call sends its arguments and reads the reply. It closes after the test. */
export async function verbWire(
  cleanups: Cleanups,
  caller: { readonly daemon: BootedDaemon; readonly token: string; readonly verb: string },
): Promise<(args?: JsonObject) => Promise<JsonObject>> {
  const raw = await connectRaw(caller.daemon.root.config.socketPath, caller.token);
  cleanups.add(() => raw.close());
  return (args?: JsonObject) => {
    raw.send({ verb: caller.verb, ...(args !== undefined && { args }) });
    return raw.next();
  };
}
