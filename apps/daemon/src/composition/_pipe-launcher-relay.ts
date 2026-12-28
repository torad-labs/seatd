import type { PipeTarget } from "#kernel/pipe-target.ts";
import { parsedRecord } from "../../../pipe/src/acp/_acp-fake.ts";
import type { JsonRecord } from "../../../pipe/src/acp/acp.types.ts";
import { launcherAsks, type Rig } from "./_pipe-inbox-rig.ts";

/*
 * The seat's launcher between the daemon's pipe inbox and a Desktop bridge under test: what the daemon hands the
 * launcher is the bridge's next input line, as `seatd-pipe` writes it to the program it runs.
 */

function recordOf(line: string): JsonRecord {
  const record = parsedRecord(line);
  if (record === undefined) {
    throw new Error("the line is not a JSON record");
  }
  return record;
}

/** Each line the daemon hands the launcher goes to the bridge, and the launcher asks for the next. Returns its stop. */
function startRelayPump(
  rig: Rig,
  target: PipeTarget,
  stdin: { push(line: JsonRecord): void },
): () => void {
  let isStopped = false;
  const step = async (written?: string): Promise<void> => {
    if (isStopped) {
      return;
    }
    const taken = await launcherAsks(rig, { ...target, ...(written !== undefined && { written }) });
    if (isStopped || !taken.ok || taken.value === undefined) {
      return;
    }
    stdin.push(recordOf(taken.value.line));
    await step(taken.value.id);
  };
  void step().catch((error: unknown) => {
    reportError(error);
  });
  return (): void => {
    isStopped = true;
  };
}

export { recordOf, startRelayPump };
