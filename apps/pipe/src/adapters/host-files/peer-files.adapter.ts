import { lstatSync } from "node:fs";

function peerPathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export { peerPathExists };
