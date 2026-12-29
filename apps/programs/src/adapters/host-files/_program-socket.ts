import { chmodSync, rmSync } from "node:fs";

/* The socket file of a test's own program server. The daemon carries the program channel in the product. */

const PRIVATE_FILE = 0o600;

function removeSocket(path: string): void {
  rmSync(path, { force: true });
}

function sealSocket(path: string): void {
  chmodSync(path, PRIVATE_FILE);
}

export { removeSocket, sealSocket };
