import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { type LineAdapter, lineAdapter } from "../pipe-adapter.service.ts";
import { AGY_CATALOG, DESKTOP_CATALOG } from "./agy-catalog.policy.ts";
import { AgySessionProtocol } from "./agy-session-protocol.service.ts";

/** Bind a stateless bridge to the same per-generation conversation used by the pipe driver. */
function agyAdapter(owner: string, options?: { readonly isSessionOwner: boolean }): LineAdapter {
  if (!isName(owner)) {
    throw new Error("missing owner");
  }
  let catalog = AGY_CATALOG;
  if (options?.isSessionOwner === true) {
    catalog = DESKTOP_CATALOG;
  }
  return lineAdapter(catalog, (source) => new AgySessionProtocol(source, owner));
}

export { agyAdapter };
