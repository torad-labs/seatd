import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { PipeActionFrameBody } from "@seatd/protocol/pipe-stream-v2.types";

function actionBody(action: PipeAction, generation: number, catalogRev: number): PipeActionFrameBody {
  const { payload } = action;
  let args: JsonObject = { value: payload };
  if (isJsonObjectValue(payload)) {
    args = payload;
  }
  return {
    kind: "action",
    catalogRev,
    generation,
    actionId: action.id,
    sender: action.sender,
    action: action.kind,
    args,
    ...(action.targetEntity !== undefined && { entity: action.targetEntity.id }),
  };
}

export { actionBody };
