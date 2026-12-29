import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-facts";
import type { TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";

/** A journal may hold an outcome whose payload is no receipt. */
function isReceipt(payload: JsonObject | undefined): payload is JsonObject & ActionReceipt {
  return payload !== undefined && isName(payload.id) && isName(payload.sender);
}

/** A journal's frame as a translator is given it, or nothing for one that is no translator's business. */
function eventOf(frame: PipeStreamV2Frame, catalog: AdapterCatalog): TranslatorStreamEvent | undefined {
  const { child, seq, at, kind } = frame;
  const base = { child, seq, at };
  switch (kind) {
    case "catalog":
      return { ...base, kind, catalog };
    case "fact":
      return { ...base, kind, fact: adapterFactFromFrame(frame) };
    case "output":
      return { ...frame, isPartial: frame.partial === true };
    case "outcome":
      if (isReceipt(frame.payload)) {
        return { ...base, kind, receipt: frame.payload };
      }
      return undefined;
    case "process":
    case "action": {
      if (frame.kind === "process" && frame.event === "snapshot") {
        return undefined;
      }
      const { v: _version, source: _source, ...event } = frame;
      return event;
    }
    case "gap":
      return {
        ...base,
        kind,
        reason: frame.reason,
        ...(frame.detail !== undefined && { detail: frame.detail }),
      };
    case "closed":
      return { ...base, kind, isComplete: frame.isSealed };
    default:
      return undefined;
  }
}

export { eventOf };
