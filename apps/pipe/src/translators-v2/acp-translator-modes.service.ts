import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { RpcId } from "./acp-translator.policy.ts";

/*
 * The modes an editor may put the session in. A bridge that speaks for Claude Code takes its permission modes. An ACP
 * agent names its own when its session opens, so an editor that asks for a session before that waits for them.
 */

const TAKES_CLAUDE_MODES: ReadonlySet<string> = new Set(["claude-stream", "codex", "agy"]);
const CLAUDE_MODES: readonly Fields[] = [
  { id: "default", name: "Default" },
  { id: "acceptEdits", name: "Accept edits" },
  { id: "plan", name: "Plan" },
  { id: "bypassPermissions", name: "Bypass permissions" },
];

class AcpModes {
  current = "default";
  available: readonly Fields[] = [];
  /** Whether the agent has yet to say what it offers. */
  isAwaited: boolean;
  /** Editors' requests for a session, held until then. */
  readonly held: RpcId[] = [];
  constructor() {
    this.isAwaited = false;
  }
  open({ adapter }: AdapterCatalog): void {
    if (TAKES_CLAUDE_MODES.has(adapter)) {
      this.available = CLAUDE_MODES;
    }
    this.isAwaited = adapter === "acp";
  }
  /** Whether the request is held, to be answered once the agent has said what it offers. */
  holds(request: RpcId): boolean {
    if (this.isAwaited) {
      this.held.push(request);
    }
    return this.isAwaited;
  }
  /** Takes in what a session says of itself. The requests that may be answered now. */
  told({ name, payload }: { readonly name: string; readonly payload: Fields }): readonly RpcId[] {
    if ((name === "settings" || name === "session") && isName(payload.mode)) {
      this.current = payload.mode;
    }
    if (name !== "session") {
      return [];
    }
    const { modes } = payload;
    if (isObject(modes) && Array.isArray(modes.availableModes)) {
      this.available = modes.availableModes.filter(isObject);
      if (!isName(payload.mode) && isName(modes.currentModeId)) {
        this.current = modes.currentModeId;
      }
    }
    this.isAwaited = false;
    return this.held.splice(0);
  }
  /** The part of a session's description that says its modes, for one that has any. */
  described(): Fields {
    if (this.available.length === 0) {
      return {};
    }
    return { modes: { currentModeId: this.current, availableModes: this.available } };
  }
}

export { AcpModes };
