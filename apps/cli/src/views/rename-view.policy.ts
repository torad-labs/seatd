import type { SeatRenameResult } from "@seatd/protocol/verb-seat-rename";
import type { Field } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { actionBlock, named, textField, yesNoField } from "./action-view.policy.ts";

/**
 * A rename that took: what the seat was called and is called now, and, for a running seat whose process carries
 * another name, that name, which still reaches it, and whether its harness session took the new name too.
 */
export function renamedBlock(result: SeatRenameResult, look: Look): Block {
  if (result.from === result.seat) {
    return actionBlock({ look, text: [named(result.seat), " already has that name"] });
  }
  const fields: Field[] = [];
  if (result.launchedAs !== result.seat) {
    fields.push(textField("still answers to", result.launchedAs));
  }
  fields.push(yesNoField("session named", result.isSessionNamed));
  return actionBlock({ look, text: ["renamed ", named(result.from), " to ", named(result.seat)], fields });
}
