import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import {
  type AddressFiles,
  addressFile,
  recordAt,
  resolveDaemonSocket,
  socketIdentity,
  socketPathIn,
} from "@seatd/client/daemon-address";
import { publish, verifyRoot } from "./workflow-files.adapter.ts";

const files: AddressFiles = {
  entry: (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  canonical: verifyRoot,
  read: (path: string) => readFileSync(path, "utf8"),
};

function announceAddress(root: string, path: string): Disposable {
  const file = addressFile(root);
  const exists = recordAt(files, file);
  const resources = new DisposableStack();
  if (path === socketPathIn(root)) {
    if (exists) {
      unlinkSync(file);
    }
    return resources;
  }
  const bytes = JSON.stringify({ path, identity: socketIdentity(files, path) });
  publish(file, bytes);
  resources.defer(() => {
    if (recordAt(files, file) && files.read(file) === bytes) {
      unlinkSync(file);
    }
  });
  return resources;
}

function externalAddress(root: string): string {
  return resolveDaemonSocket(root, files);
}

export { announceAddress, externalAddress };
