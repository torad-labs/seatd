import manifest from "../../package.json" with { type: "json" };
import type { JsonRecord } from "./acp.types.ts";

/*
 * Who the bridge says it is when it opens an agent (`agy acp`'s and Codex `app-server`'s `initialize`): its own
 * program name and the version it was built from, never a client it is not (doc 37 §7.1). The name is one source
 * constant until the build defines it, so a public build can say its own name (doc 37 §3).
 */

/** The program the agent is talking to. */
const BRIDGE_NAME = "seatd-pipe";

/** The bridge's build version: its own package version, which `seatd-pipe --version` prints. */
const BRIDGE_VERSION: string = manifest.version;

/** The `clientInfo` of an `initialize` request, with Codex's optional display title. */
function bridgeClientInfoOf(options: { readonly hasTitle: boolean }): JsonRecord {
  if (options.hasTitle) {
    return { name: BRIDGE_NAME, title: BRIDGE_NAME, version: BRIDGE_VERSION };
  }
  return { name: BRIDGE_NAME, version: BRIDGE_VERSION };
}

export { BRIDGE_NAME, BRIDGE_VERSION, bridgeClientInfoOf };
