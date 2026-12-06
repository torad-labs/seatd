import type { DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { unwrittenFrame } from "./pipe-held-input.policy.ts";
import type { InputKey } from "./pipe-open-turn.policy.ts";
import type { Ledger } from "./pipe-open-turn-ledger.service.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

interface ExitOutput {
  readonly stdout: StdoutRelay;
  readonly frames: DesktopTurnFrames;
  uuid(): string;
}

function failMessage(output: ExitOutput, key: InputKey, reason: string): void {
  const context = { sessionId: output.stdout.sessionId() ?? "", uuid: output.uuid };
  const result = output.frames.errorResultFrame(context, reason);
  if (typeof key === "string") {
    output.stdout.insertLine(
      JSON.stringify({ ...result, ...Object.fromEntries([["user_message_uuid", key]]) }),
    );
    return;
  }
  output.stdout.insertLine(JSON.stringify(result));
}

/** Only work left after the final stdout drain needs a result. A turn and its unechoed first admission are one debt. */
function settleAccepted(output: ExitOutput, ledger: Ledger): void {
  const reason = "The program exited before it returned a result for this message.";
  // Output can open a turn without any caller input. Only admissions are owed a terminal message result.
  if (ledger.first !== undefined) {
    failMessage(output, ledger.first, reason);
  }
  for (const key of ledger.pending) {
    if (key !== ledger.first) {
      failMessage(output, key, reason);
    }
  }
}

function settleUnwritten(
  output: ExitOutput & { readonly terminalLines: string[] },
  line: string,
  isTerminal: boolean,
): void {
  const frame = unwrittenFrame(line, output.frames, {
    isTerminal,
    sessionId: output.stdout.sessionId() ?? "",
    uuid: output.uuid,
  });
  if (isTerminal) {
    output.terminalLines.push(frame);
  } else {
    output.stdout.insertLine(frame);
  }
}

export { settleAccepted, settleUnwritten };
