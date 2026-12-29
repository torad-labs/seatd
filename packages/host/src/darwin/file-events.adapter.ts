import { closeSync } from "node:fs";
import { keventAdd, keventRead, kqueue } from "./libsystem.ts";
import { KEVENT_BYTES, keventChange } from "./process-kevents.ts";

const EVFILT_VNODE = -4;
const DELETE_WRITE_EXTEND_RENAME_REVOKE = 0x67;
const DRAIN_MS = 25;

// Synchronous registration closes the gap between subscribing and the first read.
// As with process events, drain kernel notes, not the file or the remote service.
export function watchDarwinFile(fd: number, changed: (error?: unknown) => void): () => void {
  using resources = new DisposableStack();
  const queue = kqueue();
  if (!queue.ok) {
    throw new Error(`kqueue failed with errno ${queue.error}`);
  }
  resources.defer(() => closeSync(queue.value));
  const change = keventChange({ ident: fd, filter: EVFILT_VNODE, notes: DELETE_WRITE_EXTEND_RENAME_REVOKE });
  const added = keventAdd(queue.value, change);
  if (!added.ok) {
    throw new Error(`vnode registration failed with errno ${added.error}`);
  }
  const into = new Uint8Array(KEVENT_BYTES);
  const timer = setInterval(() => {
    const notes = keventRead(queue.value, { room: 1, into });
    if (!notes.ok) {
      changed(new Error(`vnode read failed with errno ${notes.error}`));
    } else if (notes.value > 0) {
      changed();
    }
  }, DRAIN_MS);
  resources.defer(() => clearInterval(timer));
  const active = resources.move();
  return (): void => active.dispose();
}
