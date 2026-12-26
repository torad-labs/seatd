import { closeSync, constants, openSync } from "node:fs";

function observePath(path: string, resources: DisposableStack): number {
  const fd = openSync(path, constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK);
  resources.defer(() => closeSync(fd));
  return fd;
}

export { observePath };
