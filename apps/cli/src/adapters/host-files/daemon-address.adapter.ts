import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { type AddressFiles, resolveDaemonSocket, resolveInboxSocketPath } from "@seatd/client/daemon-address";
import { fileErrorCause } from "@seatd/client/root-finder";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";

export const addressFiles: AddressFiles = {
  entry: (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  canonical: realpathSync,
  read: (path: string) => readFileSync(path, "utf8"),
};

export function daemonSocket(root: string): Result<string, string> {
  try {
    return ok(resolveDaemonSocket(root, addressFiles));
  } catch (error) {
    return err(fileErrorCause(error));
  }
}

export function inboxSocket(root: string, seat: string): string {
  return resolveInboxSocketPath({ root, seat }, addressFiles);
}
