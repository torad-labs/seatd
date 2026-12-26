import type { ProcessIdentity } from "./process-facts.port.ts";

/** The Unix socket's original connector. Never evidence of the writer of a particular frame. */
export type SocketPeer =
  | { readonly kind: "unknown" }
  | { readonly kind: "exited"; readonly pid: number }
  /** A current process observation, not proof this task originally connected. */
  | {
      readonly kind: "numeric";
      readonly pid: number;
      readonly observedStart?: ProcessIdentity["start"];
      /** The kernel explicitly rejected the peer pinning option, not a transient lookup failure. */
      readonly isUnsupported?: boolean;
    }
  | { readonly kind: "live"; readonly identity: ProcessIdentity; readonly version?: number };

export type InspectPeer = (fd: number, original?: SocketPeer) => SocketPeer;
