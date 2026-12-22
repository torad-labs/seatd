import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import { isTranslatorStreamEvent } from "@seatd/protocol/pipe-translators";
import type { TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";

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
    case "outcome": {
      const event = { ...base, kind, receipt: frame.payload };
      if (isTranslatorStreamEvent(event)) {
        return event;
      }
      return undefined;
    }
    case "process":
    case "action": {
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
