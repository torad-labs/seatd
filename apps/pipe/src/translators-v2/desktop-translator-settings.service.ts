import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { DesktopHost } from "./desktop-translator.types.ts";

/** What a setting Desktop always shows one of is called while the session holds none. */
const UNSET = "default";

/**
 * Takes in what the session was started with or told to use, which is what Desktop's pickers show. What the program
 * says it uses is in names of its own, which Desktop does not know. A setting left out is as it was, and null is held
 * no more.
 */
function noteSettings(host: DesktopHost, { name, payload }: AdapterFact): void {
  if (name !== "settings" || payload.from !== "session") {
    return;
  }
  const heldNow = (key: string, before: string | undefined): string | undefined => {
    const value = payload[key];
    if (value === null) {
      return undefined;
    }
    if (isName(value)) {
      return value;
    }
    return before;
  };
  host.model = heldNow("model", host.model) ?? UNSET;
  host.effort = heldNow("effort", host.effort);
  host.permissionMode = heldNow("mode", host.permissionMode) ?? UNSET;
}

export { noteSettings, UNSET };
