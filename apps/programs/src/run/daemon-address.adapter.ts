import { socketPathIn } from "@seatd/client/fleet-connection";
import { externalAddress } from "../adapters/host-files/program-address.adapter.ts";

// Only the bound daemon supplies the override. Never trust a request field
// or a caller's environment to redirect an internal host-token connection.
const addresses = new Map<string, string>();

export function bindDaemonAddress(root: string, path: string): Disposable {
  addresses.set(root, path);
  return {
    [Symbol.dispose](): void {
      addresses.delete(root);
    },
  };
}

export function daemonAddress(root: string): string {
  return addresses.get(root) ?? socketPathIn(root);
}

/** The CLI may run in the embedding process or in a separate executable. */
export function programAddress(root: string): string {
  return addresses.get(root) ?? externalAddress(root);
}
