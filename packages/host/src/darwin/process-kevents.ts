/*
 * macOS's process events (sys/event.h, EVFILT_PROC): asked for one process at a time, each says when that process
 * forked, became another program or ended. A fork does not name the child, so its children are read when it comes.
 */

/** `struct kevent`: ident, filter, flags, fflags, data, udata. */
const KEVENT_BYTES = 32;
const FIELD = { ident: 0, filter: 8, flags: 10, fflags: 12 } as const;
const EVFILT_PROC = -5;
const EV_ADD = 0x1;
const EV_CLEAR = 0x20;
const NOTE_EXIT = 0x80_00_00_00;
const NOTE_FORK = 0x40_00_00_00;
const NOTE_EXEC = 0x20_00_00_00;

interface ProcessNotes {
  readonly pid: number;
  readonly hasForked: boolean;
  readonly isReplaced: boolean;
  readonly hasExited: boolean;
}

/** The change that asks for `pid`'s events. */
function followChange(pid: number): Uint8Array {
  const bytes = new Uint8Array(KEVENT_BYTES);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(FIELD.ident, BigInt(pid), true);
  view.setInt16(FIELD.filter, EVFILT_PROC, true);
  view.setUint16(FIELD.flags, EV_ADD + EV_CLEAR, true);
  view.setUint32(FIELD.fflags, NOTE_EXIT + NOTE_FORK + NOTE_EXEC, true);
  return bytes;
}

/** Whether `flags` has the one bit `note`. */
function hasNote(flags: number, note: number): boolean {
  return Math.floor(flags / note) % 2 === 1;
}

function processNotes(bytes: Uint8Array, count: number): readonly ProcessNotes[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: count }, (_, index): ProcessNotes => {
    const at = index * KEVENT_BYTES;
    const flags = view.getUint32(at + FIELD.fflags, true);
    return {
      pid: Number(view.getBigUint64(at + FIELD.ident, true)),
      hasForked: hasNote(flags, NOTE_FORK),
      isReplaced: hasNote(flags, NOTE_EXEC),
      hasExited: hasNote(flags, NOTE_EXIT),
    };
  });
}

export type { ProcessNotes };
export { followChange, KEVENT_BYTES, processNotes };
