import type { ProcessIdentity } from "./process-facts.port.ts";

/** The Unix socket's original connector. Never evidence of the writer of a particular frame. */
export type SocketPeer =
  | { readonly kind: "unknown" }
  | { readonly kind: "numeric" | "exited"; readonly pid: number }
  | { readonly kind: "live"; readonly identity: ProcessIdentity; readonly version?: number };

export type InspectPeer = (fd: number, original?: SocketPeer) => SocketPeer;
