import { closeSync } from "node:fs";
import { keventAdd, keventRead, kqueue } from "./libsystem.ts";
import { KEVENT_BYTES } from "./process-kevents.ts";

const FILTER = 8;
const FLAGS = 10;
const NOTES = 12;
const EVFILT_VNODE = -4;
const ADD_CLEAR = 0x21;
const DELETE_WRITE_EXTEND_RENAME_REVOKE = 0x67;
const DRAIN_MS = 25;

function subscribe(fd: number): Uint8Array {
  const bytes = new Uint8Array(KEVENT_BYTES);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, BigInt(fd), true);
  view.setInt16(FILTER, EVFILT_VNODE, true);
  view.setUint16(FLAGS, ADD_CLEAR, true);
  view.setUint32(NOTES, DELETE_WRITE_EXTEND_RENAME_REVOKE, true);
  return bytes;
}

// Synchronous registration closes the gap between subscribing and the first read.
// As with process events, drain kernel notes, not the file or the remote service.
export function watchDarwinFile(fd: number, changed: (error?: unknown) => void): () => void {
  using resources = new DisposableStack();
  const queue = kqueue();
  if (!queue.ok) {
    throw new Error(`kqueue failed with errno ${queue.error}`);
  }
  resources.defer(() => closeSync(queue.value));
  const added = keventAdd(queue.value, subscribe(fd));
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
