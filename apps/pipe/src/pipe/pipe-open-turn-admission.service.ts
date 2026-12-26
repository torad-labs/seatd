import { admittedUuid, identificationRequest } from "../translator-admission.policy.ts";
import { inputKeyOf, uuidOfUserLine } from "./pipe-open-turn.policy.ts";
import { type Ledger, openTurn } from "./pipe-open-turn-inputs.service.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/** The child names its stdin entry before any replay, reordered execution or withdrawal. A native inbox
 * entry never sees this marker. Keep the original position for terminal errors even if more writes got ahead. */
function admitInput(
  ledger: Ledger,
  stdout: StdoutRelay,
  text?: string,
  isTranslated?: boolean,
): Uint8Array | undefined {
  if (isTranslated !== true) {
    openTurn(ledger, inputKeyOf(text));
    return undefined;
  }
  const known = uuidOfUserLine(text);
  if (known !== undefined) {
    openTurn(ledger, known);
    return undefined;
  }
  // A program that never names it still echoes it: by its message then, as an input that was never to be named.
  const key = inputKeyOf(text);
  openTurn(ledger, key);
  const id = crypto.randomUUID();
  const remove = stdout.absorbResponse(id, (line: string): void => {
    ledger.pendingReceipts.delete(remove);
    const uuid = admittedUuid(line);
    if (uuid === undefined || !ledger.pending.has(key)) {
      return;
    }
    const entries = [...ledger.pending];
    ledger.pending.clear();
    for (const entry of entries) {
      if (entry === key) {
        ledger.pending.add(uuid);
      } else {
        ledger.pending.add(entry);
      }
    }
    if (ledger.first === key) {
      ledger.first = uuid;
    }
  });
  ledger.pendingReceipts.add(remove);
  return identificationRequest(id);
}

export { admitInput };
